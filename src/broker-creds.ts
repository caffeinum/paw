/**
 * The health of a REMOTE broker's own daemon creds, read from this machine (doctor rows `broker.renewal` and
 * `broker.creds`).
 *
 * A broker run `--no-manager` (cotal-host on Fly) renews its delivery and membership-rw creds (24h) itself: a
 * loop in its start.sh runs `cotal doctor auth --fix` just past each cred's 75% point, which re-signs the file and
 * takes the space's `renewal` lease in the manager bucket for the pass. The daemons adopt the new file on their own
 * 75% timer (retried every 60s), so ONE "the renewal owner has not re-signed it" line per daemon per cycle is
 * expected. The $SYS pair (membership-observer, connection-evictor, 30 days) only rotates on a stopped broker.
 *
 * Two reads, both on demand only:
 *  - the mesh KV, with a paw-signed cred that may GET exactly two rows: `renewal` in `cotal_manager_<s>` (who holds
 *    the renewal lease; on a self-renewing broker (record `flyApp`) anything but its own `doctor:` pass there blocks
 *    the broker's renewer, elsewhere the holder is the renewing manager) and
 *    `lease.0` in `cotal_delivery_<s>` (is a delivery daemon live, and since when).
 *  - `cotal doctor auth --json` on the broker box over `fly ssh` (read-only without --fix; a ~100MB node process on
 *    the box, so never from a poll loop): each cred's issue time, renewal point and expiry, and the last renewal pass.
 *
 * Every read failure is a failing row naming why, never a skipped one.
 */
import { spawn } from "node:child_process";
import { deliveryBucket, idFromCreds, leaseKey, managerBucket, MANAGER_RENEWAL_LEASE_KEY, newIdentity } from "@cotal-ai/core";
import { authDir, loadSpaceAuth } from "@cotal-ai/workspace";
import { jetstreamManager, type StoredMsg } from "@nats-io/jetstream";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { pawCotalRoot } from "./cotal-root.ts";
import type { Status } from "./doctor-checks.ts";
import { PROBE_TTL_SEC, signScopedCreds, type Grants } from "./remote-creds.ts";
import { checkFlyApp, checkSpaceName } from "./remote-mesh.ts";
import { natsTls } from "./server.ts";

const LEASE_READ_MS = 5000;
const FLY_READ_MS = 90_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

/** The broker renewer's own lease holder (`cotal doctor auth --fix`: `doctor:<host>:<pid>`). */
const DOCTOR_HOLDER = /^doctor:/;
/** A delivery daemon younger than this has just restarted. */
const FRESH_DAEMON_MS = 10 * MIN;
/** A 24h cred still un-re-signed this long past its renewal point is overdue (the renewer wakes 30s after it). */
const OVERDUE_MS = 15 * MIN;
/** Under this much life a cred is about to take its daemon down. */
const CRITICAL_LEFT_MS = HOUR;
const SYS_WARN_LEFT_MS = 10 * DAY;
const SYS_FAIL_LEFT_MS = 3 * DAY;

export const RENEWABLE_KINDS = ["delivery", "membership-rw"] as const;
export const SYS_KINDS = ["membership-observer", "connection-evictor"] as const;

/** The row lives at most the manager bucket's 10s TTL past its holder's last write. */
export interface RenewalLease {
  instanceId: string;
  /** Epoch ms of the holder's last write. */
  since: number;
}
export interface DeliveryLease {
  holder: string;
  /** Epoch ms this daemon incarnation took the shard; absent on rows from daemons before the field. */
  acquiredAt?: number;
  since: number;
  ready: boolean;
}
/** Undefined = no live row. */
export interface BrokerLeases {
  renewal?: RenewalLease;
  delivery?: DeliveryLease;
}

export interface BrokerCred {
  kind: string;
  /** Unix seconds. */
  issuedAt: number;
  renewAt: number;
  expiresAt: number;
}
export interface BrokerAuth {
  /** Only the kinds with a readable cred; a judge names the absent ones. */
  creds: BrokerCred[];
  /** `recorded` only when cotal has a renewal record; `authority` absent on records from before cotal kept it. */
  renewal: { state: string; brokerAcceptance: string; recorded?: { at: string; owner: string; authority?: string } };
}

export interface Verdict {
  status: Status;
  fact: string;
  items?: string[];
  command?: string;
}

// ---- the KV read -----------------------------------------------------------------------------------

/** Pure: GET on exactly the two lease streams (a body-selected MSG.GET works whether or not the bucket allows direct). */
export function leaseReadGrants(space: string): Grants {
  return { pub: [managerBucket(space), deliveryBucket(space)].map((b) => `$JS.API.STREAM.MSG.GET.KV_${b}`), sub: [] };
}

function liveRow(m: StoredMsg | null): StoredMsg | undefined {
  if (!m) return undefined;
  const op = m.header.get("KV-Operation");
  return op === "DEL" || op === "PURGE" ? undefined : m;
}

/** Pure: a KV row's JSON, or a throw naming the row (a row that exists but doesn't parse is unreadable, not absent). */
export function parseRenewalLease(raw: unknown): RenewalLease {
  const v = raw as Partial<RenewalLease>;
  if (typeof v?.instanceId !== "string" || typeof v.since !== "number") throw new Error(`the renewal lease row is not {instanceId, since}: ${JSON.stringify(raw)}`);
  return { instanceId: v.instanceId, since: v.since };
}

export function parseDeliveryLease(raw: unknown): DeliveryLease | undefined {
  const v = raw as Partial<DeliveryLease>;
  if (typeof v?.since !== "number" || typeof v.ready !== "boolean" || (v.holder !== undefined && typeof v.holder !== "string"))
    throw new Error(`the delivery lease row is not {holder, since, ready}: ${JSON.stringify(raw)}`);
  if (!v.holder) return undefined;
  return { holder: v.holder, since: v.since, ready: v.ready, ...(typeof v.acquiredAt === "number" ? { acquiredAt: v.acquiredAt } : {}) };
}

/** Both lease rows. An unreachable broker, a refusal or an unparseable row throws. */
export async function readBrokerLeases(space: string, server: string, timeoutMs = LEASE_READ_MS): Promise<BrokerLeases> {
  if (!loadSpaceAuth(authDir(pawCotalRoot(space)), space)) throw new Error(`no account signer loads for "${space}", so paw can't sign a lease reader`);
  const creds = await signScopedCreds(space, "broker-lease-read", newIdentity(), leaseReadGrants(space), PROBE_TTL_SEC);
  const nc = await connect({
    servers: server,
    timeout: timeoutMs,
    reconnect: false,
    ...natsTls(space),
    authenticator: credsAuthenticator(new TextEncoder().encode(creds)),
    inboxPrefix: `_INBOX_${idFromCreds(creds)}`,
  });
  try {
    const jsm = await jetstreamManager(nc, { timeout: timeoutMs, checkAPI: false });
    const get = async (bucket: string, key: string) => liveRow(await jsm.streams.getMessage(`KV_${bucket}`, { last_by_subj: `$KV.${bucket}.${key}` }));
    const renewal = await get(managerBucket(space), MANAGER_RENEWAL_LEASE_KEY);
    const delivery = await get(deliveryBucket(space), leaseKey(0));
    const d = delivery ? parseDeliveryLease(delivery.json()) : undefined;
    return { ...(renewal ? { renewal: parseRenewalLease(renewal.json()) } : {}), ...(d ? { delivery: d } : {}) };
  } finally {
    await nc.close();
  }
}

// ---- the fly read ----------------------------------------------------------------------------------

/** Pure: the `fly ssh` argv that runs the broker's read-only `cotal doctor auth --json` where start.sh runs it. */
export function flyDoctorArgv(app: string, space: string): string[] {
  checkFlyApp(app);
  checkSpaceName(space);
  return ["ssh", "console", "-a", app, "-C", `sh -c 'cd /data/cotal && HOME=/data/home cotal doctor auth --space ${space} --json'`];
}

const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);

/** Pure: cotal's `doctor auth --json` envelope (0.100–0.192 shape). Anything else throws. */
export function parseDoctorAuth(text: string): BrokerAuth {
  const start = text.indexOf("{");
  if (start < 0) throw new Error(`cotal doctor auth printed no JSON: ${text.trim().slice(0, 200) || "(nothing)"}`);
  let env: { result?: { items?: unknown; renewal?: unknown } };
  try {
    env = JSON.parse(text.slice(start));
  } catch (e) {
    throw new Error(`cotal doctor auth --json is not JSON (${(e as Error).message})`);
  }
  const items = env.result?.items;
  const renewal = env.result?.renewal as Record<string, unknown> | undefined;
  if (!Array.isArray(items) || typeof renewal !== "object" || renewal === null) throw new Error(`cotal doctor auth --json has no result.items/result.renewal — another cotal version on the broker?`);
  const creds: BrokerCred[] = [];
  for (const it of items as Array<Record<string, unknown>>) {
    const kind = str(it.kind);
    if (!kind || kind === "agent") continue;
    const issuedAt = num(it.issuedAt);
    const renewAt = num(it.renewAt);
    const expiresAt = num(it.expiresAt);
    if (issuedAt !== undefined && renewAt !== undefined && expiresAt !== undefined) creds.push({ kind, issuedAt, renewAt, expiresAt });
  }
  const state = str(renewal.state);
  const brokerAcceptance = str(renewal.brokerAcceptance);
  if (!state || !brokerAcceptance) throw new Error(`cotal doctor auth --json's result.renewal has no state/brokerAcceptance`);
  if (state !== "present") return { creds, renewal: { state, brokerAcceptance } };
  const at = str(renewal.recordedAt);
  const owner = str(renewal.recordedOwner);
  if (!at || !owner) throw new Error(`cotal doctor auth --json names a renewal record with no recordedAt/recordedOwner`);
  const authority = str(renewal.authority);
  return { creds, renewal: { state, brokerAcceptance, recorded: { at, owner, ...(authority ? { authority } : {}) } } };
}

/** Run the read over `fly ssh`. No fly, no login, a timeout or output that isn't the envelope throws. */
export function readFlyDoctorAuth(app: string, space: string, timeoutMs = FLY_READ_MS): Promise<BrokerAuth> {
  const argv = flyDoctorArgv(app, space);
  return new Promise((resolve, reject) => {
    const child = spawn("fly", argv, { stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    child.stdout.on("data", (d) => (out += d));
    child.stderr.on("data", (d) => (err += d));
    const t = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`\`fly ${argv.join(" ")}\` gave no answer in ${timeoutMs / 1000}s`));
    }, timeoutMs);
    child.on("error", (e) => (clearTimeout(t), reject(new Error(`can't run fly (${e.message}) — install flyctl`))));
    child.on("close", (code) => {
      clearTimeout(t);
      if (/no access token|not logged in|fly auth login/i.test(err)) return reject(new Error("fly is not logged in — `fly auth login`"));
      try {
        resolve(parseDoctorAuth(out));
      } catch (e) {
        reject(new Error(`${(e as Error).message}${code ? ` (fly exited ${code}: ${err.trim().split("\n").slice(-2).join(" ")})` : ""}`));
      }
    });
  });
}

// ---- the verdicts (pure) ---------------------------------------------------------------------------

export function durationText(ms: number): string {
  const a = Math.abs(ms);
  if (a < MIN) return `${Math.round(a / 1000)}s`;
  if (a < HOUR) return `${Math.round(a / MIN)}m`;
  if (a < 2 * DAY) return `${Math.floor(a / HOUR)}h${Math.round((a % HOUR) / MIN) ? `${Math.round((a % HOUR) / MIN)}m` : ""}`;
  return `${Math.round(a / DAY)}d`;
}

const worst = (a: Status, b: Status): Status => (a === "fail" || b === "fail" ? "fail" : a === "warn" || b === "warn" ? "warn" : "ok");

/**
 * The `broker.renewal` row: who holds the renewal lease, and is a delivery daemon live. `brokerRenewsItself` = the
 * record names the broker's Fly app (a `--no-manager` cotal-host box whose start.sh renews): only there is a
 * non-`doctor:` holder a squat. Elsewhere a manager on the broker's machine owns the renewal, and its holder is a fact.
 */
export function judgeLeases(space: string, now: number, l: BrokerLeases, brokerRenewsItself: boolean): Verdict {
  const items: string[] = [];
  const problems: Array<{ status: Status; fact: string; command?: string }> = [];
  if (!l.delivery) {
    problems.push({ status: "fail", fact: "no delivery daemon holds the space (lease.0 gone >30s) — the broker's daemon is down or restart-looping" });
    items.push("delivery lease: none");
  } else {
    const d = l.delivery;
    const age = d.acquiredAt !== undefined ? now - d.acquiredAt : undefined;
    items.push(`delivery lease: ${d.holder}${d.ready ? "" : " (not ready)"}${age !== undefined ? `, up ${durationText(age)}` : ""}`);
    if (!d.ready) problems.push({ status: "warn", fact: "the delivery daemon holds the space but is not ready" });
    else if (age !== undefined && age < FRESH_DAEMON_MS) problems.push({ status: "warn", fact: `the delivery daemon restarted ${durationText(age)} ago` });
  }
  if (!l.renewal) items.push("renewal lease: free");
  else {
    const r = l.renewal;
    items.push(`renewal lease: ${r.instanceId} (last written ${durationText(now - r.since)} ago)`);
    if (brokerRenewsItself && !DOCTOR_HOLDER.test(r.instanceId))
      problems.push({
        status: "fail",
        fact: `${r.instanceId} holds the broker's renewal lease — the broker's own renewer (doctor auth --fix) is refused while it does`,
        command: `on that machine: upgrade paw (cotal 0.192 manager patch) and \`paw restart --full --space ${space}\`, or stop its manager`,
      });
  }
  if (!problems.length) return { status: "ok", fact: `delivery daemon up${l.delivery?.acquiredAt !== undefined ? ` ${durationText(now - l.delivery.acquiredAt)}` : ""}, renewal lease ${!l.renewal ? "free" : brokerRenewsItself ? "held by the broker renewer" : `held by ${l.renewal.instanceId}`}`, items };
  const status = problems.reduce<Status>((s, p) => worst(s, p.status), "ok");
  const lead = problems.find((p) => p.status === status)!;
  return { status, fact: lead.fact, items: [...problems.filter((p) => p !== lead).map((p) => p.fact), ...items], ...(lead.command ? { command: lead.command } : {}) };
}

/** One cred's line and verdict. */
export function judgeCred(c: BrokerCred, now: number): { status: Status; line: string } {
  const ms = (s: number) => s * 1000;
  const left = ms(c.expiresAt) - now;
  const line = `${c.kind}: re-signed ${durationText(now - ms(c.issuedAt))} ago, ${left > 0 ? `${durationText(left)} left` : `EXPIRED ${durationText(left)} ago`}`;
  if (left <= 0) return { status: "fail", line };
  if ((SYS_KINDS as readonly string[]).includes(c.kind))
    return { status: left < SYS_FAIL_LEFT_MS ? "fail" : left < SYS_WARN_LEFT_MS ? "warn" : "ok", line: `${line}${left < SYS_WARN_LEFT_MS ? " (rotates only on a broker restart: `cotal up --rotate-sys`)" : ""}` };
  if (left < CRITICAL_LEFT_MS) return { status: "fail", line };
  const overdue = now - ms(c.renewAt);
  if (overdue > OVERDUE_MS) return { status: "fail", line: `${line} — renewal overdue by ${durationText(overdue)}` };
  return { status: "ok", line };
}

/** The `broker.creds` row from the broker's own `doctor auth`. */
export function judgeBrokerAuth(space: string, app: string, now: number, a: BrokerAuth): Verdict {
  const command = `fly logs -a ${app} | grep 'start: '  (the renewer's lines); repair: fly ssh console -a ${app} -C "sh -c 'cd /data/cotal && HOME=/data/home cotal doctor auth --space ${space} --fix'"`;
  const judged = a.creds.map((c) => ({ kind: c.kind, ...judgeCred(c, now) }));
  const items = judged.map((j) => j.line);
  const r = a.renewal;
  items.push(r.recorded ? `last renewal pass: ${r.recorded.at} by ${r.recorded.owner} (${r.recorded.authority ?? "no coordination recorded"}, ${r.brokerAcceptance})` : `last renewal pass: ${r.state}`);
  const absent = [...RENEWABLE_KINDS, ...SYS_KINDS].filter((k) => !a.creds.some((c) => c.kind === k));
  if (r.state === "unreadable") items.push("cotal can't read the broker's renewal record");
  if (absent.length) return { status: "fail", fact: `the broker has no readable ${absent.join(", ")} cred`, items, command };
  const status = judged.reduce<Status>((s, j) => worst(s, j.status), "ok");
  if (status === "ok") {
    const next = Math.min(...a.creds.filter((c) => (RENEWABLE_KINDS as readonly string[]).includes(c.kind)).map((c) => c.renewAt * 1000));
    return { status, fact: `daemon creds re-signed on time — next renewal in ${durationText(next - now)}`, items };
  }
  const lead = judged.find((j) => j.status === status)!;
  return { status, fact: lead.line, items, ...(status === "fail" ? { command } : {}) };
}
