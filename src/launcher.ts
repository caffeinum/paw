/**
 * What the global launcher (scripts/paw-launcher.sh, installed by scripts/install-launcher.sh as
 * ~/.local/bin/paw) decides before every command, read back from TypeScript for `paw doctor`. The
 * launcher is sh on purpose — it has to work when node_modules doesn't — so this file restates its
 * one judgement (is a tree's node_modules the one its lockfile names?) and check:launcher holds the
 * two to the same answers on the same trees. Leaf module: node built-ins only.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** The checkout-relative template the installer renders. */
export const LAUNCHER_TEMPLATE = join("scripts", "paw-launcher.sh");
const PLACEHOLDER = "@PAW_REPO@";

const isFile = (p: string): boolean => existsSync(p) && statSync(p).isFile();

/** Why `root`'s dependency tree can't be trusted, or undefined when it can — paw-launcher.sh's
 *  tree_problem: pnpm finished (.modules.yaml) and the lockfile it installed (.pnpm/lock.yaml, written
 *  byte-identical to pnpm-lock.yaml) is the one the tree asks for. */
export function treeProblem(root: string): string | undefined {
  const installed = join(root, "node_modules", ".pnpm", "lock.yaml");
  if (!isFile(join(root, "node_modules", ".modules.yaml")) || !isFile(installed)) return "node_modules is missing";
  const wanted = join(root, "pnpm-lock.yaml");
  if (!isFile(wanted) || !readFileSync(wanted).equals(readFileSync(installed))) return "node_modules doesn't match pnpm-lock.yaml";
  return undefined;
}

/** The launcher text the installer writes for `repo` from `template` (its sed, exactly). Refuses what the
 *  installer refuses: the path is baked inside `"${PAW_REPO:-…}"`, where `$`, a backtick or `"` would be
 *  evaluated by sh on every launch (`| & \\` break the installer's sed). */
export function renderLauncher(template: string, repo: string): string {
  if (/[|&\\$`"\n]/.test(repo)) throw new Error(`paw: can't bake a checkout path containing | & \\ $ \` " or a newline into the launcher: ${repo}`);
  return template.replace(PLACEHOLDER, () => repo);
}

/** The launcher the launchd jobs run (`paw launchd install` renders it from the checkout's template):
 *  `$PAW_HOME/bin/paw-launcher`, handed to each job's node shim as its first argument. */
export const JOB_LAUNCHER = "paw-launcher";

/** The checkout an INSTALLED launcher runs, or undefined when `text` isn't one (a hand-written
 *  launcher, the un-rendered template). */
export function bakedRepo(text: string): string | undefined {
  const m = /^PAW_REPO="\$\{PAW_REPO:-(\/[^"\n]*)\}"$/m.exec(text);
  return m?.[1];
}

/** What a launchd job runs after its node shim (`ProgramArguments[1]`): paw's rendered launcher (and whether
 *  it still matches its checkout's template — undefined when the template is gone), the checkout's
 *  bin/paw.ts straight (a job installed before 2026-12-01), or a path that no longer exists. */
export type JobEntry =
  | { kind: "launcher"; path: string; repo: string; stale: boolean | undefined }
  | { kind: "raw"; path: string }
  | { kind: "missing"; path: string };

export function jobEntry(args: string[]): JobEntry | undefined {
  const path = args[1];
  if (!path) return undefined;
  if (!isFile(path)) return { kind: "missing", path };
  const repo = statSync(path).size < 64 * 1024 ? bakedRepo(readFileSync(path, "utf8")) : undefined;
  if (repo === undefined) return { kind: "raw", path };
  const template = join(repo, LAUNCHER_TEMPLATE);
  return { kind: "launcher", path, repo, stale: isFile(template) ? renderLauncher(readFileSync(template, "utf8"), repo) !== readFileSync(path, "utf8") : undefined };
}
