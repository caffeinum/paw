/**
 * paw's ONE door to the cotal manager — the v0.4 typed SERVICE rail (`resolveService` →
 * `invokeCommand`), which as of cotal 0.25 is the only door there is.
 *
 * WHY THIS FILE EXISTS AT ALL. Every paw control call used to be
 * `ep.requestControl("manager"|"admin", {op}, timeout)` on a CotalEndpoint — the bespoke
 * `ctl.<tier>.<owner>.<actor>` subjects. cotal's 1d slice DELETED those subjects
 * (`controlCallerPermissions`, verbatim: "the manager `ctl` rail is gone — an operator instrument
 * holds ONLY its v0.4 ep rows"). The call still COMPILES, because `requestControl` is still on the
 * endpoint; it simply addresses a subject nobody serves, so it hangs until its own timeout with no
 * reply. That is exactly what was seen: paw's every control call timing out against the operator's
 * real mesh while `cotal ps` answered instantly on the same broker, in the same space. A rail that
 * type-checks and answers nothing is the worst shape a breaking change can take, and it is why the
 * 0.25 bump passed 20 hermetic suites and was still wrong.
 *
 * THE SHAPE OF THE NEW RAIL, and why the seam is a connection-owning object rather than a free
 * function per call: a call is no longer "publish on a well-known subject". It is (1) connect,
 * (2) DESCRIBE the endpoint, (3) fetch + digest-verify its contract documents from the store,
 * (4) recompile the input/output validators, (5) invoke. Steps 2–4 are `resolveService`, and they
 * cost a round trip and a store read EACH TIME. paw polls `ps` every 500ms while waiting for an
 * agent to reach the mesh, so re-resolving per call would turn one readiness wait into dozens of
 * describes. {@link ManagerControl} therefore resolves ONCE and invokes many times, and every paw
 * command scopes it with {@link withManagerControl} exactly as it used to scope an endpoint.
 *
 * WHAT PAW DELIBERATELY DOES NOT REBUILD HERE: this is a thin, honest port of cotal's own
 * `askManager` (@cotal-ai/cli `lib/control.js`), read rather than guessed at. Where cotal's version
 * carries operator I/O, `--on <instance>` pinning and the user-bearer mode, paw carries none of it —
 * paw drives a LOCAL manager it started itself, one instance per space, and has no user-auth mode.
 * The pieces that ARE copied (the open-mesh caller triple, the `inspect`-then-target resolution for
 * despawn/attach, the reach rule) are copied because getting them wrong fails as a timeout, and a
 * timeout is indistinguishable from the bug this file exists to fix.
 */
import { connect, type NatsConnection } from "@nats-io/transport-node";
import {
  BASELINE_LIFECYCLE_ENDPOINT,
  compileContract,
  contractRefToHex,
  contractStoreContext,
  describeEndpoint,
  DEV_OWNER,
  drainAndClose,
  EP_UNANSWERED,
  EpEnvelopeError,
  fetchContractClosure,
  invokeCommand,
  lifecycleBlockedFrom,
  mintLifecycleUid,
  newIdentity,
  parseClusterDocument,
  resolveService,
  seatCapFrom,
  standaloneConnectOpts,
  unansweredRequest,
  type EpCaller,
  type EpVerbTarget,
  type ResolvedService,
} from "@cotal-ai/core";
import { authDir, loadSpaceAuth, mintControlInstrument } from "@cotal-ai/workspace";
import { pawCotalRoot } from "./cotal-root.ts";
import { localManagerInstanceId } from "./hosted.ts";
import { isRemoteSpace } from "./server.ts";

/** A manager reply in paw's shape: `{ok, data, error}`, the same three fields every call site read
 *  off the old `ControlReply`, so the rail swap didn't also become a rewrite of what reads it.
 *  `code` is cotal's machine-readable error code when the responder sent one — carried, never
 *  invented, and never used to paper over a message. */
/** A refusal's structured lifecycle-barrier facts (cotal's `ai.cotal.ep.lifecycle-blocked` detail), kept
 *  so callers branch on `blockedOp`/`remedy` instead of parsing the rendered `[lifecycle …]` suffix. */
export type LifecycleBlock = { blockedOp: string; opId?: string; remedy?: string };

/** A spawn refused at the manager's per-owner seat cap (cotal's `ai.cotal.ep.seat-cap` detail, src/seat-cap.ts). */
export type SeatCapBlock = { owner: string; seats: number; cap: number };

/** `unanswered`: cotal's EP_UNANSWERED marker was on the failure — no valid reply reached paw (no responder, or the
 *  deadline passed with nothing attributed to the request) — naming the command that went unanswered (`describe` while
 *  resolving, else the command itself). The one shape that is evidence of SILENCE: the same codes without it are raised
 *  where something did answer, or a caller-side read failed (src/manager-verdict.ts classifyPsMiss). */
export type ManagerReply = { ok: boolean; data?: unknown; error?: string; code?: string; blocked?: LifecycleBlock; seatCap?: SeatCapBlock; unanswered?: { command: string | undefined } };

/** How long a `resolveService` may take. Generous because it is not one round trip: a describe, a
 *  store fetch per visible cluster, and a recompile. Matches cotal's own 10s. */
const RESOLVE_MS = 10_000;

/** The two credential tiers cotal splits control across, and the ONE reason paw cares: under
 *  PAW_AUTH the broker grant IS the boundary. `control-caller-privileged` holds the manager reads +
 *  untargeted `spawn` and is structurally barred from cross-agent ops (it holds no any-mode row);
 *  `control-caller-admin` adds the any-mode `despawn`/`attach` rows. On the OPEN mesh (paw's
 *  default) there is no credential system at all and the distinction is inert — see {@link railKey}.
 *
 *  This finally closes a caveat paw carried for two cotal generations: `controlCreds` minted the
 *  PRIVILEGED tier and stopAgent/restartAgent then rode it onto an ADMIN subject, i.e. an
 *  under-privileged call that only ever worked because the open mesh enforces nothing. Here the
 *  tier is chosen by the COMMAND, so an authed stop mints the cred that command actually needs. */
type Tier = "privileged" | "admin";

/** One resolved, connected rail: the connection, the caller triple its credential pins, and the
 *  digest-verified command surface. */
interface Rail {
  nc: NatsConnection;
  caller: EpCaller;
  service: ResolvedService;
}

/** The manager instance a rail is PINNED to, or undefined for the class route.
 *
 *  A REMOTE space can have one paw manager per machine on the same broker (cotal 0.84: several
 *  managers per space, one per workspace root). Unpinned, `describe` and every command ride the class
 *  queue — whichever manager wins — so `ps`/`spawn`/`despawn` from this machine could list or land on
 *  ANOTHER machine's manager. A remote space's rail is therefore pinned to THIS machine's manager
 *  instance (persisted by cotal under the record root). Before that manager ever registered there is
 *  nothing of ours to talk to, and the call fails loud rather than reaching a foreign one. Local
 *  spaces keep the class route (one manager per space). */
function pinFor(space: string): string | undefined {
  if (!isRemoteSpace(space)) return undefined;
  const id = localManagerInstanceId(space);
  if (!id) throw new Error(`paw: no manager of this machine has registered in remote space "${space}" yet (no instance identity under ${pawCotalRoot(space)}) — refusing to address another machine's manager`);
  return id;
}

/** The manager's own row shape as returned by `ps`/`inspect`. `lifecycleUid` is new in v0.4 and is
 *  load-bearing: a targeted command (despawn/attach) addresses an agent by its PRINCIPAL TRIPLE
 *  (owner, actor, lifecycleUid), never by its alias, so the name has to be resolved to one first. */
type AgentRow = { name: string; id: string; lifecycleUid: string };

export class ManagerControl {
  private readonly rails = new Map<string, Promise<Rail>>();

  /**
   * `resolveMs` bounds the DESCRIBE + store fetch, not the command that follows. It is separate
   * because the two answer different questions and one caller needs them to differ: the readiness
   * probe in lifecycle.ts runs in a retry loop against a manager that may not have registered its
   * service yet, and an attempt that waits the full default there would outlive the whole readiness
   * window — one attempt, no retries, and a healthy manager reported as dead. Ordinary callers want
   * the patient default.
   */
  readonly space: string;
  readonly server: string;
  private readonly resolveMs: number;
  /** Resolve ONLY these commands' contracts (see {@link resolveCommands}); absent = the whole surface. */
  private readonly only?: ReadonlySet<string>;

  constructor(space: string, server: string, resolveMs: number = RESOLVE_MS, only?: readonly string[]) {
    this.space = space;
    this.server = server;
    this.resolveMs = resolveMs;
    if (only) this.only = new Set(only);
  }

  /** The commands this handle resolves, or undefined for the whole surface. */
  get commands(): readonly string[] | undefined {
    return this.only ? [...this.only] : undefined;
  }

  /** `ps` — every managed agent's row. paw's most-called control op by a wide margin (every wake
   *  gate, every readiness poll, `paw status`), which is why the resolve is cached. */
  async ps(timeoutMs = 4000, resolveMs?: number): Promise<ManagerReply> {
    return this.invoke("privileged", "ps", undefined, timeoutMs, false, resolveMs);
  }

  /**
   * `spawn` — create an agent. NOTE THE SEMANTICS CHANGE, it is the sharpest edge in this port:
   * since cotal's P2 item 2 a spawn reply is the ACCEPTANCE, returned as soon as the manager has
   * allocated the identity, NOT when the agent is alive. The old `op:"start"` blocked until
   * readiness.
   *
   * paw takes the acceptance and does its OWN readiness wait rather than calling
   * `submitAndFollowGoal` (which would restore blocking), and the reason is specific rather than
   * stylistic: paw's wait is not passive. It polls `ps` and, on the tmux runtime, re-writes an
   * erased folder-trust entry and names what the pane shows (`startupWatch` in addressing.ts) —
   * a missed answer leaves the agent at a question forever with no mesh presence (the plugin channel's
   * notice is cotal's own: its runtime reads the pane and presses Enter once). Blocking
   * inside the spawn call would suspend paw for exactly the window in which its only recovery
   * action needs to run. So: acceptance here, readiness in `ensureAgentSpawned`, which already owns
   * the grace window, the nudge and the loud failure.
   *
   * The reply data also changed shape: it is `{name, owner, actor, uid, goalId, …}`, so the agent's
   * wire principal is now stated outright as `owner`+`actor` instead of being derived from a raw
   * nkey (`wirePrincipal`). See `ensureAgentSpawned`.
   */
  async spawn(args: Record<string, unknown>, timeoutMs = 60_000): Promise<ManagerReply> {
    return this.invoke("privileged", "spawn", args, timeoutMs);
  }

  /** `despawn` — the named terminal (paw's old ADMIN `op:"stop"`). Targeted: resolved to the
   *  agent's principal triple first (see {@link target}). */
  async despawn(name: string, timeoutMs = 8000): Promise<ManagerReply> {
    return this.invokeTargeted("admin", "despawn", name, undefined, timeoutMs);
  }

  /** `attach` — open a terminal session on an agent. In v0.4 this returns a signed §13.6 session
   *  GRANT, not the `ws://` pty URL paw's attach client speaks; `paw open` states that plainly
   *  rather than pretending. Kept here so the one call site has a rail to use if/when paw learns
   *  to redeem a grant. */
  async attach(name: string, timeoutMs = 8000): Promise<ManagerReply> {
    return this.invokeTargeted("admin", "attach", name, undefined, timeoutMs);
  }

  /** `input` — type `text` into a PTY seat's terminal, then Enter unless `enter` is false (cotal 0.100's
   *  C3 op). The manager writes the text as a bracketed paste and the Enter as its own key, so it is a
   *  LINE, never key presses. tmux/cmux seats refuse it as `unimplemented`. The reply's `bytes` is what
   *  was written to the pty, not proof the harness read it. Targeted, like despawn. */
  async input(name: string, text: string, enter = true, timeoutMs = 8000): Promise<ManagerReply> {
    return this.invokeTargeted("admin", "input", name, { text, enter }, timeoutMs);
  }

  /** `inspect` — one agent's row by name. Also the name→triple resolver every targeted command
   *  needs, which is why it rides the same rail as the command it is resolving FOR: cotal mints
   *  `inspect`'s read row onto the same capability arm as despawn/attach, so resolving on a
   *  different tier's connection would be a grant paw isn't holding. */
  async inspect(name: string, timeoutMs = 8000): Promise<ManagerReply> {
    return this.invoke("privileged", "inspect", { name }, timeoutMs);
  }

  /** Close every rail this control opened. Best-effort: a failed drain must never turn a completed
   *  command into an error the operator sees. Bounded (`drainAndClose`, ≤1s on a ref'd timer): a raw
   *  `drain()` on a rail whose link just dropped never settled and drained the CLI's event loop (exit 13). */
  async close(): Promise<void> {
    const rails = [...this.rails.values()];
    this.rails.clear();
    for (const p of rails) {
      await p.then((r) => drainAndClose(r.nc)).catch(() => {});
    }
  }

  /** Set once a rail has FAILED underneath a command (timeout, no responders, a closed socket). A
   *  long-lived holder (`sharedManagerControl`) reads it to know the cached handle may be pointing at
   *  a manager that has since restarted — the resolved service is per-instance. A refusal
   *  (`ok:false` from the manager) is not staleness; only a transport-level failure sets this. */
  stale = false;

  /** A refusal can ALSO mean the handle is dead: cotal pins a resolved service to the manager's
   *  registration EPOCH, and a re-registration (same instance, epoch+1 — a broker reconnect, a
   *  presence-store rebuild) makes every later command bounce with "the caller bound to epoch N …
   *  not the one it resolved against". That is an `ok:false` from a healthy manager, so the
   *  transport-only rule above left `paw web` wedged for a whole day (2026-09-08, 10k refused
   *  polls). It is staleness by definition — the thing resolved no longer exists. */
  private noteRefusal(r: ManagerReply): ManagerReply {
    if (!r.ok && r.error && isStaleRefusal(r.error)) this.stale = true;
    return r;
  }

  /**
   * An epoch refusal is RETRIED once, here, after re-resolving: the manager re-registered (a broker
   * reconnect bumps the epoch) between resolving and asking. cotal states the refused command "WAS NOT
   * RUN - no effect of it exists" (SPEC 13.2), so a retry can't double anything — spawn included. It
   * used to surface raw: `paw top` printed every agent "⚠ off mesh" and the next run failed outright
   * with "manager isn't answering … bound to epoch 58" against a healthy manager (2026-10-02). Once
   * only: a manager flapping between epochs should still fail loud, not spin.
   */
  private async dropRail(tier: Tier): Promise<void> {
    const key = railKey(this.space, tier);
    const p = this.rails.get(key);
    this.rails.delete(key);
    await p?.then((r) => drainAndClose(r.nc)).catch(() => {});
  }

  /** Invoke an UNTARGETED command, translating a rail failure into paw's `{ok:false, error}`. */
  private async invoke(
    tier: Tier,
    command: string,
    args: Record<string, unknown> | undefined,
    deadlineMs: number,
    retried = false,
    resolveMs = this.resolveMs,
  ): Promise<ManagerReply> {
    try {
      const rail = await this.rail(tier, resolveMs);
      const r = replyOf((await invokeCommand(rail.nc, this.space, rail.service, command, args, { deadlineMs })).reply);
      if (!retried && !r.ok && r.error && isStaleRefusal(r.error)) {
        await this.dropRail(tier);
        return this.invoke(tier, command, args, deadlineMs, true, resolveMs);
      }
      return this.noteRefusal(r);
    } catch (e) {
      this.stale = true;
      return railFailure(e);
    }
  }

  /** Invoke a TARGETED command: resolve `name` to its principal triple via `inspect` on the same
   *  rail, then send with the §13.2 target block. A name that can't be resolved is reported as
   *  that — never silently retried untargeted, which would be a different command. */
  private async invokeTargeted(
    tier: Tier,
    command: string,
    name: string,
    args: Record<string, unknown> | undefined,
    deadlineMs: number,
    retried = false,
  ): Promise<ManagerReply> {
    try {
      const rail = await this.rail(tier);
      const retry = async (): Promise<ManagerReply> => {
        await this.dropRail(tier);
        return this.invokeTargeted(tier, command, name, args, deadlineMs, true);
      };
      const info = await invokeCommand(rail.nc, this.space, rail.service, "inspect", { name }, { deadlineMs });
      if (info.reply.ok !== true) {
        const ir = replyOf(info.reply);
        if (!retried && ir.error && isStaleRefusal(ir.error)) return retry(); // see dropRail
        const r = this.noteRefusal(ir);
        return { ...r, error: `could not resolve "${name}": ${r.error ?? "inspect failed"}` };
      }
      const res = replyOf(
        (
          await invokeCommand(rail.nc, this.space, rail.service, command, args, {
            target: target(rail.caller, info.reply.data as AgentRow),
            deadlineMs,
          })
        ).reply,
      );
      if (!retried && !res.ok && res.error && isStaleRefusal(res.error)) return retry();
      return this.noteRefusal(res);
    } catch (e) {
      this.stale = true;
      return railFailure(e);
    }
  }

  /** Connect + resolve one tier's rail, once. The promise (not the resolved value) is cached so two
   *  concurrent calls share ONE describe rather than racing two connections into the same space. */
  private rail(tier: Tier, resolveMs = this.resolveMs): Promise<Rail> {
    const key = railKey(this.space, tier);
    const existing = this.rails.get(key);
    if (existing) return existing;
    const opening = this.openRail(tier, resolveMs);
    this.rails.set(key, opening);
    // A failed open must not be cached — the next call gets a fresh attempt, not a stuck rejection.
    opening.catch(() => this.rails.delete(key));
    return opening;
  }

  private async openRail(tier: Tier, resolveMs: number): Promise<Rail> {
    const instanceId = pinFor(this.space);
    const { creds, caller } = await callerFor(this.space, this.server, tier, instanceId);
    const nc = await connect({
      servers: this.server,
      // A remote space REQUIRES TLS (its record is tls:// only); a local one stays exactly as it was.
      ...standaloneConnectOpts(creds ? { creds, tls: isRemoteSpace(this.space) } : { tls: false }),
      maxReconnectAttempts: 0,
    });
    try {
      const pin = instanceId !== undefined ? { instanceId } : {};
      const service = this.only
        ? await resolveCommands(nc, this.space, BASELINE_LIFECYCLE_ENDPOINT, caller, this.only, { deadlineMs: resolveMs, ...pin })
        : await resolveService(nc, this.space, BASELINE_LIFECYCLE_ENDPOINT, caller, { deadlineMs: resolveMs, ...pin });
      return { nc, caller, service };
    } catch (e) {
      // The resolve's own failure is the one to report; teardown must not replace it.
      await drainAndClose(nc).catch(() => {});
      throw e;
    }
  }
}

/** Scope a {@link ManagerControl} to one command, exactly as `withControlEndpoint` scoped an
 *  endpoint: open on first use, always closed. */
const shared = new Map<string, ManagerControl>();

/**
 * One control handle per (space, server) for the LIFETIME of a long-running process — `paw web`,
 * which polls the manager every few seconds. `withManagerControl` is right for a one-shot CLI (open,
 * ask, close, exit), but a daemon that re-runs it per poll re-resolves the service every time:
 * a describe + a contract-store fetch + an Ajv recompile of every validator, a few hundred ms of
 * CPU per poll, and cotal prints its `! schema: compile took ~110ms` advisory for each one — the
 * 2026-08-23 log spam. Resolving once is the point of ManagerControl; this just holds it.
 *
 * A handle that reports {@link ManagerControl.stale} is closed and replaced on the next call, so a
 * manager restart (new instance, new registration) costs one failed poll, not a wedged daemon.
 * Never use from a one-shot command: the open socket keeps the process alive past its last line.
 */
/** Does a manager's refusal say the caller resolved against an incarnation that is gone? Matched on
 *  cotal's own wording (SPEC 13.2: "bound to epoch N … not the one it resolved against"), never on
 *  a generic "error" — an ordinary refusal (unknown agent, bad args) must NOT drop a good handle. */
export function isStaleRefusal(message: string): boolean {
  return /not the one it resolved against|bound to epoch \d+|incarnation is not/i.test(message);
}

/** Drop the shared handle so the NEXT call resolves afresh. For a long-lived holder whose poll
 *  failed for a reason the handle itself could not classify — one re-resolve is a few hundred ms,
 *  a wedged daemon is the alternative. */
export async function dropSharedManagerControl(space: string, server: string, only?: readonly string[]): Promise<void> {
  const key = sharedKey(space, server, only);
  const cur = shared.get(key);
  if (!cur) return;
  shared.delete(key);
  await cur.close().catch(() => {});
}

/** Close every shared handle: a process that holds them for a bounded run (the keeper tick) lets them go cleanly. */
export async function closeSharedManagerControls(): Promise<void> {
  const all = [...shared.values()];
  shared.clear();
  for (const ctl of all) await ctl.close().catch(() => {});
}

/** One shared handle per space, server and resolved command set (`only`, see {@link resolveCommands}; absent = all). */
const sharedKey = (space: string, server: string, only?: readonly string[]) => `${space}\0${server}\0${only ? [...only].sort().join(",") : "*"}`;

export async function sharedManagerControl(space: string, server: string, only?: readonly string[]): Promise<ManagerControl> {
  const key = sharedKey(space, server, only);
  const cur = shared.get(key);
  if (cur && !cur.stale) return cur;
  if (cur) await cur.close();
  const fresh = new ManagerControl(space, server, undefined, only);
  shared.set(key, fresh);
  return fresh;
}

export async function withManagerControl<T>(
  space: string,
  server: string,
  fn: (ctl: ManagerControl) => Promise<T>,
  opts: { resolveMs?: number; only?: readonly string[] } = {},
): Promise<T> {
  const ctl = new ManagerControl(space, server, opts.resolveMs, opts.only);
  try {
    return await fn(ctl);
  } finally {
    await ctl.close();
  }
}

const dec = new TextDecoder();

/**
 * cotal's `resolveService`, narrowed to the commands a caller will actually invoke.
 *
 * WHY: a full resolve recompiles the input AND output contract of every command the manager serves
 * (31 of them in cotal 0.66, 62 compiles), and each compile builds a fresh Ajv that re-compiles the
 * 2020-12 meta-schema. That is ~0.5s of pure CPU — half of a `paw status` that only ever sends `ps`.
 * This is the same walk, step for step, over cotal's own exported pieces (describe, the contract
 * store, the closure fetch, the profile compiler), with the SAME tamper checks; it just stops after
 * the commands in `only`. Asked upstream as a `commands` option on resolveService — when that lands,
 * this goes. A command outside `only` is simply absent, so invoking it fails loud as `not-found`.
 */
export async function resolveCommands(
  nc: NatsConnection,
  space: string,
  endpoint: string,
  caller: EpCaller,
  only: ReadonlySet<string>,
  opts: { deadlineMs?: number; instanceId?: string } = {},
): Promise<ResolvedService> {
  const { answer, responder } = await describeEndpoint(nc, space, endpoint, caller, opts);
  const store = await contractStoreContext(nc, space);
  const visible = new Set(answer.descriptor.clusters.flatMap((cl) => cl.commands));
  const memo = new Map();
  // Every cluster document, as cotal does: a later cluster that redeclares a name wins, so which
  // declaration applies can't be decided from the describe view alone.
  const docs = await Promise.all(
    answer.descriptor.clusters.map(async (cl) => {
      const { manifest, artifacts } = await fetchContractClosure(store, cl.digest, () => [], { artifactMemo: memo });
      const rootBytes = artifacts.get(contractRefToHex(manifest.root));
      if (rootBytes === undefined)
        throw new EpEnvelopeError("failed-precondition", `the cluster manifest ${cl.digest} names root ${manifest.root} but the root artifact is absent from the fetched closure (SPEC 13.7)`);
      return parseClusterDocument(JSON.parse(dec.decode(rootBytes)));
    }),
  );
  const declared = docs.flatMap((doc) => doc.commands).filter((cmd) => visible.has(cmd.name) && only.has(cmd.name));
  const recompile = async (closureDigest: string) => {
    const { manifest, artifacts } = await fetchContractClosure(store, closureDigest, schemaRefs, { artifactMemo: memo });
    const members: Record<string, unknown> = {};
    for (const [hex, bytes] of artifacts) members[`sha256:${hex}`] = JSON.parse(dec.decode(bytes));
    const root = members[manifest.root];
    if (root === undefined) throw new EpEnvelopeError("failed-precondition", `schema closure ${closureDigest} is missing its root ${manifest.root} (SPEC 13.7)`);
    const bundleMembers = Object.fromEntries(Object.entries(members).filter(([ref]) => ref !== manifest.root));
    const compiled = compileContract({ root, members: bundleMembers } as Parameters<typeof compileContract>[0]);
    if (compiled.closureDigest !== closureDigest)
      throw new EpEnvelopeError("internal", `the recompiled schema closure hashes to ${compiled.closureDigest}, not the fetched ${closureDigest}; a store that served the wrong bytes never authorizes (SPEC 13.7)`);
    return compiled;
  };
  const resolved = await Promise.all(
    declared.map(async (cmd) => {
      const [input, output] = await Promise.all([recompile(cmd.inputDigest), recompile(cmd.outputDigest)]);
      return { command: cmd.name, contract: { input, output }, class: cmd.class, targeted: cmd.targeted, modes: cmd.modes ?? [], capability: cmd.capability };
    }),
  );
  const commands = new Map(resolved.map((rc) => [rc.command, rc]));
  return { endpoint: answer.descriptor.endpoint, owner: answer.descriptor.owner, caller, responder, commands, ...(opts.instanceId !== undefined ? { pinnedInstanceId: opts.instanceId } : {}) };
}

/** The `cotal:sha256:<hex>` references anywhere in a stored schema document (as bare `sha256:<hex>`),
 *  for the closure walk — cotal's own rule for what a schema artifact refers to. */
function schemaRefs(bytes: Uint8Array): string[] {
  const refs: string[] = [];
  const walk = (v: unknown): void => {
    if (typeof v === "string") {
      const m = /^cotal:(sha256:[0-9a-f]{64})$/.exec(v);
      if (m) refs.push(m[1]);
    } else if (Array.isArray(v)) v.forEach(walk);
    else if (v !== null && typeof v === "object") Object.values(v).forEach(walk);
  };
  walk(JSON.parse(dec.decode(bytes)));
  return refs;
}

/** Which rail a tier gets. On an OPEN mesh (no space auth material) there is no credential system:
 *  both tiers connect bare under the same synthesized DEV_OWNER triple, so giving them separate
 *  connections would be two sockets for one identity and no isolation to show for it. Under auth
 *  the tiers hold genuinely different broker rows and must not share. */
function railKey(space: string, tier: Tier): string {
  return hasSpaceAuth(space) ? tier : "open";
}

function hasSpaceAuth(space: string): boolean {
  return loadSpaceAuth(authDir(pawCotalRoot(space)), space) !== undefined;
}

/**
 * The credential + caller triple for one tier.
 *
 * AUTH MESH: the tier's one-shot operator instrument, minted as an ISSUANCE (SPEC 13.15) by cotal's
 * own `mintControlInstrument` — exactly what `cotal ps`/`cotal spawn` present. Its ceiling is staged
 * in the space's issued store over an `issuer` connection BEFORE the material exists, and the caller
 * carries the fresh generation, so every request rides the versioned `ep.v1` rail. cotal ≥0.111's
 * manager bounds a static spawn by the spawner's issued evidence: an unissued mint (what paw sent
 * until 2026-12-03) has none, so the spawn hands on no grant, and every paw persona asks for
 * `allowSubscribe >`, `allowPublish >` and the event plane — every spawn on an authed space was
 * refused. An instrument's evidence (no source, no presence key) reads as an operator instrument,
 * which the bound exempts. A fresh lifecycle uid per rail: the ep reply rail names ONE incarnation.
 *
 * OPEN MESH: no credential system. The manager registered its service under DEV_OWNER and the
 * broker enforces nothing, so a fresh DEV_OWNER triple over a bare connection is the whole story —
 * this is cotal's own open-mesh path in `askManager`, not a paw shortcut.
 */
async function callerFor(space: string, server: string, tier: Tier, instanceId?: string): Promise<{ creds?: string; caller: EpCaller }> {
  const auth = loadSpaceAuth(authDir(pawCotalRoot(space)), space);
  // A remote space without its signer would otherwise dial bare as if the mesh were open.
  if (!auth && isRemoteSpace(space))
    throw new Error(`paw: space "${space}" is remote but no signer loads under ${authDir(pawCotalRoot(space))} — see \`paw mesh add\``);
  if (!auth) return { caller: { owner: DEV_OWNER, actor: newIdentity().id, uid: mintLifecycleUid() } };
  try {
    // `instanceId` pins the instrument to that manager instance (cotal's `--on`): the class rows alone
    // are refused at the broker on the instance route.
    const { creds, epCaller } = await mintControlInstrument({ server, space, tlsRequired: isRemoteSpace(space), auth }, tier, instanceId);
    return { creds, caller: epCaller };
  } catch (e) {
    throw new Error(`paw: couldn't issue the ${tier} control credential for space "${space}" at ${server} (SPEC 13.15 issuance over an issuer connection): ${e instanceof Error ? e.message : String(e)}`, { cause: e });
  }
}

/**
 * The §13.2 target block for a targeted command, from the `inspect` row.
 *
 * A row's `id` is either a bare actor (a static agent under the caller's own owner) or a composite
 * `owner.actor` principal key — split on the FIRST dot, because an embedded dot would break the
 * subject's arity. Mode: `any` spans owners and is what an operator reach needs; paw always drives
 * a cross-agent stop (it is stopping agents it did not spawn from this process), and on a static
 * mesh that is precisely what the `control-caller-admin` instrument's any-mode row authorizes —
 * the same rule cotal's own `stop` applies for a non-bearer connection.
 */
function target(caller: EpCaller, row: AgentRow): EpVerbTarget {
  const dot = row.id.indexOf(".");
  const [owner, actor] = dot > 0 ? [row.id.slice(0, dot), row.id.slice(dot + 1)] : [caller.owner, row.id];
  return { mode: "any", owner, actor, lifecycleUid: row.lifecycleUid };
}

/** An endpoint reply in paw's shape. An `ok:false` reply's message is preferred over its code, and
 *  the last resort is the literal "error" rather than a fabricated explanation. */
function replyOf(reply: { ok?: boolean; data?: unknown; error?: { code?: string; message?: string; details?: unknown[] } }): ManagerReply {
  if (reply.ok === true) return { ok: true, ...(reply.data !== undefined ? { data: reply.data } : {}) };
  const d = lifecycleBlockedFrom(reply.error);
  return {
    ok: false,
    error: reply.error?.message ?? reply.error?.code ?? "error",
    ...(reply.error?.code ? { code: reply.error.code } : {}),
    ...(d ? { blocked: { blockedOp: d.blockedOp, ...(d.opId ? { opId: d.opId } : {}), ...(d.remedy ? { remedy: d.remedy } : {}) } } : {}),
    ...seatCapOf(reply.error),
  };
}

function seatCapOf(source: unknown): { seatCap?: SeatCapBlock } {
  const d = seatCapFrom(source);
  return d ? { seatCap: { owner: d.owner, seats: d.seats, cap: d.cap } } : {};
}

/**
 * Render a thrown rail failure as a reply the call sites already know how to report.
 *
 * The one distinction worth drawing is UNANSWERED (no responder, or the deadline elapsed) versus
 * anything else, because they send an operator to different places: unanswered is "no manager is
 * serving this space" (paw's `explainManagerFailure` then names the cause), while an answered
 * refusal is the manager's own words and must be shown as such. Anything that is not an
 * `EpEnvelopeError` carries no provenance at all, so it gets no verdict — just its message.
 */
export function railFailure(e: unknown): ManagerReply {
  if (!(e instanceof EpEnvelopeError)) return { ok: false, error: e instanceof Error ? e.message : String(e) };
  const detail = `${e.code}: ${e.message}`;
  if (unansweredRequest(e)) {
    const marker = (e.details ?? []).find((d) => (d as { kind?: unknown }).kind === EP_UNANSWERED) as { command?: unknown } | undefined;
    return { ok: false, error: `no manager answered on the endpoint rails (${detail})`, code: e.code, unanswered: { command: typeof marker?.command === "string" ? marker.command : undefined } };
  }
  return { ok: false, error: detail, code: e.code, ...seatCapOf(e) };
}
