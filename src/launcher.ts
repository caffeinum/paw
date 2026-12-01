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

/** The launcher text the installer writes for `repo` from `template` (its sed, exactly). */
export function renderLauncher(template: string, repo: string): string {
  return template.replace(PLACEHOLDER, () => repo);
}

/** The checkout an INSTALLED launcher runs, or undefined when `text` isn't one (a hand-written
 *  launcher, the un-rendered template). */
export function bakedRepo(text: string): string | undefined {
  const m = /^PAW_REPO="\$\{PAW_REPO:-(\/[^"\n]*)\}"$/m.exec(text);
  return m?.[1];
}
