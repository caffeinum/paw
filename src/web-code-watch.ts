/**
 * `paw web` follows the CODE it runs. The launchd web job runs from the checkout, which `git pull` changes under it:
 * the page is read from disk per request, the server's routes were loaded at start — so a job up for 19 days served
 * the new client from the old server, and `/m` answered with the desktop page. Nothing said so.
 *
 * The baseline is the checkout's commit before the web graph loaded (src/code-start.ts). Every {@link CODE_POLL_MS} a
 * few stats (HEAD, its branch's loose ref, packed-refs; re-read only when one moves, never a git spawn) say whether
 * HEAD moved. A new commit counts once it has been HEAD for {@link CODE_SETTLE_MS} with no rebase/merge/… under way,
 * and only if ONE `git diff-tree` finds a change in {@link CODE_PATHS}. Then, like src/web-record-watch.ts: under the
 * launchd web job ONE line and exit 75 (KeepAlive starts it on the new code); in a terminal one loud line, and it keeps
 * serving.
 *  - Uncommitted edits never trigger, and hold the job's exit: the relaunch loads the working tree, so someone's half
 *    edit would take a healthy server down. Tracked files only — a stray untracked one isn't loaded by committed code.
 *  - A running `!cmd` holds it too: its output comes back through this process.
 *  - node_modules off the lockfile (treeProblem, the launcher's own rule): exiting now would bring back an older
 *    release or nothing, so it keeps serving, names the install once, and acts when the tree is healthy.
 *  - No restart loop: the relaunched process takes the commit it starts on as its baseline.
 *  - No `.git` at the code's root (a release, an npx install): nothing to follow. A release is immutable, so its
 *    client and server can't drift apart.
 *  - A git failure is said once per streak and never stops the server.
 * → docs/notes/web.md#follows-the-code
 */
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { atStart, startOf, type GitDirs } from "./code-start.ts";
import { treeProblem } from "./launcher.ts";
import { REPO_ROOT } from "./release.ts";
import { underWebJob } from "./web-record-watch.ts";

export const CODE_POLL_MS = 5_000;
export const CODE_SETTLE_MS = 5_000;
/** How long an unfinished rebase/merge may hold a restart back before that is said. */
const HELD_SAY_MS = 10 * 60_000;
/** A failed git call is asked again no sooner than this. */
const GIT_RETRY_MS = 60_000;
/** While uncommitted edits hold the exit, `git status` is asked this often. */
const DIRTY_RETRY_MS = 30_000;
const GIT_TIMEOUT_MS = 15_000;

/** What `paw web` runs or serves. Not package.json: a dependency change moves the lockfile, the rest is scripts. */
export const CODE_PATHS = ["bin", "src", "web", "pnpm-lock.yaml"];

const OPERATIONS: Array<[file: string, name: string]> = [
  ["rebase-merge", "rebase"],
  ["rebase-apply", "rebase"],
  ["MERGE_HEAD", "merge"],
  ["CHERRY_PICK_HEAD", "cherry-pick"],
  ["REVERT_HEAD", "revert"],
  ["BISECT_LOG", "bisect"],
];

/** The unfinished git operation in a checkout, if any. */
export function gitOperation(dirs: GitDirs): string | undefined {
  return OPERATIONS.find(([file]) => existsSync(join(dirs.dir, file)))?.[1];
}

function git(root: string, args: string[]): Promise<{ code: number; out: string }> {
  // A GIT_DIR/GIT_INDEX_FILE inherited from a hook would point git at another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  return new Promise((done, fail) => {
    // No optional locks: `git status` must not take the index lock from the operator's own git.
    execFile("git", ["--no-optional-locks", "-C", root, ...args, "--", ...CODE_PATHS], { env, timeout: GIT_TIMEOUT_MS }, (e, out, stderr) => {
      if (!e) done({ code: 0, out });
      else if (e.code === 1) done({ code: 1, out });
      else fail(new Error(`git ${args[0]}: ${stderr.trim().split("\n")[0] || e.message}`));
    });
  });
}

/** Whether what `paw web` runs differs between two commits. Rejects when git can't say. */
export async function codeDiffers(root: string, from: string, to: string): Promise<boolean> {
  return (await git(root, ["diff-tree", "-r", "--quiet", from, to])).code === 1;
}

/** Tracked files `paw web` runs that differ from HEAD. Rejects when git can't say. */
export async function uncommittedCode(root: string): Promise<string[]> {
  const { code, out } = await git(root, ["status", "--porcelain", "--untracked-files=no"]);
  if (code !== 0) throw new Error(`git status: exit ${code}`);
  return out.split("\n").filter(Boolean).map((l) => l.slice(3));
}

export interface FollowCodeOpts {
  /** A checkout to follow from its commit NOW. Default: this code's own, from its commit at start (src/code-start.ts). */
  root?: string;
  intervalMs?: number;
  settleMs?: number;
  heldSayMs?: number;
  dirtyRetryMs?: number;
  /** Work an exit would cut off (a running `!cmd`): the exit waits while this is true. */
  working?: () => boolean;
  supervised?: boolean;
  log?: (line: string) => void;
  exit?: (code: number) => void;
  differs?: typeof codeDiffers;
}

/** Start following the checkout this process runs from. Returns a stop function. */
export function followCode(o: FollowCodeOpts = {}): () => void {
  const root = o.root ?? REPO_ROOT;
  const start = o.root === undefined ? atStart : startOf(o.root);
  const supervised = o.supervised ?? underWebJob();
  const settleMs = o.settleMs ?? CODE_SETTLE_MS;
  const log = o.log ?? ((line: string) => console.error(line));
  const exit = o.exit ?? ((code: number) => process.exit(code));
  const differs = o.differs ?? codeDiffers;
  if (!start) return () => {};
  if ("error" in start) {
    log(`paw web: ⚠ can't read which commit ${root} is on (${start.error}) — after an update, restart \`paw web\` yourself`);
    return () => {};
  }
  const { reader, commit: baseline } = start;

  let head = baseline;
  let quietSince = 0;
  let changed: boolean | undefined; // for `head`; undefined = git not asked yet
  let heldSince: number | undefined;
  let heldSaid = false;
  let gitRetryAt = 0;
  let failing = false;
  let dirtyRetryAt = 0;
  let said: "install" | "dirty" | "stale" | undefined;
  let busy = false;
  let stopped = false;

  const stop = (): void => {
    stopped = true;
    clearInterval(timer);
  };
  const current = (): void => {
    if (said) log(`paw web: ✓ ${root} is back to the code this process runs`);
    said = undefined;
  };
  const askGit = async <T>(ask: () => Promise<T>): Promise<T> => {
    gitRetryAt = Date.now() + GIT_RETRY_MS; // stands only if git fails
    const answer = await ask();
    gitRetryAt = 0;
    return answer;
  };
  const notHeld = (): void => {
    heldSince = undefined;
    heldSaid = false;
  };
  const check = async (): Promise<void> => {
    const now = Date.now();
    const at = reader.read();
    if (at !== head) {
      head = at;
      quietSince = now;
      changed = undefined;
      gitRetryAt = 0;
    }
    if (head === baseline) {
      notHeld();
      return current();
    }
    const op = gitOperation(reader.dirs);
    if (op) {
      quietSince = now;
      heldSince ??= now;
      if (!heldSaid && now - heldSince >= (o.heldSayMs ?? HELD_SAY_MS)) {
        heldSaid = true;
        log(`paw web: ⚠ ${root} moved to another commit, but a ${op} is unfinished there — this process keeps serving the code it started with until it ends`);
      }
      return;
    }
    notHeld();
    if (now - quietSince < settleMs || now < gitRetryAt) return;
    if (changed === undefined) {
      changed = await askGit(() => differs(root, baseline, head));
      if (stopped) return;
    }
    if (!changed) return current();
    if (said === "stale") return;
    const moved = `${root} moved ${baseline.slice(0, 8)} → ${head.slice(0, 8)}`;
    const problem = treeProblem(root);
    if (problem) {
      quietSince = now; // an install still writing gets the settle time too
      if (said !== "install") log(`paw web: ✕ ${moved}, but ${problem} — still serving the OLD code; run \`cd ${root} && pnpm install --frozen-lockfile\`${supervised ? ", then it restarts by itself" : ""}`);
      said = "install";
      return;
    }
    if (supervised) {
      if (now < dirtyRetryAt || o.working?.()) return;
      const dirty = await askGit(() => uncommittedCode(root));
      if (stopped) return;
      if (dirty.length) {
        dirtyRetryAt = Date.now() + (o.dirtyRetryMs ?? DIRTY_RETRY_MS);
        if (said !== "dirty") log(`paw web: ✕ ${moved}, but ${dirty[0]}${dirty.length > 1 ? ` (+${dirty.length - 1} more)` : ""} has uncommitted edits a restart would load — still serving the OLD code; it restarts by itself once they are committed or discarded`);
        said = "dirty";
        return;
      }
      // git took a moment: a commit, a rebase or a `!cmd` that began meanwhile is the next tick's to judge.
      if (reader.read() !== head || gitOperation(reader.dirs) || o.working?.()) return;
      stop();
      log(`paw web: ${moved} — exiting so launchd restarts it on the new code`);
      exit(75);
      return;
    }
    said = "stale";
    log(`paw web: ✕ ${moved} — this process still runs the OLD code; restart \`paw web\` (Ctrl-C, run it again)`);
  };
  const tick = async (): Promise<void> => {
    if (busy) return;
    busy = true;
    try {
      await check();
      if (gitRetryAt === 0) failing = false;
    } catch (e) {
      if (!failing && !stopped) log(`paw web: ⚠ can't tell whether ${root} has newer code (${(e as Error).message}) — keeps serving; after an update, restart \`paw web\` yourself`);
      failing = true;
    } finally {
      busy = false;
    }
  };
  const timer = setInterval(() => void tick(), o.intervalMs ?? CODE_POLL_MS);
  timer.unref();
  return stop;
}
