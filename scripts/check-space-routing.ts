/**
 * An explicitly named space is ALWAYS the space a command acts on — never PAW_SPACE or the default.
 *
 * Incident (2026-12-01, ce8b901): `paw attach yapless#paw` with PAW_SPACE=team2027 in the shell probed
 * team2027's hung manager — the bin/paw.ts gate and open.ts passed the space to ensure() only when it was
 * REMOTE, and ensure() fell back to PAW_SPACE. The operator runs with PAW_SPACE=team2027 permanently, so
 * every such fallback is a live bug. The sweep after it found the same fallback in status, chat, stop, rm,
 * rename, teleport (`ensureSpaceFor`), the `paw cotal` passthrough and resolveAddress's bare-host lookup.
 *
 * Three layers:
 *   1. every paw verb (src/command-modules.ts + the inline ones) is either a case below or an exemption
 *      with its reason, and NEEDS_MESH / NEEDS_MANAGER (read from bin/paw.ts) are all cases — a new verb
 *      can't ship unclassified;
 *   2. the REAL CLI, with PAW_SPACE = space A, runs each case naming space B (`--space B` / `x#B`) — local
 *      and remote — in a FRESH fixture home under scripts/space-routing-hook.mjs. The hook records the
 *      space of every ensure/restartManager/stop, every pawServer(space) (the one way a space becomes a
 *      broker URL), every ManagerControl and every CotalEndpoint. The FIRST ensure returns without booting,
 *      so the verb's own body runs past the gate (its dials go to a dead port and fail there); later
 *      ensures and every restartManager/stop throw, so nothing boots or is killed. Any record of a space
 *      other than B fails; a verb that brings daemons up must have recorded B; a run that timed out
 *      fails; a case that names no daemon must exit 0 or with its own expected refusal. Control runs prove
 *      the hook sees A when nothing is named, and that an empty `--space ""` is refused, never PAW_SPACE;
 *   3. a lint over src/ + bin/: every `ensure({…})` names its `space` (never `space: resolveSpace()` /
 *      `callerSpace()` / `defaultSpaceFor()` inline), no `pawServer()`/`isRemoteSpace()`
 *      without one (src/server.ts keeps its default only because it is in the manager fingerprint), and
 *      no `ensureSpaceFor` / `ensureSpace:` comes back.
 * Hermetic: realpath'd temp PAW_HOME, test-<pid> spaces, PAW_RELEASE=dev, PAW_SERVER on a dead port,
 * COTAL_* stripped. Run: pnpm check:space-routing
 */
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
// Under /tmp, not os.tmpdir(): macOS's /var/folders/… home made `spaces/<s>/hub.sock` longer than a unix
// socket allows, so `paw hub` refused before it ever resolved its space.
const home = realpathSync(mkdtempSync("/tmp/paw-sr-"));
const A = `test-${process.pid}-a`; // PAW_SPACE: what a dropped space falls back to
const B = `test-${process.pid}-b`; // the space every case names
const C = `test-${process.pid}-c`; // a second local space for `move --to-space` (holds agent `zed`)
const R = `test-${process.pid}-r`; // a remote-record space, named the same way
const DEAD = "nats://127.0.0.1:1";
process.env.PAW_HOME = home;
process.env.PAW_SPACE = A;
process.env.PAW_RELEASE = "dev";
process.env.PAW_SERVER = DEAD;
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}

// ── fixtures: agent `alf` in A, B and R, each on its own folder — a fresh home per run, since a verb's
// body now runs (`paw rm alf#B` really removes alf from B) and runs go in parallel ───────────────────
const { ensurePersonaFile, setFolderName } = await import("../src/addressing.ts");
const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
const remoteRoot = realpathSync(mkdtempSync(join(tmpdir(), "paw-space-routing-root-")));
const folderOf = (h: string, s: string) => join(h, "work", `alf-${s}`);
let homes = 0;
function fixtureHome(): string {
  const h = join(home, `h${homes++}`);
  mkdirSync(h);
  process.env.PAW_HOME = h;
  writeRemoteMesh({ space: R, server: "tls://127.0.0.1:1", root: remoteRoot, ts: new Date().toISOString() });
  for (const s of [A, B, R]) {
    mkdirSync(folderOf(h, s), { recursive: true });
    ensurePersonaFile(s, setFolderName(s, folderOf(h, s), "alf").name, { kind: "folder" });
  }
  mkdirSync(join(h, "work", "zed"), { recursive: true });
  ensurePersonaFile(C, setFolderName(C, join(h, "work", "zed"), "zed").name, { kind: "folder" });
  process.env.PAW_HOME = home;
  return h;
}

// ── 1. every verb is classified ────────────────────────────────────────────────────────────────────
type Expect = "ensure" | "ctl" | "none";
/** argv for space `s` in fixture home `h` (`--space s` / `alf#s`); `ensure` = the verb must ensure()/restart/
 *  stop `s`, `ctl` = it must at least open a manager rail on `s`, `none` = it names no daemon — then nothing may
 *  name another space AND it must exit 0, or 1 with stderr matching `refuses` (its own expected refusal), so
 *  an early crash or a hang can't pass. */
type Case = { argv: (s: string, h: string) => string[]; expect: Expect; cwd?: (h: string, s: string) => string; remote?: Expect; refuses?: (s: string) => RegExp };
const CASES: Record<string, Case> = {
  claude: { argv: (s) => ["--name", `alf#${s}`, "--no-attach"], expect: "ensure", cwd: folderOf },
  chat: { argv: (s) => [`@alf#${s}`], expect: "ensure", remote: "ensure" },
  open: { argv: (s) => [`alf#${s}`, "--no-attach"], expect: "ensure", remote: "ensure" },
  attach: { argv: (s) => [`alf#${s}`], expect: "ensure", remote: "ensure" },
  adopt: { argv: (s) => [".", "--no-start", "--space", s], expect: "none", cwd: folderOf, refuses: (s) => new RegExp(`no claude sessions found for \\S*/alf-${s} `) },
  hire: { argv: (s) => ["@bob", "a task", "--space", s], expect: "ensure", cwd: folderOf },
  rename: { argv: (s) => [`alf#${s}`, "alf2"], expect: "ensure" },
  rm: { argv: (s) => [`alf#${s}`], expect: "ensure" },
  archive: { argv: (s) => [`alf#${s}`], expect: "ensure" },
  unarchive: { argv: (s) => ["alf", "--space", s], expect: "none", refuses: (s) => new RegExp(`no archived agent "alf" in space ${s} `) },
  persona: { argv: (s) => [`alf#${s}`], expect: "none" },
  status: { argv: (s) => ["--space", s], expect: "ensure", remote: "ensure" },
  ps: { argv: (s) => ["--space", s], expect: "ensure" },
  ls: { argv: (s) => ["--space", s], expect: "ensure" },
  sessions: { argv: (s) => ["--space", s], expect: "none", cwd: folderOf },
  log: { argv: (s) => [`alf#${s}`], expect: "none", refuses: () => /"alf" is pinned to session \S+ but it has no transcript yet/ },
  inbox: { argv: (s) => ["--space", s], expect: "ensure", remote: "ensure" },
  dm: { argv: (s) => [`alf#${s}`, "hi"], expect: "ensure", remote: "ensure" },
  stop: { argv: (s) => [`alf#${s}`], expect: "ensure", remote: "ensure" },
  unstick: { argv: (s) => [`alf#${s}`], expect: "ctl" },
  type: { argv: (s) => [`@alf#${s}`, "hello"], expect: "ctl" },
  msg: { argv: (s) => ["#general", "hi", "--space", s], expect: "ensure" },
  ask: { argv: (s) => ["somerole", "hi", "--space", s], expect: "ensure" },
  who: { argv: (s) => ["--space", s], expect: "ensure", remote: "ensure" },
  history: { argv: (s) => ["--space", s], expect: "ensure" },
  bind: { argv: (s) => ["--space", s], expect: "ensure" },
  files: { argv: (s) => ["--space", s], expect: "ensure" },
  watch: { argv: (s) => ["--space", s], expect: "ensure" },
  runtime: { argv: (s) => ["--space", s], expect: "none" },
  restart: { argv: (s) => [`alf#${s}`], expect: "ensure", remote: "ensure" },
  hub: { argv: (s) => ["--space", s], expect: "none" },
  mcp: { argv: (s) => ["ls", "--to", `alf#${s}`], expect: "none", refuses: () => /"alf" is not sandboxed/ },
  global: { argv: (s) => ["--space", s], expect: "ensure" },
  sleep: { argv: (s) => [`alf#${s}`, "--after", "2h"], expect: "none" },
  start: { argv: (s) => [`alf#${s}`], expect: "ensure", remote: "ensure" },
  move: { argv: (s) => [`alf#${s}`, "--to-space", C, "--dry-run"], expect: "ensure" },
  relocate: { argv: (s, h) => [`alf#${s}`, join(h, "work", "moved"), "--dry-run"], expect: "ensure" },
  optimize: { argv: (s) => ["--dry-run", "--space", s], expect: "ensure" },
  top: { argv: (s) => ["--space", s], expect: "ctl" },
  tidy: { argv: (s) => ["--dry-run", "--space", s], expect: "ensure" },
  cron: { argv: (s) => ["add", `alf#${s}`, "--in", "5m", "hi"], expect: "none" },
  github: { argv: (s) => ["forward", "status", "--space", s], expect: "none" },
  nice: { argv: (s) => [`alf#${s}`, "5"], expect: "none" },
  mesh: { argv: () => ["ls"], expect: "none" },
  office: { argv: (s) => ["status", "--space", s], expect: "none", refuses: (s) => new RegExp(`space "${s}" has no office`) },
  // every space's streams, read off the local broker (dead here) — it names no space it could get wrong
  spaces: { argv: () => ["--json"], expect: "none", refuses: () => /^connection refused$/m },
  doctor: { argv: (s) => ["--space", s, "--offline", "--json"], expect: "none" },
  web: { argv: (s) => ["--space", s, "--no-open", "--port", "65000"], expect: "ensure" },
  // inline verbs (bin/paw.ts answers them itself)
  cotal: { argv: (s) => ["ps", "--space", s], expect: "ensure", remote: "ensure" },
  down: { argv: (s) => ["--space", s], expect: "ensure" },
};
/** Verbs never run here, each with why — the rest of the check still lints their code. */
const EXEMPT: Record<string, string> = {
  mailbox: "the daemon ensure() itself spawns with --space (lifecycle mailboxArgs, check:mailbox); run here it would dial forever",
  release: "machine-wide snapshot of the checkout; names no space",
  launchd: "writes ~/Library/LaunchAgents plists and drives launchctl — never from a test",
  teleport: "drives ssh/fly transports; its stop/start go through withEnsuredManager(space) (typed + linted below)",
  __teleport: "the remote half of teleport, spoken over ssh with --space; `probe` names no space",
  "acp-host": "builds the Rust ACP host with cargo; names no space",
  sandbox: "drives Apple container VMs; names no space it could drop to the mesh",
  completion: "prints/installs the shell stub (install writes the shell rc); names no space",
  __complete: "never ensures; the space its agent names come from is checked directly below (completionSpace)",
};
const INLINE = ["cotal", "down"];

const { COMMAND_LOADERS } = await import("../src/command-modules.ts");
const binSrc = readFileSync(join(REPO, "bin", "paw.ts"), "utf8");
const setOf = (name: string): string[] => {
  const m = binSrc.match(new RegExp(`const ${name} = new Set\\(\\[([^\\]]*)\\]\\)`));
  if (!m) throw new Error(`check:space-routing: no \`const ${name} = new Set([…])\` in bin/paw.ts — update this check`);
  return [...m[1].matchAll(/"([^"]+)"/g)].map((x) => x[1]);
};
console.log("1. every verb is a case or an exemption");
{
  const verbs = [...Object.keys(COMMAND_LOADERS), ...INLINE];
  const missing = verbs.filter((v) => !(v in CASES) && !(v in EXEMPT));
  const stale = [...Object.keys(CASES), ...Object.keys(EXEMPT)].filter((v) => !verbs.includes(v));
  const both = Object.keys(CASES).filter((v) => v in EXEMPT);
  assert(missing.length === 0, `every verb classified${missing.length ? ` — add a case or an exemption for: ${missing.join(", ")}` : ""}`);
  assert(stale.length === 0, `no case/exemption for a verb that no longer exists${stale.length ? `: ${stale.join(", ")}` : ""}`);
  assert(both.length === 0, `no verb is both a case and an exemption${both.length ? `: ${both.join(", ")}` : ""}`);
  for (const set of ["NEEDS_MESH", "NEEDS_MANAGER"]) {
    const gated = setOf(set);
    const notEnsured = gated.filter((v) => CASES[v]?.expect !== "ensure");
    assert(gated.length > 0 && notEnsured.length === 0, `every ${set} verb (${gated.join(", ")}) is an "ensure" case${notEnsured.length ? ` — not: ${notEnsured.join(", ")}` : ""}`);
  }
}

// ── 2. the real CLI, PAW_SPACE=A, naming B ─────────────────────────────────────────────────────────
type Trace = { what: string; space: unknown };
type Ran = { traces: Trace[]; status: number | null; err: string };
const hook = join(REPO, "scripts", "space-routing-hook.mjs");
const bin = join(REPO, "bin", "paw.ts");
let seq = 0;
function runPaw(argv: string[], cwd: string, h: string): Promise<Ran> {
  const trace = join(home, `trace-${seq++}.jsonl`);
  writeFileSync(trace, "");
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", hook, bin, ...argv], {
      cwd,
      env: { ...process.env, PAW_HOME: h, PAW_ROUTING_TRACE: trace },
      stdio: ["pipe", "ignore", "pipe"],
    });
    child.stdin.end();
    let err = "";
    child.stderr.on("data", (d: Buffer) => (err += d.toString()));
    const killer = setTimeout(() => child.kill("SIGKILL"), RUN_MS);
    child.on("close", (status) => {
      clearTimeout(killer);
      const traces = readFileSync(trace, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as Trace);
      resolve({ traces, status, err });
    });
  });
}
const STUBBED = new Set(["ensure", "restartManager", "stop"]);
const RUN_MS = 90_000;
/** The verb's own last words, minus bin/paw.ts's stamped `paw <cmd> failed` closer. */
const lastWords = (err: string) =>
  err
    .trim()
    .split("\n")
    .filter((l) => !/^\[[^\]]+\] paw .* failed \(exit \d+\)$|DeprecationWarning|--trace-deprecation/.test(l))
    .slice(-2)
    .join(" | ")
    .slice(0, 240);
function judge(label: string, space: string, c: Case, expect: Expect, r: Ran): void {
  const wrong = r.traces.filter((t) => t.space !== space);
  const named = r.traces.filter((t) => t.space === space);
  const seen = r.traces.map((t) => `${t.what}:${String(t.space)}`).join(" ") || "nothing";
  const why = `(saw ${seen}; exit ${r.status}; ${lastWords(r.err) || "no stderr"})`;
  if (r.status === null) return assert(false, `${label} finishes (killed after ${RUN_MS / 1000}s — a hang hides what it would have dialled) ${why}`);
  if (wrong.length) return assert(false, `${label} acts on ${space} only ${why}`);
  if (expect === "ensure") return assert(named.some((t) => STUBBED.has(t.what)), `${label} ensures ${space} ${why}`);
  if (expect === "ctl") return assert(named.length > 0, `${label} probes ${space} ${why}`);
  const refuses = c.refuses?.(space);
  const refused = r.status === 1 && !!refuses?.test(r.err);
  assert(r.status === 0 || refused, `${label} names no other space and ${r.status === 0 ? "exits 0" : `exits with its own refusal${refuses ? ` (${refuses})` : " (none declared — add `refuses`)"}`} ${why}`);
}

console.log(`2. the real CLI under PAW_SPACE=${A}`);
{
  // Control: nothing named → PAW_SPACE, so the hook demonstrably sees a fallback when there is one.
  const ctl = await runPaw(["status"], home, fixtureHome());
  assert(ctl.traces.some((t) => t.what === "ensure" && t.space === A), `control: \`paw status\` with nothing named ensures PAW_SPACE (${A}) — the hook is live`);
  // An empty --space (`--space "$S"`, S unset) is refused before anything resolves a space — it used to read
  // as "not named", so the gate took PAW_SPACE while the verb kept `--space ''`.
  for (const argv of [["who", "--space", ""], ["status", "--space="], ["stop", "alf", "--space", ""], ["cotal", "ps", "--space", ""], ["down", "--space", ""], ["dm", "alf", "hi", "--space"]]) {
    const r = await runPaw(argv, home, fixtureHome());
    assert(
      r.status === 1 && r.traces.length === 0 && /--space needs a space name/.test(r.err),
      `\`paw ${argv.map((a) => (a === "" ? '""' : a)).join(" ")}\` is refused before any space is touched (saw ${r.traces.map((t) => `${t.what}:${String(t.space)}`).join(" ") || "nothing"}; exit ${r.status}; ${lastWords(r.err)})`,
    );
  }

  const jobs: Array<() => Promise<void>> = [];
  for (const [verb, c] of Object.entries(CASES)) {
    for (const [space, expect] of [[B, c.expect], ...(c.remote ? [[R, c.remote]] : [])] as Array<[string, Expect]>) {
      const h = fixtureHome();
      const argv = [verb, ...c.argv(space, h)];
      jobs.push(async () => judge(`paw ${argv.join(" ")}`, space, c, expect, await runPaw(argv, c.cwd ? c.cwd(h, space) : h, h)));
    }
  }
  // A few at a time: each is a fresh node + the verb's module graph.
  const width = 6;
  for (let i = 0; i < jobs.length; i += width) await Promise.all(jobs.slice(i, i + width).map((j) => j()));
}

{
  // Completion offers the named space's agents, never PAW_SPACE's (the word under the cursor is not a value yet).
  const { completionSpace } = await import("../src/commands/complete.ts");
  assert(completionSpace("chat", ["chat", "--space", B, ""]) === B, "completion: `paw chat --space B <TAB>` lists B's agents");
  assert(completionSpace("stop", ["stop", `--space=${B}`, ""]) === B, "completion: `--space=B` counts too");
  assert(completionSpace("stop", ["stop", ""]) === A, "completion: nothing named → PAW_SPACE");
  assert(completionSpace("stop", ["stop", "--space"]) === A, "completion: a --space still being typed names nothing yet");
}

// ── 3. lint: the space is always threaded ──────────────────────────────────────────────────────────
console.log("3. lint over src/ and bin/");
{
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const e of readdirSync(dir)) {
      const p = join(dir, e);
      if (statSync(p).isDirectory()) walk(p);
      else if (/\.(ts|mts|mjs)$/.test(e)) files.push(p);
    }
  };
  walk(join(REPO, "src"));
  walk(join(REPO, "bin"));
  // Comments out (newlines kept, so line numbers hold); `://` in a URL string is not a comment.
  const code = (src: string) => src.replace(/\/\*[\s\S]*?\*\//g, (c) => c.replace(/[^\n]/g, "")).replace(/(^|[^:])\/\/.*$/gm, "$1");
  const bad: string[] = [];
  for (const f of files) {
    const rel = relative(REPO, f);
    const src = code(readFileSync(f, "utf8"));
    const lineOf = (i: number) => src.slice(0, i).split("\n").length;
    for (const m of src.matchAll(/\bensure\(\s*\{/g)) {
      // the balanced object literal after `ensure({`
      let depth = 0;
      let end = m.index! + m[0].length - 1;
      for (; end < src.length; end++) {
        if (src[end] === "{") depth++;
        else if (src[end] === "}" && --depth === 0) break;
      }
      const obj = src.slice(m.index! + m[0].length - 1, end + 1);
      if (!/(^|[{,\s])space\s*[:,}]/.test(obj)) bad.push(`${rel}:${lineOf(m.index!)} ensure({…}) without space`);
      // naming it as the DEFAULT is the incident in a new spelling: the caller's named space is dropped
      const defaulted = obj.match(/(^|[{,\s])space\s*:\s*(resolveSpace|callerSpace|defaultSpaceFor)\s*\(/);
      if (defaulted) bad.push(`${rel}:${lineOf(m.index!)} ensure({ space: ${defaulted[2]}(…) }) — pass the space the command acts on`);
    }
    for (const m of src.matchAll(/\b(pawServer|isRemoteSpace)\(\s*\)/g)) bad.push(`${rel}:${lineOf(m.index!)} ${m[1]}() without a space`);
    for (const m of src.matchAll(/\bensureSpaceFor\b|\bensureSpace\s*:/g)) bad.push(`${rel}:${lineOf(m.index!)} ${m[0]} (ensures PAW_SPACE for a local space)`);
  }
  assert(bad.length === 0, `every ensure() names its space, never as resolveSpace()/callerSpace()/defaultSpaceFor(); no defaulted pawServer()/isRemoteSpace(); no ensureSpaceFor${bad.length ? `:\n      ${bad.join("\n      ")}` : ""}`);
}

if (!process.env.PAW_SPACE_ROUTING_KEEP) {
  rmSync(home, { recursive: true, force: true });
  rmSync(remoteRoot, { recursive: true, force: true });
} else console.log(`kept ${home}`);
if (existsSync(home) && !process.env.PAW_SPACE_ROUTING_KEEP) throw new Error(`check:space-routing: couldn't remove ${home}`);
if (failures > 0) {
  console.error(`\n${failures} space-routing check(s) failed`);
  process.exit(1);
}
console.log("\nall space-routing checks passed 🐾");
