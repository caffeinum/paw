/**
 * check:web-code — `paw web` follows the checkout it runs from (src/web-code-watch.ts).
 *
 * Hermetic: temp git repos (no operator git config), a temp PAW_HOME, no broker, no launchd, no paw daemon. Proves HEAD
 * is read right without git (loose, packed, detached, linked worktree, branch switch); a commit counts only when it
 * touches what paw web runs, once HEAD settled and no rebase is unfinished; uncommitted edits never count; under the web
 * job's label that is ONE line + exit 75 (a real child too), in a terminal one line and it keeps serving; a tree off its
 * lockfile, uncommitted edits or a running `!cmd` hold the exit until they end; git failures are said once; a release is left alone; web.ts starts it, and
 * the manager's fingerprint doesn't cover it.
 */
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, chmodSync, copyFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const tmp = realpathSync(mkdtempSync(join(tmpdir(), "paw-web-code-")));
process.env.PAW_HOME = join(tmp, "home");
process.env.PAW_SPACE = `test-webcode-${process.pid}`;
process.env.PAW_RELEASE = "dev";
for (const k of Object.keys(process.env)) if (k.startsWith("GIT_")) delete process.env[k];
Object.assign(process.env, { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" });

const { gitDirs, HeadReader } = await import("../src/code-start.ts");
const { codeDiffers, followCode } = await import("../src/web-code-watch.ts");
const { computeManagerFingerprint } = await import("../src/manager-fingerprint.ts");

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..");
let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(cond: () => boolean, ms = 8000): Promise<boolean> {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(20)) if (cond()) return true;
  return cond();
}
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
const put = (root: string, rel: string, text: string): void => {
  mkdirSync(dirname(join(root, rel)), { recursive: true });
  writeFileSync(join(root, rel), text);
};
let n = 0;
const commit = (root: string, rel: string, text = `// ${++n}\n`): string => {
  put(root, rel, text);
  git(root, "add", rel);
  git(root, "commit", "-qm", rel);
  return git(root, "rev-parse", "HEAD");
};
const install = (root: string): void => {
  mkdirSync(join(root, "node_modules", ".pnpm"), { recursive: true });
  writeFileSync(join(root, "node_modules", ".modules.yaml"), "x\n");
  copyFileSync(join(root, "pnpm-lock.yaml"), join(root, "node_modules", ".pnpm", "lock.yaml"));
};
const repo = (name: string): string => {
  const root = join(tmp, name);
  mkdirSync(root);
  git(root, "init", "-q", "-b", "main");
  put(root, ".gitignore", "node_modules\n");
  put(root, "pnpm-lock.yaml", "lock 1\n");
  put(root, "src/web.ts", "// 0\n");
  put(root, "docs/x.md", "0\n");
  git(root, "add", ".gitignore", "pnpm-lock.yaml", "src/web.ts", "docs/x.md");
  git(root, "commit", "-qm", "init");
  install(root);
  return root;
};
const SETTLE = 150;
/** Long enough for a tick, a settle and a git diff-tree on a loaded machine. */
const QUIET = 900;
function follow(root: string, supervised: boolean, extra: Parameters<typeof followCode>[0] = {}) {
  const lines: string[] = [];
  const exits: number[] = [];
  const stop = followCode({ root, supervised, intervalMs: 20, settleMs: SETTLE, log: (l) => lines.push(l), exit: (c) => exits.push(c), ...extra });
  return { lines, exits, stop };
}

try {
  console.log("HEAD without git");
  {
    const root = repo("heads");
    const reader = new HeadReader(gitDirs(root)!);
    const same = (msg: string) => assert(reader.read() === git(root, "rev-parse", "HEAD"), msg);
    same("loose ref");
    commit(root, "src/a.ts");
    same("a new commit");
    git(root, "pack-refs", "--all");
    same("packed refs");
    commit(root, "src/a.ts");
    same("a loose ref over a packed one");
    git(root, "checkout", "-qb", "feat/deep/x", "HEAD~1");
    same("a branch switch (slashes in its name)");
    git(root, "checkout", "-q", "--detach", "main");
    same("detached");
    const wt = join(tmp, "heads-wt");
    git(root, "worktree", "add", "-q", "-b", "wt", wt, "main~1");
    const wr = new HeadReader(gitDirs(wt)!);
    assert(wr.read() === git(wt, "rev-parse", "HEAD") && wr.read() !== reader.read(), "a linked worktree reads its own HEAD");
    commit(wt, "src/b.ts");
    assert(wr.read() === git(wt, "rev-parse", "HEAD"), "a commit in the worktree");
    git(wt, "pack-refs", "--all");
    assert(wr.read() === git(wt, "rev-parse", "HEAD"), "packed, in the worktree");
    mkdirSync(join(root, "sub"));
    assert(gitDirs(join(root, "sub")) === undefined, "a folder inside someone's repo is not a checkout");
  }

  console.log("which commits count");
  {
    const root = repo("paths");
    const from = git(root, "rev-parse", "HEAD");
    const differs = async (rel: string) => {
      git(root, "reset", "-q", "--hard", from);
      return codeDiffers(root, from, commit(root, rel));
    };
    for (const f of ["src/deep/x.ts", "web/app/m.html", "bin/paw.ts", "pnpm-lock.yaml"]) assert(await differs(f), `${f} counts`);
    for (const f of ["docs/x.md", "scripts/check.ts", "package.json", "raycast/src/x.ts"]) assert(!(await differs(f)), `${f} doesn't`);
    process.env.GIT_DIR = "/nonexistent";
    try {
      assert(await codeDiffers(root, from, git(tmp, `--git-dir=${join(root, ".git")}`, "rev-parse", "HEAD")) === false, "an inherited GIT_DIR is ignored");
    } finally {
      delete process.env.GIT_DIR;
    }
  }

  console.log("supervised: one line, then exit");
  {
    const root = repo("job");
    const from = git(root, "rev-parse", "HEAD");
    const f = follow(root, true);
    appendFileSync(join(root, "src/web.ts"), "// uncommitted\n");
    git(root, "add", "src/web.ts");
    await sleep(QUIET);
    assert(f.lines.length === 0 && f.exits.length === 0, "uncommitted edits, staged too: nothing");
    git(root, "reset", "-q", "--hard");
    commit(root, "docs/x.md");
    await sleep(QUIET);
    assert(f.lines.length === 0 && f.exits.length === 0, "a docs commit: nothing");
    const to = commit(root, "src/web.ts");
    await until(() => f.exits.length > 0);
    commit(root, "src/web.ts");
    await sleep(QUIET);
    assert(f.exits.length === 1 && f.exits[0] === 75, `a src commit exits 75, once (${JSON.stringify(f.exits)})`);
    assert(f.lines.length === 1 && f.lines[0].includes(`${from.slice(0, 8)} → ${to.slice(0, 8)}`) && /launchd restarts it/.test(f.lines[0]), `one line: ${f.lines[0]}`);
    f.stop();
    const again = follow(root, true);
    await sleep(QUIET);
    assert(again.exits.length === 0 && again.lines.length === 0, "the relaunch starts from the new commit: no loop");
    again.stop();
  }

  console.log("a pull into a linked worktree with packed refs, and a branch switch");
  {
    const root = repo("wtmain");
    const wt = join(tmp, "wtmain-wt");
    git(root, "worktree", "add", "-q", "-b", "wt", wt);
    install(wt);
    git(root, "pack-refs", "--all");
    const f = follow(wt, true);
    commit(root, "src/web.ts");
    await sleep(QUIET);
    assert(f.exits.length === 0, "a commit on the main checkout's branch: not this worktree's");
    git(wt, "merge", "-q", "--ff-only", "main");
    assert(await until(() => f.exits.length === 1), "a fast-forward here counts");
    f.stop();
    const g = follow(wt, true);
    git(wt, "checkout", "-q", "-b", "same");
    await sleep(QUIET);
    assert(g.exits.length === 0, "a branch switch on the same commit: nothing");
    git(wt, "checkout", "-q", "--detach", "HEAD~1");
    assert(await until(() => g.exits.length === 1), "a switch to other code counts");
    g.stop();
  }

  console.log("settle");
  {
    const root = repo("settle");
    let asked = 0;
    const f = follow(root, true, { settleMs: 1500, heldSayMs: 300, differs: (...a) => (asked++, codeDiffers(...a)) });
    for (let i = 0; i < 4; i++) {
      commit(root, "src/web.ts");
      await sleep(100);
    }
    assert(f.exits.length === 0 && asked === 0, "HEAD still moving: no exit, git never spawned");
    const op = join(root, ".git", "rebase-merge");
    mkdirSync(op);
    await sleep(2200);
    assert(f.exits.length === 0 && asked === 0, "an unfinished rebase holds it past the settle time");
    assert(f.lines.length === 1 && /a rebase is unfinished/.test(f.lines[0]), `held long: said once: ${f.lines[0]}`);
    rmSync(op, { recursive: true });
    await sleep(500);
    assert(f.exits.length === 0, "the settle time starts over when it ends");
    assert(await until(() => f.exits.length === 1) && asked === 1, `then it exits, after one git diff-tree (${asked})`);
    f.stop();
  }

  console.log("a rebase aborted, then another");
  {
    const root = repo("abort");
    const from = git(root, "rev-parse", "HEAD");
    const f = follow(root, true, { heldSayMs: 1000 });
    const op = join(root, ".git", "rebase-merge");
    const begin = () => {
      mkdirSync(op);
      commit(root, "src/web.ts");
    };
    begin();
    await sleep(300);
    git(root, "reset", "-q", "--hard", from);
    rmSync(op, { recursive: true });
    await sleep(1200);
    begin();
    await sleep(400);
    assert(f.lines.length === 0, `the second one's wait starts over (${f.lines.join()})`);
    assert(await until(() => f.lines.length === 1) && /a rebase is unfinished/.test(f.lines[0]), "held long: said");
    git(root, "reset", "-q", "--hard", from);
    rmSync(op, { recursive: true });
    await sleep(200);
    begin();
    assert(await until(() => f.lines.length === 2), "a third, held long again: said again");
    assert(f.exits.length === 0, "none of it exits");
    f.stop();
  }

  console.log("uncommitted edits beside a commit");
  {
    const root = repo("dirty");
    commit(root, "src/b.ts");
    const f = follow(root, true, { dirtyRetryMs: 100 });
    const g = follow(root, false);
    put(root, "src/new.ts", "export const half =");
    put(root, "docs/x.md", "edited\n");
    put(root, "src/b.ts", "export const half =");
    commit(root, "src/web.ts");
    await until(() => f.lines.length > 0 && g.lines.length > 0);
    commit(root, "src/web.ts");
    await sleep(QUIET);
    assert(f.exits.length === 0 && f.lines.length === 1 && /but src\/b\.ts has uncommitted edits/.test(f.lines[0]), `the job keeps serving, one line: ${f.lines[0]}`);
    assert(g.lines.length === 1 && /restart `paw web`/.test(g.lines[0]), "a terminal is told as before");
    git(root, "checkout", "-q", "--", "src/b.ts");
    assert(await until(() => f.exits.length === 1), "discarded ⇒ exits (an untracked file and a docs edit don't hold it)");
    f.stop();
    g.stop();
  }

  console.log("a running !cmd");
  {
    const root = repo("bang");
    let working = true;
    const f = follow(root, true, { working: () => working });
    commit(root, "src/web.ts");
    await sleep(QUIET);
    assert(f.exits.length === 0, "holds the exit");
    working = false;
    assert(await until(() => f.exits.length === 1), "ended ⇒ exits");
    f.stop();
  }

  console.log("lockfile ahead of node_modules");
  for (const supervised of [true, false]) {
    const root = repo(`lock-${supervised}`);
    const f = follow(root, supervised);
    commit(root, "pnpm-lock.yaml", "lock 2\n");
    await until(() => f.lines.length > 0);
    commit(root, "src/web.ts");
    await sleep(QUIET);
    assert(f.exits.length === 0 && f.lines.length === 1 && f.lines[0].includes(`cd ${root} && pnpm install --frozen-lockfile`) && /doesn't match pnpm-lock\.yaml/.test(f.lines[0]), `keeps serving, one line: ${f.lines[0]}`);
    install(root);
    await until(() => f.lines.length > 1);
    await sleep(100);
    if (supervised) assert(f.exits.length === 1 && f.lines.length === 2 && /launchd restarts it/.test(f.lines[1]), "installed ⇒ exits");
    else assert(f.exits.length === 0 && f.lines.length === 2 && /restart `paw web`/.test(f.lines[1]), "installed ⇒ says restart, stays");
    f.stop();
  }

  console.log("terminal: one line, keeps serving");
  {
    const root = repo("term");
    const from = git(root, "rev-parse", "HEAD");
    const f = follow(root, false);
    commit(root, "src/web.ts");
    await until(() => f.lines.length > 0);
    commit(root, "src/web.ts");
    await sleep(QUIET);
    assert(f.exits.length === 0 && f.lines.length === 1 && /✕ .*OLD code; restart `paw web`/.test(f.lines[0]), `said once over two commits: ${f.lines[0]}`);
    git(root, "reset", "-q", "--hard", from);
    assert(await until(() => f.lines.length === 2) && /✓ .*back to the code/.test(f.lines[1]), `back: ${f.lines[1]}`);
    f.stop();
  }

  console.log("git failures");
  {
    const root = repo("broken");
    let asked = 0;
    const f = follow(root, true, { differs: async (r, _a, b) => (asked++, codeDiffers(r, "0".repeat(39) + "1", b)) });
    commit(root, "src/web.ts");
    await until(() => f.lines.length > 0);
    await sleep(QUIET);
    assert(f.exits.length === 0 && f.lines.length === 1 && asked === 1 && /⚠ can't tell .*git diff-tree/.test(f.lines[0]), `a commit git doesn't have: one line, one spawn, keeps serving: ${f.lines[0]}`);
    f.stop();
    const g = follow(root, true);
    const refs = join(root, ".git", "refs", "heads");
    chmodSync(refs, 0o000);
    try {
      await until(() => g.lines.length > 0);
      await sleep(300);
      assert(g.exits.length === 0 && g.lines.length === 1 && /EACCES/.test(g.lines[0]), `unreadable refs: one line: ${g.lines[0]}`);
      const h = follow(root, true);
      assert(h.lines.length === 1 && /can't read which commit/.test(h.lines[0]), `unreadable at start: one line, no crash: ${h.lines[0]}`);
    } finally {
      chmodSync(refs, 0o755);
    }
    commit(root, "src/web.ts");
    assert(await until(() => g.exits.length === 1), "readable again ⇒ follows again");
    g.stop();
  }

  console.log("real processes: the code's own checkout, by the web job's label");
  {
    // A copy of the modules in their own repo, so the default root and the import-time baseline are what runs.
    const root = repo("self");
    for (const d of ["src", "bin"]) execFileSync("cp", ["-R", join(REPO, d), root]);
    copyFileSync(join(REPO, "package.json"), join(root, "package.json"));
    git(root, "add", "src", "bin", "package.json");
    git(root, "commit", "-qm", "code");
    execFileSync("ln", ["-s", ...["@cotal-ai", "@nats-io", "typescript"].map((m) => join(REPO, "node_modules", m)), join(root, "node_modules")]);
    const child = (cwd: string, xpc: string) => {
      const p = spawn(process.execPath, ["--input-type=module", "-e", `const { followCode } = await import(${JSON.stringify(join(cwd, "src", "web-code-watch.ts"))}); followCode({ intervalMs: 20, settleMs: ${SETTLE} }); setInterval(() => {}, 1000); console.log("up");`], {
        cwd: tmp,
        env: { ...process.env, XPC_SERVICE_NAME: xpc },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const s = { p, out: "", err: "" };
      p.stdout.on("data", (d) => (s.out += d));
      p.stderr.on("data", (d) => (s.err += d));
      return s;
    };
    const release = join(tmp, "release");
    mkdirSync(release);
    execFileSync("cp", ["-R", join(root, "src"), join(root, "bin"), join(root, "package.json"), join(root, "node_modules"), release]);
    const job = child(root, "dev.cotal.paw-web");
    const term = child(root, "0");
    const rel = child(release, "dev.cotal.paw-web");
    try {
      assert(await until(() => [job, term, rel].every((c) => c.out.includes("up")), 20_000), `all up ${job.err}${term.err}${rel.err}`);
      commit(root, "src/web.ts");
      assert(await until(() => job.p.exitCode !== null) && job.p.exitCode === 75, `the job exits 75 (got ${job.p.exitCode}): ${job.err.trim()}`);
      assert(await until(() => /OLD code/.test(term.err)) && term.p.exitCode === null, `the terminal one stays: ${term.err.trim()}`);
      assert(rel.p.exitCode === null && rel.err === "", "code with no .git (a release): nothing");
    } finally {
      for (const c of [job, term, rel]) c.p.kill();
    }

    // A pull while the web graph loads: the baseline is the commit from before it (bin/paw.ts loads code-start.ts first).
    const go = join(tmp, "go");
    const src = (f: string) => JSON.stringify(join(root, "src", f));
    const p = spawn(process.execPath, ["--input-type=module", "-e", `import { existsSync } from "node:fs"; await import(${src("code-start.ts")}); console.log("read"); while (!existsSync(${JSON.stringify(go)})) await new Promise((r) => setTimeout(r, 20)); const { followCode } = await import(${src("web-code-watch.ts")}); followCode({ intervalMs: 20, settleMs: ${SETTLE} }); setInterval(() => {}, 1000);`], {
      cwd: tmp,
      env: { ...process.env, XPC_SERVICE_NAME: "dev.cotal.paw-web" },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    try {
      assert(await until(() => out.includes("read"), 20_000), `baseline read ${err}`);
      commit(root, "src/web.ts");
      writeFileSync(go, "");
      assert(await until(() => p.exitCode !== null, 20_000) && p.exitCode === 75, `a commit before followCode() still counts (got ${p.exitCode}): ${err.trim()}`);
    } finally {
      p.kill();
    }
  }

  console.log("wiring");
  const web = readFileSync(join(REPO, "src", "web.ts"), "utf8");
  // Whole lines, in order: `if (x) followCode(…)` or a commented-out call doesn't count.
  const lineOf = (text: string, line: RegExp): number => text.split("\n").findIndex((l) => line.test(l));
  const order = [/^  const supervised = underWebJob\(\);$/, /^  delete process\.env\.XPC_SERVICE_NAME;$/, /^  followDialRecord\(space, \{ supervised \}\);/, /^  followCode\(\{ supervised, working: \(\) => bangsRunning > 0 \}\);/, /^  const \{ server: ensured \} = await ensure\(/].map((l) => lineOf(web, l));
  assert(order.every((l, i) => l > (order[i - 1] ?? 0)), `web(): label read, dropped, both watches, then ensure() (lines ${order})`);
  assert(lineOf(web, /^          bangsRunning\+\+;$/) > 0 && lineOf(web, /^            bangsRunning--;$/) > lineOf(web, /^          bangsRunning\+\+;$/), "/api/bash counts its runs");
  const bin = readFileSync(join(REPO, "bin", "paw.ts"), "utf8");
  const early = lineOf(bin, /^if \(cmd === "web"\) await import\("\.\.\/src\/code-start\.ts"\);$/);
  const firstLoad = lineOf(bin, /^\s*(const .* = )?await import\((?!"\.\.\/src\/code-start)/);
  assert(early > 0 && early < firstLoad, `bin/paw.ts reads the baseline before it loads anything (lines ${early} < ${firstLoad})`);
  assert(!computeManagerFingerprint(REPO).files.some((f) => /web-code-watch|web-record-watch|code-start/.test(f)), "not in the manager's fingerprint");
} finally {
  rmSync(tmp, { recursive: true, force: true });
}

if (failures) {
  console.error(`\ncheck:web-code — ${failures} failure(s)`);
  process.exit(1);
}
console.log("\ncheck:web-code — all ok");
