/**
 * check:broker-creds — a remote broker's renewal health, hermetic: the doctor rows `broker.renewal` (lease rows off the
 * mesh KV) and `broker.creds` (the box's `cotal doctor auth --json` over `fly ssh`) against fixtures with exact facts,
 * the parsers' refusals, the lease reader's grants, `paw mesh set --fly-app`, and the @cotal-ai/manager patch: a manager
 * whose store holds no delivery creds never takes the renewal lease while the delivery daemon is absent. No network, no
 * fly. PAW_HOME and HOME are fixture dirs, set before any src module loads. Run: pnpm check:broker-creds
 */
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = mkdtempSync("/tmp/pbc-");
const HOME = join(ROOT, "h");
const PAW = join(ROOT, "p");
for (const d of [HOME, PAW]) mkdirSync(d, { recursive: true });
process.env.HOME = HOME;
process.env.PAW_HOME = PAW;
process.env.COTAL_HOME = join(HOME, ".cotal");
for (const k of ["PAW_SERVER", "PAW_SPACE", "COTAL_SPACE", "COTAL_NAME", "COTAL_CREDS", "COTAL_SERVERS"]) delete process.env[k];
const REPO = join(import.meta.dirname, "..");

let failures = 0;
function assert(cond: boolean, msg: string, detail?: unknown): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}${detail !== undefined ? `\n        got: ${typeof detail === "string" ? detail : JSON.stringify(detail)}` : ""}`);
  }
}
function throws(f: () => unknown, re: RegExp, msg: string): void {
  try {
    f();
    assert(false, msg, "did not throw");
  } catch (e) {
    assert(re.test((e as Error).message), msg, (e as Error).message);
  }
}

const bc = await import("../src/broker-creds.ts");
const dc = await import("../src/doctor-checks.ts");
const rm = await import("../src/remote-mesh.ts");
const mesh = await import("../src/commands/mesh.ts");

const NOW = Date.parse("2026-12-03T12:00:00Z");
const S = (ms: number) => Math.floor(ms / 1000);
const H = 3_600_000;
const D = 24 * H;

console.log("lease reader grants");
{
  const g = bc.leaseReadGrants("team2027");
  assert(
    JSON.stringify(g) === JSON.stringify({ pub: ["$JS.API.STREAM.MSG.GET.KV_cotal_manager_team2027", "$JS.API.STREAM.MSG.GET.KV_cotal_delivery_team2027"], sub: [] }),
    "GET on exactly the manager and delivery lease streams, nothing else",
    g,
  );
}

console.log("lease rows");
{
  assert(bc.parseDeliveryLease({ holder: "", since: 1, ready: false }) === undefined, "a holderless delivery row is no daemon");
  const d = bc.parseDeliveryLease({ holder: "UD", incarnation: "x", acquiredAt: 5, since: 9, ready: true });
  assert(JSON.stringify(d) === JSON.stringify({ holder: "UD", since: 9, ready: true, acquiredAt: 5 }), "a delivery row keeps holder/since/ready/acquiredAt", d);
  throws(() => bc.parseDeliveryLease({ holder: "UD" }), /not \{holder, since, ready\}/, "an unparseable delivery row is unreadable, never absent");
  throws(() => bc.parseRenewalLease({ since: 1 }), /not \{instanceId, since\}/, "a renewal row without instanceId is unreadable");
}

const healthyDelivery = { holder: "UDLV", acquiredAt: NOW - 2 * D, since: NOW - 1000, ready: true };
console.log("broker.renewal verdicts");
{
  let v = bc.judgeLeases("t", NOW, { delivery: healthyDelivery }, true);
  assert(v.status === "ok" && v.fact === "delivery daemon up 2d, renewal lease free", "a live daemon and a free lease", v);
  v = bc.judgeLeases("t", NOW, { delivery: healthyDelivery, renewal: { instanceId: "doctor:abc:123", since: NOW - 2000 } }, true);
  assert(v.status === "ok" && v.fact === "delivery daemon up 2d, renewal lease held by the broker renewer", "the broker's own doctor pass may hold it", v);
  v = bc.judgeLeases("t", NOW, { delivery: healthyDelivery, renewal: { instanceId: "mgr-macbook-1", since: NOW - 2000 } }, true);
  assert(
    v.status === "fail" && v.fact === "mgr-macbook-1 holds the broker's renewal lease — the broker's own renewer (doctor auth --fix) is refused while it does" && !!v.command,
    "any other holder squats the lease: fail with the command",
    v,
  );
  v = bc.judgeLeases("t", NOW, { delivery: healthyDelivery, renewal: { instanceId: "mgr-mini-1", since: NOW - 2000 } }, false);
  assert(v.status === "ok" && v.fact === "delivery daemon up 2d, renewal lease held by mgr-mini-1" && v.items!.some((i) => i.startsWith("renewal lease: mgr-mini-1")), "a broker its own machine's manager renews: the holder is a fact, never a squat", v);
  v = bc.judgeLeases("t", NOW, {}, true);
  assert(v.status === "fail" && v.fact === "no delivery daemon holds the space (lease.0 gone >30s) — the broker's daemon is down or restart-looping", "no delivery lease row fails", v);
  v = bc.judgeLeases("t", NOW, { delivery: { ...healthyDelivery, acquiredAt: NOW - 3 * 60_000 } }, true);
  assert(v.status === "warn" && v.fact === "the delivery daemon restarted 3m ago", "a just-restarted daemon warns", v);
  v = bc.judgeLeases("t", NOW, { delivery: { ...healthyDelivery, ready: false } }, true);
  assert(v.status === "warn" && v.fact === "the delivery daemon holds the space but is not ready", "a not-ready daemon warns", v);
  v = bc.judgeLeases("t", NOW, { renewal: { instanceId: "mgr-x", since: NOW } }, true);
  assert(v.status === "fail" && v.items!.some((i) => i.includes("mgr-x holds")) && v.fact.startsWith("no delivery daemon"), "two failures: one leads, the other is an item", v);
}

/** A cred `ageMs` past its issue on a 24h (or `ttlMs`) life, renewAt at 75%. */
const cred = (kind: string, ageMs: number, ttlMs = D) => {
  const iat = NOW - ageMs;
  return { kind, issuedAt: S(iat), renewAt: S(iat + ttlMs * 0.75), expiresAt: S(iat + ttlMs) };
};
const items = (creds: Array<ReturnType<typeof cred>>, renewal: Record<string, unknown> = { state: "present", recordedAt: "2026-12-03T06:00:30Z", recordedOwner: "doctor --fix", authority: "lease", brokerAcceptance: "not-requested-by-that-pass" }) =>
  JSON.stringify({ command: "doctor auth", result: { kind: "credential-health", items: [...creds.map((c) => ({ label: c.kind, ...c, state: "healthy", problem: null })), { label: "pm.creds", kind: "agent", issuedAt: 1, renewAt: 2, expiresAt: 3 }], renewal } });

console.log("doctor auth --json parse");
{
  const text = `Connecting to fdaa::1... complete\n${items([cred("delivery", 6 * H), cred("membership-rw", 6 * H)])}`;
  const a = bc.parseDoctorAuth(text);
  assert(a.creds.length === 2 && a.creds.every((c) => c.kind !== "agent"), "fly's banner before the JSON is skipped; agent rows are not broker creds", a.creds);
  assert(JSON.stringify(a.renewal) === JSON.stringify({ state: "present", brokerAcceptance: "not-requested-by-that-pass", recorded: { at: "2026-12-03T06:00:30Z", owner: "doctor --fix", authority: "lease" } }), "the renewal record", a.renewal);
  const missing = bc.parseDoctorAuth(JSON.stringify({ result: { items: [{ kind: "delivery", issuedAt: null, renewAt: null, expiresAt: null }], renewal: { state: "absent", brokerAcceptance: "not-recorded" } } }));
  assert(missing.creds.length === 0 && missing.renewal.recorded === undefined, "a cred with no times is left out (the judge names it absent)", missing);
  throws(() => bc.parseDoctorAuth("Error: no access token"), /printed no JSON/, "no JSON");
  throws(() => bc.parseDoctorAuth(JSON.stringify({ result: { items: [] } })), /no result.items\/result.renewal/, "another envelope shape");
  throws(() => bc.parseDoctorAuth(JSON.stringify({ result: { items: [], renewal: { state: "present", brokerAcceptance: "x" } } })), /no recordedAt\/recordedOwner/, "a present record must name its time and owner");
}

console.log("fly argv");
{
  const argv = bc.flyDoctorArgv("2027-cotal", "team2027");
  assert(
    JSON.stringify(argv) === JSON.stringify(["ssh", "console", "-a", "2027-cotal", "-C", "sh -c 'cd /data/cotal && HOME=/data/home cotal doctor auth --space team2027 --json'"]),
    "read-only doctor auth (no --fix) where start.sh runs it",
    argv,
  );
  throws(() => bc.flyDoctorArgv("2027-cotal", "a'b"), /must be letters/, "a space that could break the shell quoting is refused");
  throws(() => bc.flyDoctorArgv("App;rm", "t"), /must be lowercase/, "a bad app name is refused");
}

const sys = (ageMs: number) => [cred("membership-observer", ageMs, 30 * D), cred("connection-evictor", ageMs, 30 * D)];
console.log("broker.creds verdicts");
{
  let v = bc.judgeBrokerAuth("team2027", "2027-cotal", NOW, bc.parseDoctorAuth(items([cred("delivery", 6 * H), cred("membership-rw", 7 * H), ...sys(5 * D)])));
  assert(v.status === "ok" && v.fact === "daemon creds re-signed on time — next renewal in 11h", "fresh creds: ok, the earliest next renewal", v);
  assert(v.items!.includes("delivery: re-signed 6h ago, 18h left") && v.items!.includes("membership-observer: re-signed 5d ago, 25d left"), "one line per cred: last re-sign and life left", v.items);
  assert(v.items!.includes("last renewal pass: 2026-12-03T06:00:30Z by doctor --fix (lease, not-requested-by-that-pass)"), "the last renewal pass", v.items);
  v = bc.judgeBrokerAuth("team2027", "2027-cotal", NOW, bc.parseDoctorAuth(items([cred("delivery", 18 * H + 10 * 60_000), cred("membership-rw", 6 * H), ...sys(5 * D)])));
  assert(v.status === "ok", "10 min past the renewal point is the renewer's window, not overdue", v);
  v = bc.judgeBrokerAuth("team2027", "2027-cotal", NOW, bc.parseDoctorAuth(items([cred("delivery", 20 * H), cred("membership-rw", 6 * H), ...sys(5 * D)])));
  assert(v.status === "fail" && v.fact === "delivery: re-signed 20h ago, 4h left — renewal overdue by 2h" && v.command!.includes("fly logs -a 2027-cotal"), "2h past the renewal point fails loud", v);
  v = bc.judgeBrokerAuth("team2027", "2027-cotal", NOW, bc.parseDoctorAuth(items([cred("delivery", 23.5 * H), cred("membership-rw", 6 * H), ...sys(5 * D)])));
  assert(v.status === "fail" && v.fact.startsWith("delivery: re-signed 23h30m ago, 30m left"), "under 1h left fails", v);
  v = bc.judgeBrokerAuth("team2027", "2027-cotal", NOW, bc.parseDoctorAuth(items([cred("delivery", 25 * H), cred("membership-rw", 6 * H), ...sys(5 * D)])));
  assert(v.status === "fail" && v.fact === "delivery: re-signed 25h ago, EXPIRED 1h ago", "an expired cred fails", v);
  v = bc.judgeBrokerAuth("team2027", "2027-cotal", NOW, bc.parseDoctorAuth(items([cred("delivery", 6 * H), cred("membership-rw", 6 * H), ...sys(22 * D)])));
  assert(v.status === "warn" && v.fact.startsWith("membership-observer: re-signed 22d ago, 8d left (rotates only on a broker restart"), "$SYS under 10 days warns", v);
  v = bc.judgeBrokerAuth("team2027", "2027-cotal", NOW, bc.parseDoctorAuth(items([cred("delivery", 6 * H), cred("membership-rw", 6 * H), ...sys(28 * D)])));
  assert(v.status === "fail", "$SYS under 3 days fails", v);
  v = bc.judgeBrokerAuth("team2027", "2027-cotal", NOW, bc.parseDoctorAuth(items([cred("delivery", 6 * H), ...sys(5 * D)])));
  assert(v.status === "fail" && v.fact === "the broker has no readable membership-rw cred", "an absent cred fails by name", v);
}

console.log("doctor rows");
{
  const signerRoot = join(ROOT, "signer");
  mkdirSync(join(PAW, "spaces", "rb"), { recursive: true });
  const record = { space: "rb", server: "tls://b.example:4222", root: signerRoot, ts: "2026-12-03T00:00:00Z" };
  writeFileSync(rm.remoteMeshPath("rb"), JSON.stringify(record));
  const rec = rm.readRemoteMesh("rb")!;
  const okTrace = { host: "b.example", port: 4222, stepMs: 1500, steps: [{ step: "tcp", outcome: "ok", ms: 1 }, { step: "tls", outcome: "ok", ms: 1 }] } as unknown as import("../src/connect-diag.ts").ConnectTrace;
  const calls: string[] = [];
  const net = (over: Partial<import("../src/doctor-checks.ts").DoctorNet> = {}): import("../src/doctor-checks.ts").DoctorNet => ({
    diagnose: async () => okTrace,
    managerPs: async () => [],
    presence: async () => ({ kind: "ok" }),
    issuedStores: async () => [],
    brokerLeases: async () => ({ delivery: healthyDelivery }),
    brokerAuth: async (app, s) => {
      calls.push(`${app} ${s}`);
      return bc.parseDoctorAuth(items([cred("delivery", 6 * H), cred("membership-rw", 6 * H), ...sys(5 * D)]));
    },
    sweep: async () => ({ retired: [], skipped: [] }),
    problems: async () => {
      throw new Error("not expected");
    },
    ...over,
  });
  const ctx = (n = net(), offline = false) => dc.gatherCtx({ offline, spaces: ["rb"], net: n, now: NOW, sh: { ps: () => "" } as unknown as import("../src/doctor-checks.ts").DoctorSh });
  let rows = await dc.checkBrokerCreds(ctx(), "rb", rec);
  assert(rows.length === 1 && rows[0]!.status === "warn" && rows[0]!.fact === "the broker's daemon creds are not checked — no Fly app recorded for its box" && rows[0]!.command === "paw mesh set rb --fly-app <app>  (the Fly app that runs tls://b.example:4222)", "no fly app: a warn naming the command, never a silent skip", rows);
  assert(calls.length === 0, "no fly app: fly is never run");
  const withFly = { ...rec, flyApp: "2027-cotal" };
  rows = await dc.checkBrokerCreds(ctx(), "rb", withFly);
  assert(rows[0]!.status === "ok" && calls.join() === "2027-cotal rb", "a recorded app is read once, by name", { rows, calls });
  rows = await dc.checkBrokerCreds(ctx(net({ brokerAuth: async () => Promise.reject(new Error("fly is not logged in — `fly auth login`")) })), "rb", withFly);
  assert(rows[0]!.status === "fail" && rows[0]!.fact === "can't read the broker's daemon creds on Fly app 2027-cotal: fly is not logged in — `fly auth login`", "a failed fly read is a failing row", rows);
  assert((await dc.checkBrokerCreds(ctx(net(), true), "rb", withFly)).length === 0, "--offline runs no fly");
  rows = await dc.checkBrokerRenewal(ctx(), "rb", rec);
  assert(rows[0]!.id === "broker.renewal" && rows[0]!.status === "ok", "broker.renewal from the lease rows", rows);
  rows = await dc.checkBrokerRenewal(ctx(net({ brokerLeases: async () => Promise.reject(new Error("paw: Permissions Violation")) })), "rb", rec);
  assert(rows[0]!.status === "fail" && rows[0]!.fact === "the broker's lease rows are unreadable: Permissions Violation", "an unreadable lease row fails", rows);
  const down = net({ diagnose: async () => ({ ...okTrace, steps: [{ step: "tcp", outcome: "error", ms: 1, code: "ECONNREFUSED" }] }) as unknown as import("../src/connect-diag.ts").ConnectTrace });
  assert((await dc.checkBrokerRenewal(ctx(down), "rb", rec)).length === 0, "a broker that doesn't answer leaves it to the broker row");
}

console.log("paw mesh set --fly-app");
{
  const a = mesh.parseMeshArgs(["set", "rb", "--fly-app", "2027-cotal"]);
  assert(a.verb === "set" && a.flyApp === "2027-cotal" && a.human === undefined, "set takes --fly-app alone", a);
  throws(() => mesh.parseMeshArgs(["set", "rb"]), /needs --as <name> and\/or --fly-app/, "set needs one of them");
  throws(() => mesh.parseMeshArgs(["rm", "rb", "--fly-app", "x"]), /--fly-app belongs to/, "only add/set take it");
  throws(() => mesh.parseMeshArgs(["set", "rb", "--fly-app", "Bad_App"]), /must be lowercase/, "a bad app name is refused at the flag");
  writeFileSync(rm.remoteMeshPath("rb"), JSON.stringify({ space: "rb", server: "tls://b.example:4222", root: join(ROOT, "signer"), flyApp: "BAD", ts: "x" }));
  throws(() => rm.readRemoteMesh("rb"), /paw mesh set rb --fly-app/, "a bad flyApp in the record is refused with the fix");
}

console.log("@cotal-ai/manager patch: no renewal-lease squat");
{
  const { RequestError, NoRespondersError } = await import("@nats-io/transport-node");
  const file = join(REPO, "node_modules", "@cotal-ai", "manager", "dist", "credential-renewal.js");
  const { CredentialRenewal } = (await import(pathToFileURL(file).href)) as { CredentialRenewal: new (...a: unknown[]) => { claimDaemonRenewalOwnership(): Promise<void>; daemonRenewalOwner: boolean; daemonRenewalEligible: boolean } };
  const run = async (storeHasDelivery: boolean, wasOwner: boolean) => {
    const ep = {
      holds: 0,
      releases: 0,
      async requestDeliveryAdmin(): Promise<never> {
        throw new RequestError("no responders", { cause: new NoRespondersError("delivery-admin") });
      },
      async readDeliveryLeaseEntry() {
        return undefined;
      },
      async holdDaemonRenewalLease() {
        this.holds++;
        return true;
      },
      async releaseDaemonRenewalLease() {
        this.releases++;
      },
    };
    const secrets = { identity: "fs:x", get: async (key: string) => (storeHasDelivery && key.endsWith("/delivery.creds") ? "creds" : undefined) };
    const cr = new CredentialRenewal({ space: "rb", secrets }, { ep: () => ep, deliveryShard: () => 0 }, {}, { auth: {}, managerInstanceId: "mgr-1" });
    cr.daemonRenewalOwner = wasOwner;
    const errs: string[] = [];
    const orig = console.error;
    console.error = (...a: unknown[]) => void errs.push(a.join(" "));
    try {
      await cr.claimDaemonRenewalOwnership();
    } finally {
      console.error = orig;
    }
    return { holds: ep.holds, releases: ep.releases, owner: cr.daemonRenewalOwner, eligible: cr.daemonRenewalEligible, errs };
  };
  let r = await run(false, false);
  assert(r.holds === 0 && !r.owner && !r.eligible && r.errs.some((l) => l.includes("the renewal lease is left to the broker's own renewer")), "absent daemon + no delivery creds here: no lease taken, one log line", r);
  r = await run(false, true);
  assert(r.releases === 1 && !r.owner, "a held lease is released", r);
  r = await run(true, false);
  assert(r.holds === 1 && r.owner && r.eligible, "absent daemon + delivery creds in this store: still eligible (a local mesh's own manager)", r);
}

if (failures) {
  console.error(`\n${failures} check(s) failed`);
  process.exit(1);
}
console.log("\nall broker-creds checks passed");
