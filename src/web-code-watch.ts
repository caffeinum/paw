/**
 * `paw web` follows the CODE it runs. The launchd web job runs from the checkout, which `git pull` changes under it:
 * the page is read from disk per request, the server's routes were loaded at start — so a job up for 19 days served
 * the new client from the old server, and `/m` answered with the desktop page. Nothing said so.
 *
 * The baseline is the checkout's commit when this module loaded. Every {@link CODE_POLL_MS} a few stats (HEAD, its
 * branch's loose ref, packed-refs; re-read only when one moves, never a git spawn) say whether HEAD moved. A new commit
 * counts once it has been HEAD for {@link CODE_SETTLE_MS} with no rebase/merge/… under way, and only if ONE
 * `git diff-tree` finds a change in {@link CODE_PATHS}. Then, like src/web-record-watch.ts: under the launchd web job
 * ONE line and exit 75 (KeepAlive starts it on the new code); in a terminal one loud line, and it keeps serving.
 *  - Uncommitted edits never trigger.
 *  - node_modules off the lockfile (treeProblem, the launcher's own rule): exiting now would bring back an older
 *    release or nothing, so it keeps serving, names the install once, and acts when the tree is healthy.
 *  - No restart loop: the relaunched process takes the commit it starts on as its baseline.
 *  - No `.git` at the code's root (a release, an npx install): nothing to follow. A release is immutable, so its
 *    client and server can't drift apart.
 *  - A git failure is said once per streak and never stops the server.
 * → docs/notes/web.md#follows-the-code
 */
import { execFile } from "node:child_process";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { treeProblem } from "./launcher.ts";
import { REPO_ROOT } from "./release.ts";
import { stamp, underWebJob } from "./web-record-watch.ts";

export const CODE_POLL_MS = 5_000;
export const CODE_SETTLE_MS = 5_000;
/** How long an unfinished rebase/merge may hold a restart back before that is said. */
const HELD_SAY_MS = 10 * 60_000;
/** A failed `git diff-tree` is asked again no sooner than this. */
const GIT_RETRY_MS = 60_000;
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

/** A checkout's git dir and the one its refs live in (they differ in a linked worktree). */
export interface GitDirs {
  dir: string;
  common: string;
}

function readIfThere(path: string): string | undefined {
  try {
    return readFileSync(path, "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw e;
  }
}

/** `root`'s git dirs, or undefined when `root` is not itself a checkout (a parent's repo never counts). */
export function gitDirs(root: string): GitDirs | undefined {
  const dot = join(root, ".git");
  const st = statSync(dot, { throwIfNoEntry: false });
  if (!st) return undefined;
  let dir = dot;
  if (!st.isDirectory()) {
    const to = /^gitdir: (.+)$/m.exec(readFileSync(dot, "utf8"))?.[1];
    if (!to) throw new Error(`${dot} names no gitdir`);
    dir = resolve(root, to);
  }
  const common = readIfThere(join(dir, "commondir"))?.trim();
  return { dir, common: common ? resolve(dir, common) : dir };
}

function packedRef(common: string, ref: string): string | undefined {
  const line = readIfThere(join(common, "packed-refs"))?.split("\n").find((l) => l.endsWith(` ${ref}`));
  return line?.split(" ")[0];
}

/** Reads HEAD's commit from the files, again only when one of them moved. */
export class HeadReader {
  readonly dirs: GitDirs;
  private ref: string | undefined;
  private seen: string | undefined;
  private commit = "";

  constructor(dirs: GitDirs) {
    this.dirs = dirs;
  }

  private stamps(): string[] {
    const { dir, common } = this.dirs;
    return [join(dir, "HEAD"), ...(this.ref ? [join(common, this.ref), join(common, "packed-refs")] : [])].map(stamp);
  }

  read(): string {
    if (this.seen !== undefined && this.stamps().join("|") === this.seen) return this.commit;
    this.seen = undefined;
    const { dir, common } = this.dirs;
    // Every stamp is taken before its file is read, so a move in between shows on the next read.
    const headStamp = stamp(join(dir, "HEAD"));
    const head = readFileSync(join(dir, "HEAD"), "utf8").trim();
    this.ref = /^ref: (.+)$/.exec(head)?.[1];
    const seen = [headStamp, ...this.stamps().slice(1)].join("|");
    const commit = this.ref ? (readIfThere(join(common, this.ref))?.trim() ?? packedRef(common, this.ref)) : head;
    if (!commit || !/^[0-9a-f]{40,64}$/.test(commit)) throw new Error(`no commit for ${this.ref ?? "HEAD"} in ${common}`);
    this.commit = commit;
    this.seen = seen;
    return commit;
  }
}

/** The unfinished git operation in a checkout, if any. */
export function gitOperation(dirs: GitDirs): string | undefined {
  return OPERATIONS.find(([file]) => existsSync(join(dirs.dir, file)))?.[1];
}

/** Whether what `paw web` runs differs between two commits. Rejects when git can't say. */
export function codeDiffers(root: string, from: string, to: string): Promise<boolean> {
  // A GIT_DIR/GIT_INDEX_FILE inherited from a hook would point git at another repository.
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("GIT_")));
  return new Promise((done, fail) => {
    execFile("git", ["-C", root, "diff-tree", "-r", "--quiet", from, to, "--", ...CODE_PATHS], { env, timeout: GIT_TIMEOUT_MS }, (e, _out, stderr) => {
      if (!e) done(false);
      else if (e.code === 1) done(true);
      else fail(new Error(`git diff-tree: ${stderr.trim().split("\n")[0] || e.message}`));
    });
  });
}

type Start = { reader: HeadReader; commit: string } | { error: string } | undefined;

function startOf(root: string): Start {
  try {
    const dirs = gitDirs(root);
    if (!dirs) return undefined;
    const reader = new HeadReader(dirs);
    return { reader, commit: reader.read() };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** Read as this module loads: as close to "the code this process loaded" as it gets. */
const atStart = startOf(REPO_ROOT);

export interface FollowCodeOpts {
  /** A checkout to follow from its commit NOW. Default: this code's own, from its commit at import. */
  root?: string;
  intervalMs?: number;
  settleMs?: number;
  heldSayMs?: number;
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
  let said: "install" | "stale" | undefined;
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
  const check = async (): Promise<void> => {
    const now = Date.now();
    const at = reader.read();
    if (at !== head) {
      head = at;
      quietSince = now;
      changed = undefined;
      gitRetryAt = 0;
    }
    if (head === baseline) return current();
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
    heldSince = undefined;
    heldSaid = false;
    if (now - quietSince < settleMs || now < gitRetryAt) return;
    if (changed === undefined) {
      gitRetryAt = now + GIT_RETRY_MS; // stands only if git fails
      changed = await differs(root, baseline, head);
      gitRetryAt = 0;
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
