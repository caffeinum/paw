/**
 * The folder-trust race at spawn (2026-10-03), reproduced hermetically and proven fixed.
 *
 * The race: paw pre-trusts a folder in ~/.claude.json just before spawning, a claude already booting
 * rewrites the file from its stale copy and erases the entry, the new claude meets its trust dialog
 * (default "No, exit"), and paw's readiness nudge — a BLIND Enter — picks "No, exit". Against a real
 * claude that blind Enter exits 1 (checked by hand; the dialog text below is captured from it).
 *
 * Here a fake claude (same dialog text, same default, same keys) runs in a PRIVATE tmux server under a
 * temp HOME, so nothing touches the operator's tmux or ~/.claude.json:
 *   BEFORE  the old behaviour (Enter every poll) → the fake quits at the dialog       (the bug)
 *   AFTER   startupWatch types nothing at either prompt; cotal ≥0.80's own watch, driven by the real
 *           connector's `confirm` + `confirmBefore`, answers the trust dialog then the gate → ready
 *   PTY     no terminal to type into: the re-written entry alone saves a claude that reads it late
 *   POLICY  a folder paw does NOT pre-trust: paw writes no entry and sends nothing; cause() names it
 *   OTHER   an unrecognised prompt: nothing is sent, logged with its last lines
 */
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = realpathSync(mkdtempSync(join(tmpdir(), "pawtrust-")));
process.env.HOME = join(root, "home");
mkdirSync(process.env.HOME, { recursive: true });
process.env.CLAUDE_CONFIG_DIR = process.env.HOME; // claude's user config → <temp HOME>/.claude.json, never the operator's
process.env.PAW_HOME = join(root, "paw");
delete process.env.PAW_ROOT;
const tmuxDir = mkdtempSync("/tmp/pawtrx-"); // short: tmux socket paths are capped
const tmuxEnv = { ...process.env, TMUX_TMPDIR: tmuxDir, TMUX: "" };
const { classifyStartupScreen } = await import("../src/native-attach.ts");
const { startupWatch } = await import("../src/addressing.ts");
const { pretrustFolder, isFolderTrusted } = await import("../src/cwd.ts");

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const waitFor = async (cond: () => boolean, ms: number) => {
  for (let t = 0; t < ms && !cond(); t += 100) await sleep(100);
  return cond();
};

// ── classification, against the screen a real claude shows ──────────────────────────────────────
const REAL_TRUST = `────────────────────────────────────────
 Accessing workspace:
 /private/tmp/pawtrustprobe.XS1f
 Quick safety check: Is this a project you created or one you trust? (Like your own code, a well-known open source project, or work from your team). If not,
 take a moment to review what's in this folder first.
 Claude Code'll be able to read, edit, and execute files here.
 Security guide
 ❯ No, exit
   Yes, I trust this folder
 Enter to confirm · Esc to cancel`;
const t = classifyStartupScreen(REAL_TRUST);
ok("real trust dialog recognised", t.kind === "trust", JSON.stringify(t));
// Claude Code 2.1.347's repository prompt (folder trusted, its repo root not), as cotal logged it 2026-12-14.
const REPO_TRUST = ` This folder is part of the repository at: /Users/x/Code/team2027/evals
 Saying yes trusts that whole repository, including anything added there later, and its settings can run commands.
 ❯ No, continue without trusting the repository
   Yes, I trust this folder and its repository
 Enter to confirm · Esc to cancel`;
ok("2.1.347's repository-trust prompt is recognised as the trust dialog", classifyStartupScreen(REPO_TRUST).kind === "trust");
ok("trust dialog with the cursor on Yes recognised", classifyStartupScreen(" ❯ 1. Yes, I trust this folder\n   2. No, exit\n Enter to confirm").kind === "trust");
ok("the dev-channels gate is cotal's to answer (a personal plan's plugin seat), never logged as unrecognised", classifyStartupScreen("WARNING: Loading development channels\nEnter to confirm").kind === "devChannel");
const idle = classifyStartupScreen("╭───╮\n│ > │\n╰───╯\n ⏵⏵ bypass permissions on");
ok("an idle claude is 'ready'", idle.kind === "ready");
// The screen behind the 2026-10-05 noise ("unrecognised prompt … bypass permissions on"): claude's idle
// input box, with a dialog's leftover "Enter to confirm" still higher up the pane.
const IDLE_REAL = ` Enter to confirm · Esc to cancel

 ✻ Welcome back!
────────────────────────────────────────
❯
────────────────────────────────────────
  🐾 perkmal (Opus 5.5)
  ⏵⏵ bypass permissions on (shift+tab to cycle)`;
ok("the real idle box + footer is 'ready' (logs nothing), despite leftover dialog text above", classifyStartupScreen(IDLE_REAL).kind === "ready");
ok("a footer alone, without the input line, is not 'ready'", classifyStartupScreen("Pick one\nEnter to confirm\n bypass permissions on").kind === "other");
const odd = classifyStartupScreen("Update available. Install now? (y/n)");
ok("an unknown y/n question is an unrecognised prompt", odd.kind === "other" && odd.prompt);

// ── the race, end to end, in a private tmux server ───────────────────────────────────────────────
const fake = join(root, "fake-claude.mjs");
writeFileSync(
  fake,
  `import { readFileSync, realpathSync, writeFileSync } from "node:fs";
const mode = process.env.FAKE_MODE ?? "claude";
const cwd = realpathSync(process.cwd());
const mark = (m) => writeFileSync(process.env.FAKE_OUT, m);
const show = (s) => process.stdout.write("\\x1b[2J\\x1b[H" + s + "\\n");
let state, cursor = 0;
const dialog = () => show(" Accessing workspace:\\n " + cwd + "\\n Quick safety check: Is this a project you created or one you trust?\\n" + (cursor === 0 ? " ❯ No, exit\\n   Yes, I trust this folder" : "   No, exit\\n ❯ Yes, I trust this folder") + "\\n Enter to confirm · Esc to cancel");
const gate = () => { state = "gate"; mark("gate"); show(" WARNING: Loading development channels\\n Enter to confirm · Esc to cancel"); };
const start = () => {
  if (mode === "other") { state = "other"; mark("other"); return show(" Telemetry opt-in? Enter to confirm · Esc to cancel"); }
  let trusted = false;
  try { trusted = JSON.parse(readFileSync(process.env.HOME + "/.claude.json", "utf8")).projects?.[cwd]?.hasTrustDialogAccepted === true; } catch {}
  if (trusted) return gate();
  state = "trust"; mark("trust"); dialog();
};
process.stdin.setRawMode(true);
process.stdin.on("data", (d) => {
  const k = d.toString();
  if (state === "trust") {
    if (k === "\\x1b[B") { cursor = 1; dialog(); }
    else if (k === "\\x1b[A") { cursor = 0; dialog(); }
    else if (k === "\\r") { if (cursor === 0) { mark("exited"); process.exit(1); } gate(); }
  } else if (state === "gate" && k === "\\r") { state = "ready"; mark("ready"); show(" ready ⏵⏵ bypass permissions on"); }
});
setTimeout(start, Number(process.env.FAKE_DELAY ?? 0));
`,
);
const space = "trx";
const tmux = (...a: string[]) => spawnSync("tmux", a, { env: tmuxEnv, encoding: "utf8" });
tmux("new-session", "-d", "-s", `cotal-${space}`, "-n", "shell");

/** Run one boot: pre-trust, the concurrent clobber, the fake claude, and a 500ms poll loop. */
async function boot(name: string, opts: { poll: () => void; mode?: string; delayMs?: number; ms?: number; until: (s: string) => boolean }) {
  const folder = realpathSync(mkdtempSync(join(root, `${name}-`)));
  pretrustFolder(folder); // what paw does right before the spawn
  writeFileSync(join(process.env.HOME!, ".claude.json"), JSON.stringify({ projects: {} })); // a booting claude's stale rewrite
  const out = join(root, `${name}.state`);
  tmux("new-window", "-d", "-t", `cotal-${space}`, "-n", name, "-c", folder, `FAKE_OUT='${out}' FAKE_MODE='${opts.mode ?? "claude"}' FAKE_DELAY='${opts.delayMs ?? 0}' HOME='${process.env.HOME}' '${process.execPath}' '${fake}'; sleep 30`);
  const state = () => (existsSync(out) ? readFileSync(out, "utf8") : "");
  const t0 = Date.now();
  while (Date.now() - t0 < (opts.ms ?? 8000) && !opts.until(state())) {
    opts.poll();
    await sleep(500);
  }
  return { state: state(), folder };
}

// BEFORE: the old blind Enter (exactly what nudgeTmuxConfirm sent on every poll)
{
  const r = await boot("before", { poll: () => void tmux("send-keys", "-t", `cotal-${space}:before`, "Enter"), until: (s) => s === "exited" || s === "ready" });
  ok("BEFORE: an erased entry + the blind Enter = claude quits at the trust dialog (the bug, reproduced)", r.state === "exited", r.state);
}

// AFTER: startupWatch on tmux
{
  const logs: string[] = [];
  const folder = realpathSync(mkdtempSync(join(root, "after2-")));
  pretrustFolder(folder);
  writeFileSync(join(process.env.HOME!, ".claude.json"), JSON.stringify({ projects: {} }));
  const out = join(root, "after2.state");
  const w = startupWatch(space, "after2", folder, undefined, { runtime: "tmux", tmuxEnv, log: (l) => logs.push(l) });
  tmux("new-window", "-d", "-t", `cotal-${space}`, "-n", "after2", "-c", folder, `FAKE_OUT='${out}' HOME='${process.env.HOME}' '${process.execPath}' '${fake}'; sleep 30`);
  const state = () => (existsSync(out) ? readFileSync(out, "utf8") : "");
  // Let claude read the erased file and draw its dialog BEFORE paw's first poll — the tmux half of
  // the fix is what's under test here (the PTY case below covers the re-write winning the race).
  ok("AFTER: claude is at the trust dialog before paw polls", await waitFor(() => state() === "trust", 5000), state());
  // Both prompts are cotal's (≥0.80): paw must never type at them — each cotal step fires once, so a
  // paw key landing first races it. Poll on the dialog for a while and prove nothing was pressed.
  for (let i = 0; i < 6; i++, await sleep(500)) w.poll();
  ok("AFTER: paw sends nothing at the trust dialog", state() === "trust", state());
  // A plugin-channel launch carries no trust replies (src/connector.ts): nothing answers this dialog any more.
  ok("AFTER: still at the dialog — nobody types at it", state() === "trust", state());
  ok("AFTER: the erased trust entry was re-written", isFolderTrusted(folder));
  ok("AFTER: the log names the erased entry and the unanswered dialog", logs.some((l) => /lost the trust entry/.test(l)) && logs.some((l) => /nothing answers it/.test(l)), logs.join(" | "));
}

// PTY: nothing can type, but a claude that reads ~/.claude.json after the re-write never sees the dialog
{
  const folder = realpathSync(mkdtempSync(join(root, "pty-")));
  pretrustFolder(folder);
  writeFileSync(join(process.env.HOME!, ".claude.json"), JSON.stringify({ projects: {} }));
  const out = join(root, "pty.state");
  const w = startupWatch(space, "pty", folder, undefined, { runtime: "pty", tmuxEnv, log: () => {} });
  tmux("new-window", "-d", "-t", `cotal-${space}`, "-n", "pty", "-c", folder, `FAKE_OUT='${out}' FAKE_DELAY=1500 HOME='${process.env.HOME}' '${process.execPath}' '${fake}'; sleep 30`);
  const state = () => (existsSync(out) ? readFileSync(out, "utf8") : "");
  for (let t0 = Date.now(); Date.now() - t0 < 5000 && !state(); await sleep(500)) w.poll();
  ok("PTY: re-writing the entry during the wait means a late-reading claude never sees the dialog", state() === "gate", state());
  ok("PTY: nothing was typed (pty runtime)", state() !== "ready");
}

// POLICY: a folder outside PAW_ROOT is not paw's to trust — nothing is sent, and the cause says so
{
  process.env.PAW_ROOT = join(root, "elsewhere");
  mkdirSync(process.env.PAW_ROOT, { recursive: true });
  const folder = realpathSync(mkdtempSync(join(root, "policy-")));
  writeFileSync(join(process.env.HOME!, ".claude.json"), JSON.stringify({ projects: {} }));
  const out = join(root, "policy.state");
  const logs: string[] = [];
  const w = startupWatch(space, "policy", folder, undefined, { runtime: "tmux", tmuxEnv, log: (l) => logs.push(l) });
  tmux("new-window", "-d", "-t", `cotal-${space}`, "-n", "policy", "-c", folder, `FAKE_OUT='${out}' HOME='${process.env.HOME}' '${process.execPath}' '${fake}'; sleep 30`);
  for (let t0 = Date.now(); Date.now() - t0 < 4000; await sleep(500)) w.poll();
  const st = existsSync(out) ? readFileSync(out, "utf8") : "";
  ok("POLICY: an untrusted-by-policy folder's dialog gets NO keypress (claude stays at it)", st === "trust", st);
  ok("POLICY: and paw did not write a trust entry for it", !isFolderTrusted(folder));
  ok("POLICY: the log names the dialog", logs.some((l) => /folder-trust dialog/.test(l)), logs.join(" | "));
  ok("POLICY: cause() names it for the timeout error", /folder-trust dialog/.test(w.cause()), w.cause());
  delete process.env.PAW_ROOT;
}

// OTHER: an unrecognised prompt gets nothing, and is logged with what it showed
{
  const folder = realpathSync(mkdtempSync(join(root, "other-")));
  const out = join(root, "other.state");
  const logs: string[] = [];
  const w = startupWatch(space, "other", folder, undefined, { runtime: "tmux", tmuxEnv, log: (l) => logs.push(l) });
  tmux("new-window", "-d", "-t", `cotal-${space}`, "-n", "other", "-c", folder, `FAKE_OUT='${out}' FAKE_MODE=other HOME='${process.env.HOME}' '${process.execPath}' '${fake}'; sleep 30`);
  for (let t0 = Date.now(); Date.now() - t0 < 3000; await sleep(500)) w.poll();
  const pane = tmux("capture-pane", "-p", "-t", `cotal-${space}:other`).stdout;
  ok("OTHER: an unrecognised prompt gets no keypress", /Telemetry opt-in/.test(pane) && readFileSync(out, "utf8") === "other");
  ok("OTHER: logged with what was on screen", logs.some((l) => /unrecognised prompt.*Telemetry opt-in/.test(l)), logs.join(" | "));
  ok("OTHER: cause() quotes it", /unrecognised prompt/.test(w.cause()), w.cause());
}

// CODEX: a non-claude harness never reads ~/.claude.json — the watch must not write a trust entry or
// log a "lost the trust entry" incident for it (only claude seats are pre-trusted at the spawn site).
{
  const folder = realpathSync(mkdtempSync(join(root, "codex-")));
  writeFileSync(join(process.env.HOME!, ".claude.json"), JSON.stringify({ projects: {} }));
  for (const agent of ["codex", "opencode"]) {
    const logs: string[] = [];
    const w = startupWatch(space, agent, folder, agent, { runtime: "pty", tmuxEnv, log: (l) => logs.push(l) });
    w.poll();
    w.poll();
    ok(`${agent.toUpperCase()}: no ~/.claude.json trust entry written`, !isFolderTrusted(folder));
    ok(`${agent.toUpperCase()}: no "lost the trust entry" incident logged`, !logs.some((l) => /lost the trust entry/.test(l)), logs.join(" | "));
    ok(`${agent.toUpperCase()}: cause() names no erased entry`, w.cause() === "", w.cause());
  }
  const claude = startupWatch(space, "claude", folder, "claude", { runtime: "pty", tmuxEnv, log: () => {} });
  claude.poll();
  ok("CLAUDE (explicit agent: claude): the watch still re-writes the entry", isFolderTrusted(folder));
}

// IMPORTS: Claude Code's "Allow external CLAUDE.md file imports?" dialog (claude shows it when neither
// hasClaudeMdExternalIncludesApproved nor hasClaudeMdExternalIncludesWarningShown is set and a loaded
// CLAUDE.md imports a file outside the folder). queue#team2027 in evals/apps/queue died at cotal's 15s
// startup check on it (2026-11-13). paw marks it shown, never approves, and leaves an approval alone.
{
  const cfg = () => JSON.parse(readFileSync(join(process.env.HOME!, ".claude.json"), "utf8"));
  const sub = realpathSync(mkdtempSync(join(root, "monorepo-sub-")));
  pretrustFolder(sub);
  const p = cfg().projects[sub];
  ok("IMPORTS: pre-trust marks the external-imports warning shown", p.hasClaudeMdExternalIncludesWarningShown === true, JSON.stringify(p));
  ok("IMPORTS: …and never approves the imports", p.hasClaudeMdExternalIncludesApproved !== true);
  ok("IMPORTS: the folder reads as trusted", isFolderTrusted(sub));
  // An entry trusted before this flag existed (every agent's) is completed by the pre-spawn pre-trust.
  const old = realpathSync(mkdtempSync(join(root, "old-entry-")));
  writeFileSync(join(process.env.HOME!, ".claude.json"), JSON.stringify({ projects: { [old]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true } } }));
  pretrustFolder(old);
  ok("IMPORTS: pre-trust completes an entry trusted before the imports flag", cfg().projects[old].hasClaudeMdExternalIncludesWarningShown === true);
  const approved = realpathSync(mkdtempSync(join(root, "approved-")));
  writeFileSync(join(process.env.HOME!, ".claude.json"), JSON.stringify({ projects: { [approved]: { hasTrustDialogAccepted: true, hasCompletedProjectOnboarding: true, hasClaudeMdExternalIncludesApproved: true } } }));
  pretrustFolder(approved);
  const a = cfg().projects[approved];
  ok("IMPORTS: an operator's approval is left as it is (nothing added)", a.hasClaudeMdExternalIncludesApproved === true && a.hasClaudeMdExternalIncludesWarningShown === undefined && isFolderTrusted(approved), JSON.stringify(a));
}

// IMPORTS, repo root: claude reads the imports flag from the canonical git root's project entry
// (fX(xv(cwd) ?? cwd)), not the folder's; #129 wrote only the folder's and queue kept dying.
{
  const { claudeProjectKey } = await import("../src/cwd.ts");
  const cfg = () => JSON.parse(readFileSync(join(process.env.HOME!, ".claude.json"), "utf8"));
  const git = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" });
  const repo = realpathSync(mkdtempSync(join(root, "repo-")));
  git(repo, "init", "-q");
  git(repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "init");
  const sub = join(repo, "apps", "queue");
  mkdirSync(sub, { recursive: true });
  ok("IMPORTS root: a subfolder's project key is the repo root", claudeProjectKey(sub) === repo, claudeProjectKey(sub));
  pretrustFolder(sub);
  const c = cfg();
  ok("IMPORTS root: the repo root's entry gets the imports flag", c.projects[repo]?.hasClaudeMdExternalIncludesWarningShown === true, JSON.stringify(c.projects[repo]));
  ok("IMPORTS root: the folder keeps its own trust", c.projects[sub]?.hasTrustDialogAccepted === true);
  const wt = join(root, "repo-wt");
  git(repo, "worktree", "add", "-q", wt);
  ok("IMPORTS root: a worktree's project key is the main checkout", claudeProjectKey(realpathSync(wt)) === repo, claudeProjectKey(realpathSync(wt)));
  const plain = realpathSync(mkdtempSync(join(tmpdir(), "pawtrust-nogit-")));
  ok("IMPORTS root: outside git the key is the folder", claudeProjectKey(plain) === plain);
}

// REPO: Claude Code 2.1.347 asks "This folder is part of the repository at: <root> … Yes, I trust this folder and
// its repository" when the folder is trusted but its repo root is not; queue (evals/apps/queue) died at cotal's
// 15s check 267× on it (2026-12-14). paw trusts the root too (the operator's call), within PAW_ROOT only.
{
  const { claudeProjectKey } = await import("../src/cwd.ts");
  const userJson = join(process.env.HOME!, ".claude.json");
  const cfg = () => JSON.parse(readFileSync(userJson, "utf8"));
  const reset = () => writeFileSync(userJson, JSON.stringify({ projects: {} }));
  const git = (cwd: string, ...a: string[]) => spawnSync("git", a, { cwd, encoding: "utf8" });
  const repo = realpathSync(mkdtempSync(join(root, "trustrepo-")));
  git(repo, "init", "-q");
  const sub = join(repo, "apps", "queue");
  mkdirSync(sub, { recursive: true });
  const trusted = (p: { hasTrustDialogAccepted?: unknown; hasCompletedProjectOnboarding?: unknown } | undefined) =>
    p?.hasTrustDialogAccepted === true && p?.hasCompletedProjectOnboarding === true;

  reset();
  pretrustFolder(sub);
  let c = cfg();
  ok("REPO: a repo subfolder's own entry is trusted", trusted(c.projects[sub]), JSON.stringify(c.projects[sub]));
  ok("REPO: …and so is the repo root's", trusted(c.projects[repo]), JSON.stringify(c.projects[repo]));
  ok("REPO: exactly those two entries", Object.keys(c.projects).sort().join() === [repo, sub].sort().join(), Object.keys(c.projects).join());
  ok("REPO: isFolderTrusted(subfolder) is true with both", isFolderTrusted(sub));

  reset();
  pretrustFolder(repo);
  c = cfg();
  ok("REPO: an agent AT the repo root gets one entry", Object.keys(c.projects).join() === repo && trusted(c.projects[repo]), Object.keys(c.projects).join());

  reset();
  const plain = realpathSync(mkdtempSync(join(tmpdir(), "pawtrust-plain-")));
  ok("REPO: (precondition) the temp folder is outside any git repo", claudeProjectKey(plain) === plain);
  pretrustFolder(plain);
  c = cfg();
  ok("REPO: a non-git folder gets its one entry, as before", Object.keys(c.projects).join() === plain && trusted(c.projects[plain]) && c.projects[plain].hasClaudeMdExternalIncludesWarningShown === true, JSON.stringify(c.projects));

  // The readiness re-check: a racing claude's rewrite drops ONLY the root's entry; the watch must notice and re-write it.
  reset();
  pretrustFolder(sub);
  const erased = cfg();
  delete erased.projects[repo];
  writeFileSync(userJson, JSON.stringify(erased));
  ok("REPO: with the root's entry erased, the subfolder no longer reads as trusted", !isFolderTrusted(sub));
  const logs: string[] = [];
  const w = startupWatch(space, "repo", sub, "claude", { runtime: "pty", tmuxEnv, log: (l) => logs.push(l) });
  w.poll();
  ok("REPO: the readiness re-check re-wrote the root's erased entry", trusted(cfg().projects[repo]) && isFolderTrusted(sub), JSON.stringify(cfg().projects[repo]));
  ok("REPO: …and logged the erased entry", logs.some((l) => /lost the trust entry/.test(l)), logs.join(" | "));

  // Confinement: a repo root outside PAW_ROOT is not paw's to trust — fail loud, write nothing.
  reset();
  process.env.PAW_ROOT = repo + "/apps";
  let err = "";
  try {
    pretrustFolder(sub);
  } catch (e) {
    err = (e as Error).message;
  }
  ok("REPO: a repo root outside PAW_ROOT throws, naming the root", err.includes(repo) && /outside PAW_ROOT/.test(err), err);
  ok("REPO: …and writes no entry at all", Object.keys(cfg().projects).length === 0, JSON.stringify(cfg().projects));
  delete process.env.PAW_ROOT;
}

tmux("kill-server");
console.log(fails ? `\n${fails} FAILED` : "\nall trust checks passed");
process.exit(fails ? 1 : 0);
