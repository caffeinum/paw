/**
 * Which commit this process's code is on, read once as this module evaluates ({@link atStart}); src/web-code-watch.ts
 * compares against it. bin/paw.ts loads this for `paw web` BEFORE the web graph (~700ms on a loaded machine): a pull
 * during that load then costs one restart too many, where a baseline read after it would hide old code behind the new
 * commit. A leaf — node builtins only — so nothing else loads first.
 */
import { readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** A file's identity for a cheap "did it move?" — or "absent". */
export function stamp(path: string): string {
  try {
    const s = statSync(path);
    return `${s.ino}:${s.mtimeMs}:${s.size}`;
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return "absent";
    throw e;
  }
}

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

export type Start = { reader: HeadReader; commit: string } | { error: string } | undefined;

export function startOf(root: string): Start {
  try {
    const dirs = gitDirs(root);
    if (!dirs) return undefined;
    const reader = new HeadReader(dirs);
    return { reader, commit: reader.read() };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** The checkout this code runs from, at the commit it was on when this module evaluated. */
export const atStart = startOf(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
