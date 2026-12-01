/**
 * Hermetic checks for the global launcher (scripts/paw-launcher.sh + scripts/install-launcher.sh) and
 * the CLI's "am I running from a release?" guard (src/release.ts releaseOfCode).
 *
 * The incident (2026-12-01): the checkout's node_modules vanished; the hand-written launcher exec'd
 * `bun bin/paw.ts`, bun AUTO-INSTALLED from its global cache (nkeys 2.1.0 for the lock's 2.0.3), and
 * every command died. Asserted here, each against a fake checkout + fake release under a temp HOME:
 *   - the installer bakes THIS checkout's path (both machines' layouts), keeps the old launcher as .bak
 *   - healthy tree → the checkout, no note, bun called with --no-install, args verbatim
 *   - missing / half-installed / lock-drifted node_modules → the current release (or PAW_RELEASE=<id>),
 *     exactly ONE stderr note naming the release and `pnpm install --frozen-lockfile`
 *   - no release, a dangling pointer, a broken release, PAW_RELEASE=dev → loud failure, nothing run
 *   - the node fallback (no bun) follows the same choice via bin/paw.mjs
 *   - the INSTALLED bun really refuses to auto-install under --no-install (not assumed: run it)
 *   - the healthy path's overhead stays in the few-ms budget
 *   - an empty PATH still gets the real verdict; PAW_LAUNCHER_NODE (a launchd job's / the plugin's node) runs
 *     node, never bun, and isn't inherited
 *   - the three launchd jobs' real argv (shim → rendered launcher → node) and the cotal plugin's pawExec go
 *     through the same judgement (they ran bin/paw.ts raw before); the real chain answers `global --help`
 *   - the installer keeps a symlinked launcher as the link and refuses a path sh would evaluate
 *
 * No mesh, no daemons, nothing outside a temp dir. Run: pnpm check:launcher
 */
import { spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
const REAL_BUN = join(homedir(), ".bun", "bin", "bun");
const tmp = realpathSync(mkdtempSync(join(tmpdir(), "paw-launcher-")));
process.env.PAW_HOME = join(tmp, "pawhome");
delete process.env.PAW_RELEASE;
const { releaseOfCode, assertRunsFromCheckout, releasesDir, REPO_ROOT } = await import("../src/release.ts");
const { bakedRepo, renderLauncher, treeProblem } = await import("../src/launcher.ts");

let failures = 0;
function ok(cond: boolean, msg: string, detail = ""): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}${detail ? `\n        ${detail.split("\n").join("\n        ")}` : ""}`);
  }
}

/** doctor's TS restatement must give the sh launcher's answer on the same tree. */
function agrees(dir: string, want: string | undefined, when: string): void {
  const got = treeProblem(dir);
  ok(got === want, `treeProblem agrees with the launcher: ${when} → ${want ?? "healthy"}`, String(got));
}

const LOCK = "lockfileVersion: '9.0'\n\nimporters:\n  .: {}\n";
/** A tree the launcher can judge: bin/paw.ts + bin/paw.mjs that say who they are, a lockfile, and
 *  (unless `installed: false`) the two files pnpm leaves behind a finished install. */
function tree(dir: string, label: string, installed = true): void {
  mkdirSync(join(dir, "bin"), { recursive: true });
  const say = `console.log(JSON.stringify({ label: ${JSON.stringify(label)}, argv: process.argv.slice(2), execArgv: process.execArgv, launcherNode: process.env.PAW_LAUNCHER_NODE ?? null, runtime: process.versions.bun ? "bun" : "node" }));\n`;
  writeFileSync(join(dir, "bin", "paw.ts"), say);
  writeFileSync(join(dir, "bin", "paw.mjs"), say);
  writeFileSync(join(dir, "pnpm-lock.yaml"), LOCK);
  if (installed) install(dir);
}
function install(dir: string): void {
  mkdirSync(join(dir, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(dir, "node_modules", ".modules.yaml"), "layoutVersion: 5\n");
  cpSync(join(dir, "pnpm-lock.yaml"), join(dir, "node_modules", ".pnpm", "lock.yaml"));
}

// ── the fake checkout, with the real launcher + installer in it ──────────────────────────────────────
const repo = join(tmp, "Code", "caffeinum", "paw"); // the mini's layout: no guessed ~/Github/paw anywhere
tree(repo, "checkout");
mkdirSync(join(repo, "scripts"));
for (const f of ["paw-launcher.sh", "install-launcher.sh"]) cpSync(join(REPO, "scripts", f), join(repo, "scripts", f));

const bin = join(tmp, "bin");
const launcher = join(bin, "paw");
const inst = spawnSync("sh", [join(repo, "scripts", "install-launcher.sh"), launcher], { encoding: "utf8" });
ok(inst.status === 0 && existsSync(launcher), "install-launcher.sh writes the launcher", inst.stderr);
const text = readFileSync(launcher, "utf8");
ok(text.includes(`PAW_REPO="\${PAW_REPO:-${repo}}"`), "…with THIS checkout baked in as PAW_REPO", text.split("\n").find((l) => l.startsWith("PAW_REPO=")) ?? "");
ok(!text.includes("@PAW_REPO@"), "…and no placeholder left");
ok(renderLauncher(readFileSync(join(repo, "scripts", "paw-launcher.sh"), "utf8"), repo) === text, "src/launcher.ts renderLauncher writes byte-for-byte what the installer wrote (doctor's staleness test)");
ok(bakedRepo(text) === repo && bakedRepo(readFileSync(join(repo, "scripts", "paw-launcher.sh"), "utf8")) === undefined, "bakedRepo reads the checkout back from an installed launcher, never from the template");
writeFileSync(launcher, "#!/bin/sh\necho old hand-written launcher\n");
const again = spawnSync("sh", [join(repo, "scripts", "install-launcher.sh"), launcher], { encoding: "utf8" });
ok(again.status === 0 && readFileSync(`${launcher}.bak`, "utf8").includes("old hand-written launcher") && readFileSync(launcher, "utf8") === text, "a re-install replaces a different launcher and keeps it as .bak", again.stdout + again.stderr);

// the mini's launcher is a SYMLINK to <checkout>/bin/paw.mjs: the backup must be the link, not a copy of paw.mjs
const linked = join(bin, "paw-linked");
symlinkSync(join(repo, "bin", "paw.mjs"), linked);
const mjsBefore = readFileSync(join(repo, "bin", "paw.mjs"), "utf8");
const viaLink = spawnSync("sh", [join(repo, "scripts", "install-launcher.sh"), linked], { encoding: "utf8" });
ok(viaLink.status === 0 && lstatSync(`${linked}.bak`).isSymbolicLink() && readlinkSync(`${linked}.bak`) === join(repo, "bin", "paw.mjs"), "a symlinked launcher is kept as the LINK at .bak (a copy of paw.mjs there would look for ~/.local/bin/paw.ts)", viaLink.stdout + viaLink.stderr);
ok(lstatSync(linked).isFile() && readFileSync(linked, "utf8") === text.replace(repo, repo) && readFileSync(join(repo, "bin", "paw.mjs"), "utf8") === mjsBefore, "…the link itself is replaced by the launcher, its target untouched");
// a checkout path sh would evaluate on every launch is refused, never baked
const evil = join(tmp, "x$(echo pwned)", "paw");
tree(evil, "evil");
mkdirSync(join(evil, "scripts"));
for (const f of ["paw-launcher.sh", "install-launcher.sh"]) cpSync(join(REPO, "scripts", f), join(evil, "scripts", f));
const evilDest = join(bin, "paw-evil");
const ev = spawnSync("sh", [join(evil, "scripts", "install-launcher.sh"), evilDest], { encoding: "utf8" });
ok(ev.status !== 0 && /can't bake a checkout path/.test(ev.stderr) && !existsSync(evilDest), "a checkout path holding $ ` or \" is refused by the installer (it would run on every launch)", ev.stdout + ev.stderr);
let refusedRender = "";
try {
  renderLauncher("x", "/a/$(b)");
} catch (e) {
  refusedRender = (e as Error).message;
}
ok(/can't bake a checkout path/.test(refusedRender), "…and by renderLauncher (`paw launchd install`'s render)", refusedRender);

// ── a HOME whose bun is a recorder in front of the real one (or of node, when there is no bun) ─────────
const home = join(tmp, "home");
const bunLog = join(tmp, "bun.log");
mkdirSync(join(home, ".bun", "bin"), { recursive: true });
const runtime = existsSync(REAL_BUN) ? REAL_BUN : process.execPath;
writeFileSync(join(home, ".bun", "bin", "bun"), `#!/bin/sh\nfor a in "$@"; do printf '%s\\n' "$a"; done > ${JSON.stringify(bunLog)}\n[ "$1" = --no-install ] || { echo "bun called WITHOUT --no-install" >&2; exit 97; }\n${runtime === REAL_BUN ? "" : "shift\n"}exec ${JSON.stringify(runtime)} "$@"\n`);
chmodSync(join(home, ".bun", "bin", "bun"), 0o755);
const nodeHome = join(tmp, "nodehome"); // no ~/.bun: the launcher must take its node branch
mkdirSync(nodeHome);
const nodePath = `${dirname(process.execPath)}:/usr/bin:/bin`;
ok(!existsSync(join(dirname(process.execPath), "bun")), `node's dir carries no bun (else the node-branch cases can't run): ${dirname(process.execPath)}`);

const pawHome = join(tmp, "pawhome");
const releases = join(pawHome, "releases");
interface Run { status: number | null; stdout: string; stderr: string; out?: { label: string; argv: string[]; execArgv: string[]; launcherNode: string | null; runtime: string }; bunArgs: string[] }
function run(env: Record<string, string> = {}, args: string[] = ["who", "a b", "--x"], opts: { node?: boolean; file?: string; argv?: string[] } = {}): Run {
  rmSync(bunLog, { force: true });
  const [exe, ...pre] = opts.argv ?? ["/bin/sh", opts.file ?? launcher]; // absolute: a PATH="" case must still start sh
  const r = spawnSync(exe!, [...pre, ...args], {
    encoding: "utf8",
    env: { HOME: opts.node ? nodeHome : home, PATH: opts.node ? nodePath : "/usr/bin:/bin", PAW_HOME: pawHome, ...env },
  });
  let out: Run["out"];
  try {
    out = JSON.parse(r.stdout.trim());
  } catch {
    out = undefined;
  }
  return { status: r.status, stdout: r.stdout, stderr: r.stderr, out, bunArgs: existsSync(bunLog) ? readFileSync(bunLog, "utf8").trim().split("\n") : [] };
}
const show = (r: Run) => `status ${r.status}\nstdout: ${r.stdout.trim()}\nstderr: ${r.stderr.trim()}`;
const noteLines = (r: Run) => r.stderr.trim().split("\n").filter(Boolean);

// ── healthy tree → the checkout ──────────────────────────────────────────────────────────────────────
let r = run();
ok(r.status === 0 && r.out?.label === "checkout", "healthy tree → runs the checkout", show(r));
agrees(repo, undefined, "healthy tree");
ok(r.stderr === "", "…silently (no note)", show(r));
ok(r.bunArgs[0] === "--no-install" && r.bunArgs[1] === join(repo, "bin", "paw.ts"), "…as `bun --no-install <checkout>/bin/paw.ts`", r.bunArgs.join(" "));
ok(JSON.stringify(r.out?.argv) === JSON.stringify(["who", "a b", "--x"]), "…with every argument verbatim (spaces kept)", JSON.stringify(r.out?.argv));
if (existsSync(REAL_BUN)) ok(r.out?.execArgv.includes("--no-install") === true, "…and the real bun carries --no-install into execArgv (so paw's own re-execs inherit it)", JSON.stringify(r.out?.execArgv));
r = run({}, ["who"], { node: true });
ok(r.status === 0 && r.out?.label === "checkout" && r.stderr === "", "no bun → node over the checkout's bin/paw.mjs, silently", show(r));
r = run({ PAW_RELEASE: "dev" });
ok(r.status === 0 && r.out?.label === "checkout", "PAW_RELEASE=dev on a healthy tree → the checkout", show(r));

// ── broken tree, no release → loud, nothing runs ─────────────────────────────────────────────────────
renameSync(join(repo, "node_modules"), join(repo, "node_modules.away"));
r = run();
ok(r.status !== 0 && r.stdout === "" && r.bunArgs.length === 0, "missing node_modules + no release → fails, runs nothing", show(r));
agrees(repo, "node_modules is missing", "no node_modules");
ok(/node_modules is missing/.test(r.stderr) && /no release is pinned/.test(r.stderr) && /pnpm install --frozen-lockfile/.test(r.stderr), "…naming the problem and the fix", r.stderr);

// ── broken tree + a current release → the release, one note ─────────────────────────────────────────
const relA = join(releases, "aaaaaaaaaaaa");
const relB = join(releases, "bbbbbbbbbbbb");
tree(relA, "release-a");
tree(relB, "release-b");
symlinkSync("aaaaaaaaaaaa", join(releases, "current")); // relative, as activateRelease writes it
r = run();
ok(r.status === 0 && r.out?.label === "release-a", "missing node_modules → runs the CURRENT release", show(r));
ok(noteLines(r).length === 1 && /running release aaaaaaaaaaaa/.test(r.stderr) && /node_modules is missing/.test(r.stderr) && r.stderr.includes(`cd ${repo} && pnpm install --frozen-lockfile`), "…with exactly one note naming the release, the problem and the fix", r.stderr);
ok(!r.stderr.includes("\x1b["), "…undecorated when stderr isn't a tty");
ok(r.bunArgs[0] === "--no-install" && r.bunArgs[1] === join(relA, "bin", "paw.ts"), "…as `bun --no-install <release>/bin/paw.ts`", r.bunArgs.join(" "));
r = run({}, ["who"], { node: true });
ok(r.status === 0 && r.out?.label === "release-a" && noteLines(r).length === 1, "no bun → node over the release's bin/paw.mjs, one note", show(r));
r = run({ PAW_RELEASE: "bbbbbbbbbbbb" });
ok(r.status === 0 && r.out?.label === "release-b" && /running release bbbbbbbbbbbb/.test(r.stderr), "PAW_RELEASE=<id> → that release, as daemonRoot() would", show(r));
r = run({ PAW_RELEASE: "dev" });
ok(r.status !== 0 && r.stdout === "" && /PAW_RELEASE=dev/.test(r.stderr) && /pnpm install --frozen-lockfile/.test(r.stderr), "PAW_RELEASE=dev on a broken tree → fails loud (dev means the checkout)", show(r));
r = run({ PAW_RELEASE: "cccccccccccc" });
ok(r.status !== 0 && r.stdout === "" && /cccccccccccc isn't on disk/.test(r.stderr), "PAW_RELEASE=<absent id> → fails loud", show(r));

// half-installed: the lock copy is there but pnpm never finished (.modules.yaml absent)
renameSync(join(repo, "node_modules.away"), join(repo, "node_modules"));
rmSync(join(repo, "node_modules", ".modules.yaml"));
r = run();
ok(r.status === 0 && r.out?.label === "release-a" && /node_modules is missing/.test(r.stderr), "an unfinished install (no .modules.yaml) → the release", show(r));
agrees(repo, "node_modules is missing", "no .modules.yaml");
install(repo);

// drift: the lockfile moved (a pull, a branch switch) but nobody installed
writeFileSync(join(repo, "pnpm-lock.yaml"), LOCK.replace("'9.0'", "'9.0'\n# bumped"));
r = run();
ok(r.status === 0 && r.out?.label === "release-a" && noteLines(r).length === 1 && /doesn't match pnpm-lock\.yaml/.test(r.stderr), "lockfile drift → the release, one note naming the drift", show(r));
agrees(repo, "node_modules doesn't match pnpm-lock.yaml", "a drifted lockfile");
writeFileSync(join(repo, "pnpm-lock.yaml"), LOCK);
r = run();
ok(r.status === 0 && r.out?.label === "checkout" && r.stderr === "", "lockfile restored → back on the checkout, silently", show(r));

// ── the release itself is unusable → loud ────────────────────────────────────────────────────────────
rmSync(join(repo, "node_modules"), { recursive: true });
rmSync(join(relA, "node_modules"), { recursive: true });
r = run();
ok(r.status !== 0 && r.stdout === "" && /release aaaaaaaaaaaa's node_modules is missing/.test(r.stderr), "a release with a broken tree → fails loud, never runs it", show(r));
install(relA);
rmSync(join(releases, "current"));
symlinkSync("dddddddddddd", join(releases, "current"));
r = run();
ok(r.status !== 0 && r.stdout === "" && /dddddddddddd isn't on disk/.test(r.stderr), "a dangling `current` pointer → fails loud", show(r));
rmSync(join(releases, "current"));
symlinkSync("aaaaaaaaaaaa", join(releases, "current"));

// ── where PAW_REPO comes from ────────────────────────────────────────────────────────────────────────
r = run({}, ["who"], { file: join(repo, "scripts", "paw-launcher.sh") });
ok(r.status !== 0 && r.stdout === "" && /never installed/.test(r.stderr), "the un-installed template refuses (no guessed checkout)", show(r));
r = run({ PAW_REPO: join(tmp, "nowhere") });
ok(r.status !== 0 && r.stdout === "" && /not a paw checkout/.test(r.stderr), "PAW_REPO at a non-checkout → fails loud", show(r));
r = run({ PAW_REPO: "Github/paw" });
ok(r.status !== 0 && r.stdout === "" && /must be an absolute path/.test(r.stderr), "a relative PAW_REPO → fails loud (as the plugin does)", show(r));
install(repo);
const other = join(tmp, "Github", "paw");
tree(other, "other-checkout");
r = run({ PAW_REPO: other });
ok(r.status === 0 && r.out?.label === "other-checkout", "PAW_REPO overrides the baked checkout", show(r));

// ── a caller with an EMPTY PATH gets the real verdict (cmp/readlink by absolute path) ─────────────────
r = run({ PATH: "" });
ok(r.status === 0 && r.out?.label === "checkout" && r.stderr === "", "PATH=\"\" on a healthy tree → the checkout, silently (no false \"doesn't match\")", show(r));
renameSync(join(repo, "node_modules"), join(repo, "node_modules.away"));
r = run({ PATH: "" });
ok(r.status === 0 && r.out?.label === "release-a" && noteLines(r).length === 1 && /node_modules is missing/.test(r.stderr), "PATH=\"\" on a broken tree → the current release (readlink found), one note", show(r));
renameSync(join(repo, "node_modules.away"), join(repo, "node_modules"));

// ── PAW_LAUNCHER_NODE: a launchd job's (and the plugin's) node — never bun ──────────────────────────────
r = run({ PAW_LAUNCHER_NODE: process.execPath });
ok(r.status === 0 && r.out?.label === "checkout" && r.out.runtime === "node" && r.bunArgs.length === 0 && r.stderr === "", "PAW_LAUNCHER_NODE on a healthy tree → that node over the checkout's bin/paw.mjs, never bun, silently", show(r));
ok(r.out?.launcherNode === null, "…and it is not handed down to paw's children (an agent's own `paw` keeps bun)", JSON.stringify(r.out));
ok(JSON.stringify(r.out?.argv) === JSON.stringify(["who", "a b", "--x"]), "…with every argument verbatim", JSON.stringify(r.out?.argv));
writeFileSync(join(repo, "pnpm-lock.yaml"), LOCK.replace("'9.0'", "'9.0'\n# bumped"));
r = run({ PAW_LAUNCHER_NODE: process.execPath });
ok(r.status === 0 && r.out?.label === "release-a" && r.bunArgs.length === 0 && noteLines(r).length === 1 && /doesn't match pnpm-lock\.yaml/.test(r.stderr), "PAW_LAUNCHER_NODE + lockfile drift → node over the release, one note", show(r));
writeFileSync(join(repo, "pnpm-lock.yaml"), LOCK);
r = run({ PAW_LAUNCHER_NODE: "node" });
ok(r.status !== 0 && r.stdout === "" && /PAW_LAUNCHER_NODE must be an absolute path/.test(r.stderr), "a relative PAW_LAUNCHER_NODE → fails loud", show(r));
r = run({ PAW_LAUNCHER_NODE: join(tmp, "no-node") });
ok(r.status !== 0 && r.stdout === "" && /is not an executable/.test(r.stderr), "a PAW_LAUNCHER_NODE that isn't there → fails loud", show(r));

// ── the launchd jobs: shim → paw's rendered launcher → node (2026-12-01: they ran bin/paw.ts raw) ────────
const { fixedShim, globalJob, webJob, fleetJob, writeJobLauncher } = await import("../src/commands/launchd.ts");
const jobLauncher = writeJobLauncher(repo, pawHome);
ok(jobLauncher === join(pawHome, "bin", "paw-launcher") && bakedRepo(readFileSync(jobLauncher, "utf8")) === repo && readFileSync(jobLauncher, "utf8") === text, "writeJobLauncher renders the checkout's template with it baked in — the same bytes the installer writes");
const jobShim = join(pawHome, "bin", "paw-global");
writeFileSync(jobShim, fixedShim(process.execPath), { mode: 0o755 });
const jobOpts = { cli: [jobShim, jobLauncher], env: {}, log: join(tmp, "job.log"), cwd: tmp };
const jobArgv = (args: string[]) => run({}, [], { argv: args });
for (const [what, job, verb] of [["global keeper", globalJob("test-x", jobOpts), ["global", "--space", "test-x"]], ["web", webJob("test-x", 7799, jobOpts), ["web", "--no-open", "--port", "7799", "--space", "test-x"]], ["fleet boot", fleetJob("test-x", ["a"], jobOpts), ["start", "--boot", "a", "--space", "test-x"]]] as const) {
  r = jobArgv(job.args);
  ok(r.status === 0 && r.out?.label === "checkout" && r.out.runtime === "node" && r.bunArgs.length === 0 && r.stderr === "" && JSON.stringify(r.out.argv) === JSON.stringify(verb), `the ${what} job's argv → node over the checkout, silently, args verbatim (bun on the box is never used)`, show(r));
}
rmSync(join(repo, "node_modules"), { recursive: true });
r = jobArgv(globalJob("test-x", jobOpts).args);
ok(r.status === 0 && r.out?.label === "release-a" && r.out.runtime === "node" && noteLines(r).length === 1 && /running release aaaaaaaaaaaa/.test(r.stderr), "missing node_modules → the keeper tick runs the current release, one note in its log (it used to die every 60s)", show(r));
install(repo);
writeFileSync(join(repo, "pnpm-lock.yaml"), LOCK.replace("'9.0'", "'9.0'\n# bumped"));
r = jobArgv(webJob("test-x", undefined, jobOpts).args);
ok(r.status === 0 && r.out?.label === "release-a" && /doesn't match pnpm-lock\.yaml/.test(r.stderr), "lockfile drift → the web job runs the release with a note (it ran the drifted checkout silently)", show(r));
rmSync(join(releases, "current"));
r = jobArgv(fleetJob("test-x", ["a"], jobOpts).args);
ok(r.status !== 0 && r.stdout === "" && /no release is pinned/.test(r.stderr), "drift and no release → the fleet job fails loud into its log, runs nothing", show(r));
symlinkSync("aaaaaaaaaaaa", join(releases, "current"));
writeFileSync(join(repo, "pnpm-lock.yaml"), LOCK);

// the REAL chain `paw launchd install` bakes: its own shim (nvm's when there is one) → the launcher rendered from
// THIS checkout → node → the real bin/paw.mjs, asked only for `global --help` (answered before any gate: no mesh)
const real = globalJob(`test-launcher-${process.pid}`, { env: {}, log: join(tmp, "real.log"), cwd: tmp });
ok(real.args[0] === join(pawHome, "bin", "paw-global") && real.args[1] === join(pawHome, "bin", "paw-launcher") && bakedRepo(readFileSync(real.args[1], "utf8")) === REPO_ROOT, "pawCli bakes [<PAW_HOME>/bin/paw-global, <PAW_HOME>/bin/paw-launcher → this checkout] into every job", real.args.join(" "));
const help = spawnSync(real.args[0]!, [...real.args.slice(1), "--help"], { encoding: "utf8", env: { HOME: homedir(), PATH: "/usr/bin:/bin", PAW_HOME: pawHome, PAW_SPACE: `test-launcher-${process.pid}` }, timeout: 60_000 });
ok(help.status === 0 && /global/.test(help.stdout) && help.stderr === "", "…and the real chain runs: `paw global --help` through shim → launcher → node, silently on a healthy checkout", `status ${help.status}\n${help.stdout.slice(0, 300)}${help.stderr.slice(0, 600)}`);

// ── the cotal plugin runs the same launcher (PAW_REPO=<root>) ───────────────────────────────────────────
const { pawExec } = await import("../plugin/src/index.ts");
const prevHome = process.env.HOME;
const viaPlugin = (h: string): Run => {
  process.env.HOME = h;
  const p = pawExec(repo);
  process.env.HOME = prevHome;
  return run({ ...p.env }, ["who"], { argv: [p.exec, ...p.args], node: h === nodeHome });
};
r = viaPlugin(home);
ok(r.status === 0 && r.out?.label === "checkout" && r.bunArgs[0] === "--no-install" && r.stderr === "", "plugin, bun on the box → the launcher's bun --no-install over the checkout", show(r));
r = viaPlugin(nodeHome);
ok(r.status === 0 && r.out?.label === "checkout" && r.out.runtime === "node" && r.bunArgs.length === 0, "plugin, no bun → the node it resolved itself (PAW_LAUNCHER_NODE) over the checkout", show(r));
rmSync(join(repo, "node_modules"), { recursive: true });
r = viaPlugin(home);
ok(r.status === 0 && r.out?.label === "release-a" && noteLines(r).length === 1 && r.bunArgs[0] === "--no-install", "plugin, missing node_modules → the release with one note (bun never auto-installs)", show(r));
install(repo);

// ── the installed bun honours --no-install (run it; a bun upgrade must not silently drop it) ─────────
if (existsSync(REAL_BUN)) {
  const bare = join(tmp, "bare");
  mkdirSync(bare);
  writeFileSync(join(bare, "x.ts"), 'import { encode } from "@nats-io/nkeys/lib/codec.js";\nconsole.log("auto-installed", typeof encode);\n');
  const b = spawnSync(REAL_BUN, ["--no-install", join(bare, "x.ts")], { encoding: "utf8", cwd: bare, env: { ...process.env, BUN_INSTALL_CACHE_DIR: join(tmp, "bun-cache") } });
  const ver = spawnSync(REAL_BUN, ["--version"], { encoding: "utf8" }).stdout.trim();
  ok(b.status !== 0 && /Cannot find module '@nats-io\/nkeys/.test(b.stderr) && !b.stdout.includes("auto-installed"), `bun ${ver} --no-install with no node_modules fails "Cannot find module", never fetches`, `status ${b.status}\n${b.stdout}${b.stderr}`);
  // The cache is the real witness: an AUTO-INSTALL of today's nkeys (2.1.0) also ends in "Cannot find
  // module …/lib/codec.js" — that was the incident — but only after filling the cache.
  ok(!existsSync(join(bare, "node_modules")) && !existsSync(join(tmp, "bun-cache")), "…and writes no node_modules or cache (no fetch was attempted)");
} else console.log(`  SKIP  no bun at ${REAL_BUN} — the real --no-install assertion did not run`);

// ── the premise: pnpm writes the lockfile it installed byte-identical to pnpm-lock.yaml ──────────────
if (existsSync(join(REPO, "node_modules", ".pnpm", "lock.yaml"))) {
  ok(treeProblem(REPO) === undefined, `this checkout's pnpm install left .pnpm/lock.yaml identical to pnpm-lock.yaml (else every command would fall back)`, String(treeProblem(REPO)));
} else console.log(`  SKIP  ${REPO} has no node_modules of its own (a worktree?) — the pnpm byte-identity premise was not checked here`);

// ── the healthy path's cost (it runs before every command) ───────────────────────────────────────────
writeFileSync(join(home, ".bun", "bin", "bun"), "#!/bin/sh\nexit 0\n");
// Interleaved and compared by median: a mean over back-to-back batches drifts with machine load.
const N = 101;
const once = (args: string[]) => {
  const t0 = process.hrtime.bigint();
  spawnSync("sh", args, { env: { HOME: home, PATH: "/usr/bin:/bin", PAW_HOME: pawHome } });
  return Number(process.hrtime.bigint() - t0) / 1e6;
};
const bareT: number[] = [];
const fullT: number[] = [];
for (let i = 0; i < N; i++) {
  bareT.push(once(["-c", `exec ${join(home, ".bun", "bin", "bun")}`]));
  fullT.push(once([launcher, "who"]));
}
const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const base = median(bareT);
const full = median(fullT);
console.log(`        healthy launcher ${full.toFixed(1)}ms vs a bare sh→exec ${base.toFixed(1)}ms, median of ${N} (overhead ${(full - base).toFixed(1)}ms)`);
ok(full - base < 25, "the health check costs a few ms, not a runtime start");

// ── the CLI's own guard: code running from a release knows it ────────────────────────────────────────
ok(releaseOfCode(REPO_ROOT) === undefined, "releaseOfCode: the checkout is not a release");
ok(releaseOfCode(join(releasesDir(), "aaaaaaaaaaaa")) === "aaaaaaaaaaaa", "releaseOfCode: a release dir names its id");
const varHome = join(tmpdir(), `paw-launcher-var-${process.pid}`); // tmpdir() is /var/… on macOS, realpath /private/var/…
mkdirSync(join(varHome, "releases", "eeeeeeeeeeee"), { recursive: true });
process.env.PAW_HOME = varHome;
ok(releaseOfCode(realpathSync(join(varHome, "releases", "eeeeeeeeeeee"))) === "eeeeeeeeeeee", "releaseOfCode: a realpath'd release under a symlinked $PAW_HOME still counts");
let refused = "";
try {
  assertRunsFromCheckout("`paw release`");
} catch (e) {
  refused = (e as Error).message;
}
ok(refused === "", "assertRunsFromCheckout: silent from the checkout", refused);
try {
  assertRunsFromCheckout("`paw release`", join(varHome, "releases", "eeeeeeeeeeee"));
} catch (e) {
  refused = (e as Error).message;
}
ok(/`paw release` needs the checkout, but this paw runs from release eeeeeeeeeeee/.test(refused) && /pnpm install --frozen-lockfile/.test(refused), "assertRunsFromCheckout: refuses from a release, naming it and the fix", refused);
process.env.PAW_HOME = pawHome;
rmSync(varHome, { recursive: true, force: true });

rmSync(tmp, { recursive: true, force: true });
if (failures) {
  console.error(`\n${failures} launcher check(s) FAILED`);
  process.exit(1);
}
console.log("\nall launcher checks passed");
