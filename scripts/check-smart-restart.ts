/**
 * Hermetic checks for the smart restart (src/manager-fingerprint.ts + the prune guard in src/release.ts):
 *   - the manager fingerprint covers what the manager loads and is launched with, and NOT the rest —
 *     a CLI/chat/web/mailbox edit keeps it, a connector/hub/launch/dependency edit changes it
 *   - planRestart keeps the manager only when every fact says its code would be identical
 *   - prune never deletes a release a live process still runs (a kept manager is an OLD release)
 *
 * No mesh, no daemons: a copy of this checkout's tree under a temp dir. Run: pnpm check:smart-restart
 */
import { appendFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const home = mkdtempSync(join(tmpdir(), "paw-smart-restart-home-"));
process.env.PAW_HOME = home;
process.env.PAW_SPACE = "smarttest";
delete process.env.PAW_RELEASE;

const { computeManagerFingerprint, planRestart, releaseManagerFingerprint, writeManagerFingerprint, MANAGER_FINGERPRINT_FILE } = await import("../src/manager-fingerprint.ts");
const { pruneReleases, releaseIdOfRoot, releasePath, releasesDir, releasesInUse, activateRelease } = await import("../src/release.ts");
const { parseArgs } = await import("../src/commands/runtime.ts");

let failures = 0;
function ok(cond: boolean, msg: string, detail?: unknown): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}${detail !== undefined ? ` — ${JSON.stringify(detail)}` : ""}`);
  }
}
function throws(fn: () => unknown, re?: RegExp): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return re ? re.test((e as Error).message) : true;
  }
}

const REPO = resolve(fileURLToPath(new URL("..", import.meta.url)));

/** A copy of the checkout's code + manifests, with a stand-in installed lockfile. */
function fixture(): string {
  const root = mkdtempSync(join(tmpdir(), "paw-smart-restart-tree-"));
  for (const item of ["bin", "src", "package.json", "pnpm-lock.yaml"]) cpSync(join(REPO, item), join(root, item), { recursive: true });
  mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(root, "node_modules", ".pnpm", "lock.yaml"), "lockfileVersion: '9.0'\n");
  return root;
}

// ---- what the fingerprint covers ---------------------------------------------------------------
console.log("fingerprint inputs");
const base = fixture();
const fp0 = computeManagerFingerprint(base);
ok(computeManagerFingerprint(base).fingerprint === fp0.fingerprint, "deterministic: the same tree gives the same fingerprint");
for (const f of [
  "bin/cotald.ts",
  "src/connector.ts",
  "src/kit.ts",
  "src/hermes.ts",
  "src/acp.ts",
  "src/sandbox.ts",
  "bin/paw-sandbox-run.mjs",
  "bin/paw-sandbox-forward.mjs",
  "bin/paw-sandbox-kill.mjs",
  "src/sandbox/Containerfile",
  "src/hub/daemon.mjs",
  "src/hub/headless.mjs",
  "src/hub/cotal-shim.c",
  "src/manager-features.json",
  "src/gui-session.ts",
])
  ok(fp0.files.includes(f), `covers ${f}`);
for (const f of ["src/chat.ts", "src/web.ts", "src/mailbox.ts", "src/status.ts", "src/commands/release.ts", "src/lifecycle.ts", "bin/paw.ts"])
  ok(!fp0.files.includes(f), `does not cover the whole of ${f}`);
for (const d of ["src/lifecycle.ts#startManagerDaemon", "src/lifecycle.ts#daemonEnv", "src/lifecycle.ts#nodeBin", "src/lifecycle.ts#defaultTmuxEnv", "src/release.ts#daemonRoot", "src/cotal-root.ts#pawCotalRoot"])
  ok(fp0.launch.includes(d), `covers the launch declaration ${d}`);
for (const d of ["src/lifecycle.ts#restartMailbox", "src/lifecycle.ts#ensureMailbox", "src/release.ts#pruneReleases", "src/release.ts#createRelease"])
  ok(!fp0.launch.includes(d), `does not cover ${d}`);

/** Apply `edit` to a fresh copy and say whether the fingerprint moved. */
function moves(edit: (root: string) => void): boolean {
  const root = fixture();
  try {
    edit(root);
    return computeManagerFingerprint(root).fingerprint !== fp0.fingerprint;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const append = (rel: string, text = "\n// edit\n") => (root: string) => appendFileSync(join(root, rel), text);
const replaceIn = (rel: string, from: string, to: string) => (root: string) => {
  const p = join(root, rel);
  const s = readFileSync(p, "utf8");
  if (!s.includes(from)) throw new Error(`fixture: "${from}" not in ${rel}`);
  writeFileSync(p, s.replace(from, to));
};

console.log("fingerprint sensitivity");
ok(!moves(append("src/chat.ts")), "a chat (CLI-only) edit keeps it");
ok(!moves(append("src/web.ts")), "a paw web edit keeps it");
ok(!moves(append("src/mailbox.ts")), "a mailbox edit keeps it (the mailbox is restarted anyway)");
ok(!moves(replaceIn("src/lifecycle.ts", "export async function restartMailbox(", "export async function restartMailbox(/* edit */")), "a lifecycle edit outside the manager launch keeps it");
ok(!moves(replaceIn("src/release.ts", "export function pruneReleases(", "export function pruneReleases(/* edit */")), "a release-tooling edit (prune) keeps it");
ok(!moves(replaceIn("package.json", '"scripts": {', '"scripts": {\n    "check:x": "true",')), "a package.json script edit keeps it");
ok(moves(append("src/connector.ts")), "a connector edit changes it");
ok(moves(append("bin/cotald.ts")), "a cotald.ts edit changes it");
ok(moves(append("src/brief.ts")), "an edit to a module the connector imports (brief) changes it");
ok(moves(append("src/hub/daemon.mjs")), "a hub daemon edit changes it");
ok(moves(append("src/hub/cotal-shim.c", "\n/* edit */\n")), "a hub shim edit changes it");
ok(moves(append("src/sandbox/Containerfile", "\n# edit\n")), "a sandbox Containerfile edit changes it");
ok(moves(append("bin/paw-sandbox-forward.mjs")), "a sandbox forwarder edit changes it");
ok(moves(replaceIn("src/manager-features.json", "kit-args", "kit-args2")), "a manager-features edit changes it");
ok(moves(replaceIn("src/lifecycle.ts", "function startManagerDaemon(", "function startManagerDaemon(/* edit */")), "a startManagerDaemon edit changes it");
ok(moves(replaceIn("src/lifecycle.ts", "export function daemonEnv(", "export function daemonEnv(/* edit */")), "an edit to the env the manager is launched with changes it");
ok(moves(replaceIn("src/release.ts", "export function daemonRoot(", "export function daemonRoot(/* edit */")), "an edit to how the manager's tree is resolved changes it");
ok(moves(append("pnpm-lock.yaml", "\n# edit\n")), "a lockfile change changes it");
ok(moves(append("node_modules/.pnpm/lock.yaml", "\n# edit\n")), "a change in what's INSTALLED changes it");
ok(moves(replaceIn("package.json", '"@cotal-ai/core": "', '"@cotal-ai/core": "x')), "a dependency edit in package.json changes it");
ok(
  throws(() => {
    const root = fixture();
    appendFileSync(join(root, "src/connector.ts"), "\nconst m = 'x'; void import(m);\n");
    computeManagerFingerprint(root);
  }, /non-literal import/),
  "a non-literal import() in the manager graph fails loud (its target can't be known)",
);
ok(
  throws(() => {
    const root = fixture();
    rmSync(join(root, "node_modules", ".pnpm", "lock.yaml"));
    computeManagerFingerprint(root);
  }, /lock\.yaml is missing/),
  "no installed lockfile fails loud",
);

console.log("stored fingerprint");
const stamped = fixture();
writeManagerFingerprint(stamped);
const stored = JSON.parse(readFileSync(join(stamped, MANAGER_FINGERPRINT_FILE), "utf8"));
ok(stored.fingerprint === fp0.fingerprint && Array.isArray(stored.files), "written into the release with its inputs");
ok(releaseManagerFingerprint(stamped).stored === true && releaseManagerFingerprint(stamped).fingerprint === fp0.fingerprint, "read back as stored");
ok(releaseManagerFingerprint(base).stored === false && releaseManagerFingerprint(base).fingerprint === fp0.fingerprint, "a release without one is computed from its tree");

// ---- the decision ------------------------------------------------------------------------------
console.log("planRestart");
const rel = (id: string) => join(releasesDir(), id);
const facts = (over: Partial<Parameters<typeof planRestart>[0]> = {}): Parameters<typeof planRestart>[0] => ({
  full: false,
  pendingRevive: false,
  managerPids: [42],
  managerPidsBefore: [42],
  managerRoot: rel("aaaaaaaaaaaa"),
  mailboxRoot: rel("aaaaaaaaaaaa"),
  runningRuntime: "tmux",
  preferredRuntime: "tmux",
  targetRoot: rel("bbbbbbbbbbbb"),
  releaseOf: (root) => releaseIdOfRoot(root),
  fingerprintOf: () => "same",
  judgeManager: async () => ({ kind: "answered" }),
  ...over,
});
const keep = await planRestart(facts());
ok(keep.kind === "keep-manager" && keep.from === "aaaaaaaaaaaa" && keep.to === "bbbbbbbbbbbb" && keep.unknown === undefined, "same fingerprint, one answering manager → keep it", keep);
const why = async (over: Partial<Parameters<typeof planRestart>[0]>) => {
  const p = await planRestart(facts(over));
  return p.kind === "full" ? p.why : `(${p.kind})`;
};
ok((await why({ full: true })) === "--full", "--full → full");
ok(/runtime tmux/.test(await why({ runtime: "tmux" })), "an explicit runtime → full");
const pend = await planRestart(facts({ pendingRevive: true }));
ok(pend.kind === "keep-manager", "a pending revive list alone keeps the manager (the restart revives the list through it — chaos round 2's escalation)", pend);
ok(/no manager/.test(await why({ pendingRevive: true, managerPids: [] })), "a pending list with no manager → full (starts one, revives the list)");
ok(/no manager/.test(await why({ managerPids: [] })), "no manager → full (starts one)");
ok(/2 manager processes/.test(await why({ managerPids: [1, 2] })), "duplicate managers → full (a restart leaves one)");
ok(/manager code changed/.test(await why({ fingerprintOf: (r) => r })), "different fingerprints → full");
ok(/prefers pty/.test(await why({ preferredRuntime: "pty" })), "a runtime preference the manager doesn't run → full");
ok(/not a release/.test(await why({ managerRoot: "/Users/x/Github/paw" })), "a manager on the dev checkout → full (its loaded code can't be known)");
ok(/not a release/.test(await why({ targetRoot: "/Users/x/Github/paw" })), "PAW_RELEASE=dev target → full");
ok(/can't tell/.test(await why({ managerRoot: { error: "ps failed" } })), "an unreadable manager root → full");
ok(/couldn't fingerprint/.test(await why({ fingerprintOf: () => { throw new Error("boom"); } })), "a fingerprint that can't be computed → full");
ok(/isn't answering \(no answer in 20s/.test(await why({ judgeManager: async () => ({ kind: "silent", why: "no answer in 20s over a link that greets in 3ms" }) })), "a silent manager on a working link → full, naming the silence");
const unk = await planRestart(facts({ judgeManager: async () => ({ kind: "unknown", why: "the link to the broker is slow" }) }));
ok(unk.kind === "keep-manager" && unk.unknown === "the link to the broker is slow", "a manager that can't be judged (slow/down link) is KEPT, never read as hung", unk);
let asked = false;
await planRestart(facts({ fingerprintOf: (r) => r, judgeManager: async () => ((asked = true), { kind: "answered" }) }));
ok(!asked, "the mesh round-trip is skipped once the code already differs");

console.log("planRestart: a restart that queued behind another");
const target = rel("bbbbbbbbbbbb");
const fresh = { managerPids: [77], managerPidsBefore: [42], managerRoot: target, mailboxRoot: target, targetRoot: target };
const rep = await planRestart(facts({ ...fresh, judgeManager: async () => { throw new Error("must not be asked"); } }));
ok(rep.kind === "replaced" && rep.pid === 77 && rep.release === "bbbbbbbbbbbb" && rep.was.join() === "42", "the manager changed while it queued, it and the mailbox on the target → nothing to do, no probe", rep);
ok((await planRestart(facts({ ...fresh, managerPidsBefore: [] }))).kind === "replaced", "no manager before queuing, one on the target now → nothing to do");
ok((await planRestart(facts({ ...fresh, managerPidsBefore: [77] }))).kind === "keep-manager", "the SAME manager as before queuing → judged as usual");
ok((await planRestart(facts({ ...fresh, mailboxRoot: rel("aaaaaaaaaaaa") }))).kind === "keep-manager", "a fresh manager but the mailbox on an older release → the keep path moves the mailbox");
ok((await planRestart(facts({ ...fresh, mailboxRoot: { error: "no mailbox running" } }))).kind === "keep-manager", "a fresh manager but no mailbox → the keep path starts it");
ok((await planRestart(facts({ ...fresh, managerRoot: rel("aaaaaaaaaaaa") }))).kind === "keep-manager", "a fresh manager on an older release (same fingerprint) → judged as usual");
ok((await planRestart(facts({ ...fresh, pendingRevive: true }))).kind === "keep-manager", "a fresh manager with a failed restart's list left → not done (the keep path revives it)");
ok((await planRestart(facts({ ...fresh, runningRuntime: "pty" }))).kind === "full", "a fresh manager on another runtime than this space prefers → not done (it bounces onto the preferred one)");

// review of PR #171, P0 gap 1: a restart from inside an agent decides "full" inside the revive lock, releases it, then
// a detached child (started with --full) bounces. An operator restart that took the lock in that 1-2s gap bounced and
// revived the fleet; the child, deciding nothing, bounced it a second time.
console.log("planRestart: the detached hand-off child");
{
  const { detachedRestartSpec, decidedPidsOf, DECIDED_PIDS_ENV } = await import("../src/lifecycle.ts");
  const child = { ...fresh, full: true, handOff: true, judgeManager: async () => { throw new Error("must not be asked"); } };
  const done = await planRestart(facts(child));
  ok(done.kind === "replaced" && done.pid === 77 && done.was.join() === "42", "a --full hand-off whose decided manager was bounced meanwhile, the fleet on the target → nothing to do", done);
  ok((await planRestart(facts({ ...child, managerPids: [42] }))).kind === "full", "…the manager it was decided on still runs → it bounces (its parent's decision)");
  ok((await planRestart(facts({ ...child, pendingRevive: true }))).kind === "full", "…the restart between left a revive list → it bounces and revives it");
  ok((await planRestart(facts({ ...child, runtime: "tmux", full: false, runningRuntime: "pty" }))).kind === "full", "…a runtime switch the restart between didn't apply → it still switches");
  ok((await planRestart(facts({ ...child, handOff: false }))).kind === "full", "a terminal --full is never skipped (the operator asked; two of them still double-bounce, by design)");
  const spec = detachedRestartSpec("beta", undefined, "s1", [42, 43]);
  ok(spec.argv.join(" ") === "restart --full --space beta" && spec.env.PAW_WAKE_AGENT === "s1" && spec.env[DECIDED_PIDS_ENV] === "42,43", "the child is started with --full AND the manager pids its parent decided on", spec);
  ok(detachedRestartSpec("beta", "tmux", "s1", []).env[DECIDED_PIDS_ENV] === "" && detachedRestartSpec("beta", "tmux", "s1", []).argv[1] === "tmux", "…none running when decided = an empty list; a runtime switch keeps its runtime");
  ok(decidedPidsOf({ [DECIDED_PIDS_ENV]: "42,43" }).join() === "42,43" && decidedPidsOf({ [DECIDED_PIDS_ENV]: "" }).length === 0, "decidedPidsOf reads them back");
  ok(throws(() => decidedPidsOf({ PAW_WAKE_AGENT: "s1" }), /without PAW_RESTART_DECIDED_PIDS/) && throws(() => decidedPidsOf({ [DECIDED_PIDS_ENV]: "42,x" }), /not a list of pids/), "a child without them, or with a malformed list, fails loud — nothing restarted");
}
ok((await planRestart(facts({ ...fresh, full: true }))).kind === "full", "--full bounces even a fresh manager (the operator asked)");

console.log("judgeManager");
{
  const { judgeManager, classifyPsMiss, SLOW_LINK_MS, MANAGER_JUDGE_MS, MANAGER_REJOIN_MS, judgeTimeouts, slowLinkMs } = await import("../src/manager-verdict.ts");
  const { MeshUnreachableError } = await import("../src/lifecycle.ts");
  /** A scripted world: `links` (a greeting in ms on a loopback link, `{ms, rtt}`, or a down reason) and `answers` are
   *  consumed in order, the last one repeating. */
  type Reply = { ok: boolean; error?: string; code?: string };
  const world = (links: Array<number | string | { ms: number; rtt: number }>, answers: Reply[] | ((t: number) => Reply), psMs = 0) => {
    let t = 0;
    let li = 0;
    let ai = 0;
    const said: string[] = [];
    const deps = {
      link: async () => {
        const l = links[Math.min(li++, links.length - 1)]!;
        return typeof l === "number" ? { ok: true as const, ms: l, rttMs: 0 } : typeof l === "string" ? { ok: false as const, why: l } : { ok: true as const, ms: l.ms, rttMs: l.rtt };
      },
      ps: async () => {
        t += psMs;
        ai++;
        return typeof answers === "function" ? answers(t) : answers[Math.min(ai - 1, answers.length - 1)]!;
      },
      now: () => t,
      sleep: async (ms: number) => void (t += ms),
    };
    return { deps, said, opts: { meshWaitMs: 90_000, say: (l: string) => said.push(l) }, elapsed: () => t, asked: () => ai, linked: () => li };
  };
  const ANSWER = { ok: true };
  const TIMEOUT = { ok: false, error: "no manager answered on the endpoint rails (deadline-exceeded: ps got no reply in 10000ms)", code: "deadline-exceeded", unanswered: { command: "ps" } };
  const ABSENT = { ok: false, error: "no manager answered on the endpoint rails (unavailable: no responders)", code: "unavailable", unanswered: { command: "ps" } };
  const RESET = { ok: false, error: "the describe retry for manager could not publish: closed connection", code: "unavailable" };

  let w = world([3], [ANSWER]);
  ok((await judgeManager("beta", "nats://x", w.opts, w.deps)).kind === "answered", "a fast link and an answer → answered");

  w = world(["connection refused", "connection refused", 3], [ANSWER]);
  let v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "answered" && w.said.length === 1 && /waiting up to 90s/.test(w.said[0]!), "a down mesh is waited out (said once), THEN the manager is asked — the stale-verdict bug", { v, said: w.said });

  w = world(["connection refused"], [ANSWER]);
  let threw: unknown;
  try {
    await judgeManager("beta", "nats://x", w.opts, w.deps);
  } catch (e) {
    threw = e;
  }
  ok(threw instanceof MeshUnreachableError && /nothing was restarted/.test((threw as Error).message) && w.asked() === 0, "a mesh still down after the wait → mesh unreachable, nothing restarted, the manager never judged", (threw as Error)?.message);

  w = world([SLOW_LINK_MS + 1000], [TIMEOUT]);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "unknown" && /slow/.test(v.why) && w.asked() === 0, "a slow link (the 1.5s latency toxic) → unknown, never hung", v);

  w = world([3], [TIMEOUT], 10_000);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "silent" && w.elapsed() >= MANAGER_JUDGE_MS && /no answer in/.test(v.why), "silence on a fast, steady link for the readiness window → silent (the one verdict that bounces)", { v, t: w.elapsed() });

  w = world([3, 900], [TIMEOUT], 10_000);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "unknown" && /slow/.test(v.why), "a link that slows mid-judgement → unknown", v);

  w = world([3, "hung up"], [TIMEOUT]);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "unknown" && /mesh dropped/.test(v.why), "the mesh drops while asking → unknown", v);

  w = world([3], [RESET]);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "unknown" && /link dropped/.test(v.why), "a ps that failed on the transport (closed connection) → unknown", v);

  w = world([3], (t) => (t >= 45_000 ? ANSWER : ABSENT), 100);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "answered" && w.elapsed() > MANAGER_JUDGE_MS, "a manager with NO responder (redialling after an outage) gets the rejoin window, then answers", { v, t: w.elapsed() });

  w = world([3], [ABSENT], 100);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "silent" && w.elapsed() >= MANAGER_REJOIN_MS, "still off the mesh after the rejoin window → silent", { v, t: w.elapsed() });

  // round 2's 840s burst: after B10's 75s outage the manager was still redialling; its describe went unanswered, the
  // restart read "silent" after 21s and bounced a fleet the manager then despawned seconds later
  const NODESCRIBE = { ok: false, error: "no manager answered on the endpoint rails (deadline-exceeded: no describe reply from manager within 10000ms on the ep rail)", code: "deadline-exceeded", unanswered: { command: "describe" } };
  ok(classifyPsMiss(NODESCRIBE).kind === "absent", "classifyPsMiss: an unanswered DESCRIBE is a manager not serving its endpoint (redialling), not a hung ps");
  w = world(["connection refused", 3], (t) => (t >= 1_000 + 40_000 ? ANSWER : NODESCRIBE), 500);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "answered", "after a mesh it waited out, a manager that takes 40s+ to rejoin is waited for (the rejoin window), not bounced at 21s", { v, t: w.elapsed() });
  w = world([3], [TIMEOUT], 10_000);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "silent" && w.elapsed() < MANAGER_REJOIN_MS, "a manager that resolved but leaves `ps` unanswered on a steady link is silent after the readiness window", { v, t: w.elapsed() });

  // review of PR #171, P0 gap 2: every ps failure that wasn't transport, credentials or absent read "silent", so after
  // the 20s window a fast link bounced a manager that had ANSWERED (with an error), or that paw couldn't ask at all
  const ANSWERED_ERROR = { ok: false, error: "the manager could not list its seats: store read failed", code: "internal" };
  const MISMATCH = { ok: false, error: "contract-mismatch: the manager's contract digest differs from the caller's", code: "contract-mismatch" };
  const NOT_FOUND = { ok: false, error: "not-found: no endpoint manager in space beta", code: "not-found" };
  const BARE_DEADLINE = { ok: false, error: "deadline-exceeded: ps got no reply in 10000ms", code: "deadline-exceeded" };
  for (const [label, r] of [["a reply the manager sent ({ok:false})", ANSWERED_ERROR], ["a contract mismatch", MISMATCH], ["not-found", NOT_FOUND], ["a deadline WITHOUT cotal's unanswered marker", BARE_DEADLINE], ["a local resolve error", { ok: false, error: "paw: can't read the space auth for beta: ENOENT" }]] as const) {
    ok(classifyPsMiss(r).kind === "unknown", `classifyPsMiss: ${label} is no verdict, never silence`, classifyPsMiss(r));
    w = world([3], [r], 100);
    v = await judgeManager("beta", "nats://x", w.opts, w.deps);
    ok(v.kind === "unknown" && w.elapsed() < MANAGER_JUDGE_MS, `…and the judge keeps the manager at once on ${label}, never "isn't answering" after the window`, { v, t: w.elapsed() });
  }
  ok(classifyPsMiss({ ok: false, error: "no manager answered on the endpoint rails (cancelled: x)", code: "cancelled", unanswered: { command: "ps" } }).kind === "unknown", "classifyPsMiss: an unanswered request with a code that isn't a timeout is no verdict");
  {
    const { railFailure } = await import("../src/control.ts");
    const { EpEnvelopeError, EP_UNANSWERED } = await import("@cotal-ai/core");
    const marked = railFailure(new EpEnvelopeError("deadline-exceeded", "ps got no reply in 10000ms", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "ps", rail: "ep" }]));
    ok(marked.unanswered?.command === "ps" && /no manager answered/.test(marked.error ?? ""), "railFailure carries cotal's unanswered marker and the command it names", marked);
    const bare = railFailure(new EpEnvelopeError("deadline-exceeded", "a caller-side read failed after the describe"));
    ok(bare.unanswered === undefined && classifyPsMiss(bare).kind === "unknown", "railFailure: the same code without the marker carries none, and is no verdict", bare);
    const describe = railFailure(new EpEnvelopeError("deadline-exceeded", "no describe reply from manager within 10000ms on the ep rail", [{ kind: EP_UNANSWERED, endpoint: "manager", command: "describe", rail: "ep" }]));
    ok(classifyPsMiss(describe).kind === "absent", "railFailure → classifyPsMiss: an unanswered describe is a manager off its rails", describe);
  }

  w = world([3], [{ ok: false, error: "Permissions Violation for Publish to \"$SRV.x\"" }]);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "unknown" && /refused/.test(v.why), "a probe the broker refuses (credentials) → unknown, never hung", v);

  // review of PR #171, finding 6: the fixed 500ms called a remote broker's normal greeting (TCP + INFO + TLS, ~4 round
  // trips: ~600ms at 150ms) slow, so a smart restart never judged a remote manager — slow is relative to the round trip
  w = world([{ ms: 600, rtt: 150 }], [ANSWER]);
  ok((await judgeManager("beta", "tls://x", w.opts, w.deps)).kind === "answered" && w.asked() === 1, "a remote broker's normal 600ms greeting (150ms round trip) is not a slow link — its manager is judged");
  w = world([{ ms: 600, rtt: 150 }], [TIMEOUT], 10_000);
  v = await judgeManager("beta", "tls://x", w.opts, w.deps);
  ok(v.kind === "silent", "…and a remote manager silent on its steady link for the window → silent (a smart restart can replace it)", v);
  w = world([{ ms: 2000, rtt: 150 }], [ANSWER]);
  ok((await judgeManager("beta", "tls://x", w.opts, w.deps)).kind === "unknown" && w.asked() === 0, "a remote greeting of 13 round trips is slow → unknown");
  ok(slowLinkMs({ rttMs: 1 }) === SLOW_LINK_MS && slowLinkMs({ rttMs: 150 }) === 900, "slowLinkMs: never under 500ms, else 6 round trips (a latency toxic delays data, not the TCP connect)");
  ok(judgeTimeouts(3).resolveMs === 10_000 && judgeTimeouts(3).psMs === 10_000 && judgeTimeouts(2000).resolveMs === 30_000, "judgeTimeouts: 10s each on any link under ~0.7s, room for a slower one's ~15 round trips");
  {
    const { linkOf } = await import("../src/connect-diag.ts");
    const trace = { host: "b", port: 4222, stepMs: 5000, info: { tlsRequired: true, authRequired: true }, steps: [{ step: "dns" as const, ms: 4, outcome: "ok" as const }, { step: "tcp" as const, ms: 150, outcome: "ok" as const }, { step: "info" as const, ms: 150, outcome: "ok" as const }, { step: "tls" as const, ms: 300, outcome: "ok" as const }] };
    const l = linkOf(trace);
    ok(l.ok && l.ms === 600 && l.rttMs === 150, "linkOf: the greeting (DNS excluded) and the TCP connect as the round trip", l);
  }
  // finding 7: a `no responders` miss comes back at once; every 500ms a fresh control (connect + describe) plus a raw link
  // check, for the whole 80s rejoin window = ~300 connections per restart, right after a broker outage
  w = world([3], [ABSENT], 0);
  v = await judgeManager("beta", "nats://x", w.opts, w.deps);
  ok(v.kind === "silent" && w.elapsed() >= MANAGER_REJOIN_MS && w.asked() <= 25 && w.linked() <= 26, `an absent manager for the whole rejoin window is asked on a backoff, not every 500ms (${w.asked()} probes, ${w.linked()} link checks)`);
  {
    const vsrc = readFileSync(join(REPO, "src", "manager-verdict.ts"), "utf8");
    ok(/ctl \?\?= new ManagerControl\(/.test(vsrc) && /if \(!r\.ok && ctl\.stale\) await drop\(\)/.test(vsrc) && /await d\.close\?\.\(\)/.test(vsrc), "the judgement rides ONE control handle (a failed rail is dropped and reopened), closed when the verdict is in");
  }
  ok(classifyPsMiss(ABSENT).kind === "absent" && classifyPsMiss(TIMEOUT).kind === "silent" && classifyPsMiss(RESET).kind === "transport", "classifyPsMiss: no responders / deadline / closed connection");
  ok(classifyPsMiss({ ok: false } as { error?: string }).kind === "unknown", "classifyPsMiss: a failure with no text is no verdict, never silence");
}

console.log("slow links read as slow, not dead (chaos round 2, item 10)");
{
  const { probeTimeouts, READY_PROBE_MS } = await import("../src/lifecycle.ts");
  const fast = probeTimeouts(3);
  ok(fast.resolveMs === READY_PROBE_MS && fast.psMs === 2000, "a working link keeps the fast readiness probe (an early attempt must fail fast and retry)", fast);
  const slowT = probeTimeouts(1500);
  ok(slowT.resolveMs === 18_000 && slowT.psMs === 6000, "a 1.5s link gets timeouts that fit its ~10 round trips (a 1.5s resolve failed every attempt; measured 15s)", slowT);
  const lc = readFileSync(join(REPO, "src", "lifecycle.ts"), "utf8");
  ok(/const link = await checkLink\(server, linkStepMs\(readyMs\)\);\s*const slowGreetingMs = link\.ok && link\.ms >= slowLinkMs\(link\) \? link\.ms : undefined;\s*const slowDialMs = measured !== undefined && measured >= SLOW_LINK_MS \? measured : undefined;\s*if \(await managerReady\(space, server, Math\.max\(0, readyMs - \(Date\.now\(\) - t0\)\), probeTimeouts\(link\.ok \? link\.ms : 0\)\)\)/.test(lc), "ensure(): after a failed probe the readiness wait measures the link within its own window (or takes what this process's dials measured, when the window is too short to see a slow greeting) and probes with timeouts that fit it");
  ok(/const measured = linkSeen\(server\)\?\.dialMs;\s*if \(deadline !== undefined && readyMs === 0\)\s*throw new DeadlineError\(/.test(lc), "ensure(): a deadline spent before the manager could be asked is said as that (DeadlineError), never \"isn't answering (it had 0s)\"");
  {
    // review of PR #171, finding 5: the link check had no bound — a link that accepts and never greets cost 3 × 5s
    const { linkStepMs } = await import("../src/lifecycle.ts");
    ok(linkStepMs(20_000) === 5_000 && linkStepMs(6_000) === 2_000 && linkStepMs(100) === 250, "linkStepMs: a third of the window per step, capped at 5s, floored at 250ms");
  }
  ok(/resolveMs: t\.resolveMs, only: \["ps"\]/.test(lc), "the readiness probe resolves only `ps` (the one command it sends)");
  ok(/`the broker's greeting took \$\{slowGreetingMs\}ms` : slowDialMs !== undefined \? `a connect to the broker took[\s\S]{0,300}isn't answering through a slow link — \$\{how\}, so this says nothing about a hang/.test(lc), "…a slow link that still doesn't carry an answer is said as a slow link (its greeting, or the connects this process measured), never as a hung manager");
  {
    // the refusal vocabulary the chaos oracles hold every non-zero exit to (round 2's second validation: B1 3-no-reason
    // on "didn't answer through a slow link", which used none of its words)
    const { refusalReason } = await import("../chaos/oracles/vocab.mjs");
    const line = "paw: beta's manager (pid 19255) isn't answering through a slow link — the broker's greeting took 2131ms, so this says nothing about a hang — and paw won't start a second one · retry once the link settles";
    ok(refusalReason(line, "s1"), "…in the CLI's refusal vocabulary (a refusal word + it names the manager)");
  }
  ok(/isReachable\(server, \{ \.\.\.\(creds \? \{ creds \} : \{\}\), timeoutMs: LINK_STEP_MS \}\)/.test(lc), "ensureMesh probes the broker with the 5s link step, not cotal's 1s (a 1.5s greeting is a broker that answers)");
}

console.log("releaseIdOfRoot");
ok(releaseIdOfRoot(rel("abc123def456")) === "abc123def456", "a release dir → its id");
ok(releaseIdOfRoot(join(rel("abc123def456"), "src")) === undefined, "a path inside a release isn't a root");
ok(releaseIdOfRoot("/Users/x/Github/paw") === undefined, "the checkout → undefined");
ok(releaseIdOfRoot(releasesDir()) === undefined, "the releases dir itself → undefined");
ok(releaseIdOfRoot(rel(".staging-x")) === undefined, "a staging dir → undefined");

// ---- prune never deletes a release in use --------------------------------------------------------
console.log("prune");
const listing = [
  `/n/node ${rel("111111111111")}/bin/cotald.ts supervise --space paw --server nats://127.0.0.1:4222 --runtime tmux`,
  `/bin/sh -c ... ${rel("222222222222")}/src/hub/daemon.mjs --space paw --socket /x`,
  `/n/node /Users/x/Github/paw/bin/paw.ts status`,
  `/n/node ${rel("current")}/bin/paw.ts web`,
].join("\n");
const used = releasesInUse(listing);
ok(used.has("111111111111") && used.has("222222222222") && used.size === 2, "in use: every release a live command line names (not `current`, not the checkout)", [...used]);
for (const id of ["111111111111", "222222222222", "333333333333", "444444444444"]) {
  mkdirSync(releasePath(id), { recursive: true });
  await new Promise((r) => setTimeout(r, 15)); // distinct mtimes → a stable newest-first order
}
activateRelease("444444444444");
const pruned = pruneReleases(1, () => new Set(["111111111111"]));
ok(pruned.removed.join() === "333333333333,222222222222" || pruned.removed.sort().join() === "222222222222,333333333333", "prune removes old releases nothing runs", pruned);
ok(pruned.kept.join() === "111111111111", "prune keeps (and names) the old release a live manager runs", pruned);
ok(releasesInUse().size >= 0, "releasesInUse reads the real process table without throwing");

console.log("restart args");
ok(parseArgs(["--full"], "restart").full === true, "restart --full parses");
ok(parseArgs(["--full", "--space", "s"], "restart").space === "s", "restart --full --space s");
ok(throws(() => parseArgs(["--full", "--mailbox"], "restart")), "--full with --mailbox fails loud");
ok(throws(() => parseArgs(["alice", "--full"], "restart")), "--full with an agent fails loud");
ok(parseArgs(["tmux", "--full"], "restart").runtime === "tmux", "a runtime with --full is still a runtime restart");

rmSync(home, { recursive: true, force: true });
rmSync(base, { recursive: true, force: true });
rmSync(stamped, { recursive: true, force: true });
if (failures) {
  console.error(`\n${failures} check(s) FAILED`);
  process.exit(1);
}
console.log("\nall smart-restart checks passed");
