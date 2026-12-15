/**
 * Per-agent cwd safety: PAW_ROOT confinement + Claude folder pre-trust, applied at the SPAWN SITE
 * (src/addressing.ts) just before paw asks the manager to start an agent there.
 *
 * This used to live in the connector, which received the cwd on LaunchOpts. As of cotal's per-agent
 * cwd landing upstream (PR #43, b786fcf), the manager owns the working directory and passes it
 * straight to the runtime (`runtime.spawn(name, spec, cwd)`) — the connector never sees it. So the
 * confine+trust step moves here, to the one place paw still resolves the folder itself.
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, sep } from "node:path";
import { claudeDirs } from "./claude-dirs.ts";
import { withFileLock } from "./lock.ts";

/**
 * Optional confinement root that paw agent cwds must stay within (after symlink resolution).
 * Confinement is OPT-IN: unset PAW_ROOT => undefined => no confinement. When set it must be a
 * non-empty absolute path (fail loud otherwise); canonicalised for like-for-like compare.
 */
function pawRoot(): string | undefined {
  const raw = process.env.PAW_ROOT;
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    throw new Error(`paw: PAW_ROOT is set but empty — unset it to disable cwd confinement, or set an absolute path`);
  }
  if (!isAbsolute(trimmed)) {
    throw new Error(`paw: PAW_ROOT must be an absolute path, got "${trimmed}"`);
  }
  return realpathSync(trimmed);
}

/** True when `child` is the root itself or nested under it. Trailing-separator compare so `/repo`
 *  does not match a sibling `/repo-evil`. */
function isInside(root: string, child: string): boolean {
  if (child === root) return true;
  const base = root.endsWith(sep) ? root : root + sep;
  return child.startsWith(base);
}

/** The paw-MANAGED cwd islands: `~/.paw/repos` (clones + PR/branch worktrees), `~/.paw/web`
 *  (website scratch) and `~/.paw/agents` (the folder of an agent teleported without its repo,
 *  src/teleport.ts) — the ONLY dirs paw itself creates and roots agents in, so they're always-allowed
 *  even under a PAW_ROOT pointed at a code tree (else `github:`/url agents break, the latent 2026-07
 *  bug). Deliberately NOT all of ~/.paw: state like spaces/ (personas, locks) is never an
 *  agent cwd, so widening the island to the whole home would needlessly weaken confinement. Tolerant:
 *  a not-yet-created subdir contributes nothing to allow. */
function pawManagedRoots(): string[] {
  const home = process.env.PAW_HOME?.trim() || join(homedir(), ".paw");
  const roots: string[] = [];
  for (const sub of ["repos", "web", "agents"]) {
    try {
      roots.push(realpathSync(join(home, sub)));
    } catch {
      // subdir doesn't exist yet — nothing under it to allow
    }
  }
  return roots;
}

/**
 * Confine an agent's cwd to PAW_ROOT. paw defaults to bypassPermissions and pre-trusts the cwd, and
 * an auto-daemon lets any peer drive cotal_spawn — so an out-of-root cwd is a real escalation path.
 * Returns the canonical cwd and whether it is in-root. An out-of-root cwd throws unless it's under
 * paw's own state root (repos/worktrees/web scratch — paw-managed) or PAW_ALLOW_ANY_CWD=1 opts in.
 * Fail-loud: never silently downgrade an escape.
 */
export function confineCwd(abs: string): { canonical: string; inRoot: boolean } {
  const root = pawRoot();
  if (root === undefined) return { canonical: abs, inRoot: true }; // confinement opt-in: unset => allow
  const inRoot = isInside(root, abs);
  if (inRoot) return { canonical: abs, inRoot };
  // paw's own scratch (~/.paw/repos, ~/.paw/web) is paw-managed — allow + pre-trust it. Returning inRoot
  // is correct: paw owns these dirs, so it's not an escalation.
  if (pawManagedRoots().some((r) => isInside(r, abs))) return { canonical: abs, inRoot: true };
  if (process.env.PAW_ALLOW_ANY_CWD === "1") return { canonical: abs, inRoot };
  throw new Error(
    `paw: refusing to launch an agent at "${abs}" — it escapes PAW_ROOT ("${root}"). ` +
      `paw pre-trusts and bypasses permissions for the cwd, so an out-of-root folder is an escalation. ` +
      `Set PAW_ROOT to a parent of this folder, or set PAW_ALLOW_ANY_CWD=1 to override.`,
  );
}

/**
 * Pre-accept Claude Code's per-folder workspace-trust dialog by writing the trust flags into claude's
 * user config file ({@link claudeDirs}: `$CLAUDE_CONFIG_DIR/.claude.json`, else ~/.claude.json) before launch. Without this an unattended session blocks on the trust prompt the
 * first time it opens an untrusted folder. Creates the file if Claude has never run; idempotent;
 * preserves all other config; serialized against concurrent paw spawns via an adjacent lock and
 * written atomically (temp file + rename).
 *
 * Residual limitation: Claude itself rewrites ~/.claude.json on activity without taking this lock,
 * so a paw write racing a live Claude write can still lose — and does: a claude booting just before
 * rewrote the file from the copy it read at startup and erased the next agent's fresh entry, which
 * then met the dialog (3 of 5 isolated runs, 2026-10-03). The spawn's readiness wait therefore
 * re-checks the entry and re-writes it ({@link isFolderTrusted}), and answers the dialog itself on
 * tmux (addressing.ts `startupWatch`).
 *
 * Inside a git repo the repo root ({@link claudeProjectKey}) is trusted too. Claude Code 2.1.347 asks
 * "This folder is part of the repository at: <root> … Yes, I trust this folder and its repository" when
 * the folder is trusted but the root is not, and nothing answers it: queue (evals/apps/queue) died at
 * cotal's 15s startup check 267 times (2026-12-14). The tradeoff, accepted by the operator: claude looks
 * trust up per folder AND its parents, so trusting the root trusts the whole repo — every other folder in
 * it, anything added there later, and the root's settings (hooks run commands). paw refuses (throws) when
 * that root is outside what its own policy trusts ({@link pawTrustedFolder}: PAW_ROOT or paw-managed), so
 * the repo trust never reaches past the confinement.
 */
export function pretrustFolder(abs: string): void {
  const file = claudeDirs().userJson;
  const root = claudeProjectKey(abs);
  if (root !== abs && pawTrustedFolder(root) !== root) {
    throw new Error(
      `paw: ${abs} is inside the git repo ${root}, which is outside PAW_ROOT ("${pawRoot()}") — claude asks to trust ` +
        `the whole repository before it starts there, and paw only trusts what its policy covers. Set PAW_ROOT to a parent of ${root}.`,
    );
  }
  const keys = root === abs ? [abs] : [abs, root];
  withFileLock(`${file}.paw-lock`, () => {
    const config = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    if (typeof config !== "object" || config === null) {
      throw new Error(`paw: ${file} is not a JSON object; refusing to pre-trust ${abs}`);
    }
    if (!config.projects) config.projects = {};
    const stale = keys.filter((k) => !entrySettled(config.projects[k] ?? {}));
    if (stale.length === 0) return;
    for (const key of stale) {
      const project = config.projects[key] ?? {};
      project.hasTrustDialogAccepted = true;
      project.hasCompletedProjectOnboarding = true;
      if (!importsSettled(project)) project.hasClaudeMdExternalIncludesWarningShown = true;
      config.projects[key] = project;
    }
    const tmp = `${file}.paw-${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(config, null, 2));
    renameSync(tmp, file);
  });
}

function entrySettled(project: Record<string, unknown>): boolean {
  return project.hasTrustDialogAccepted === true && project.hasCompletedProjectOnboarding === true && importsSettled(project);
}

/**
 * Claude Code's second startup dialog, "Allow external CLAUDE.md file imports?": shown when a CLAUDE.md
 * it loads imports a file OUTSIDE the folder (an agent in a monorepo subfolder whose root CLAUDE.md
 * imports `@apps/web/...`) and the project has neither `hasClaudeMdExternalIncludesApproved` nor
 * `hasClaudeMdExternalIncludesWarningShown`. Unanswered, it blocks the launch: queue#team2027, moved to
 * `evals/apps/queue`, died at cotal's 15s startup check every time (2026-11-13). paw marks the warning
 * as SHOWN, never approves: claude then skips the outside imports and starts. Approving them stays the
 * operator's call (`hasClaudeMdExternalIncludesApproved: true`), and an approval is left as it is.
 */
/**
 * The key Claude Code files a folder's PROJECT settings under (the imports flags among them): its
 * canonical git root, the main checkout for a worktree, else the folder itself (claude's
 * `fX(xv(cwd) ?? cwd)`, read in the 2.1.x binary). Trust is looked up for the folder and its parents,
 * and since 2.1.347 claude also asks for this key's trust (the repository prompt), so paw trusts both
 * ({@link pretrustFolder}). 2026-11-13: #129 set the imports flag on `evals/apps/queue` while claude read
 * it from `evals`, and queue kept dying at the dialog.
 */
export function claudeProjectKey(abs: string): string {
  const git = (...args: string[]) => {
    const r = spawnSync("git", args, { cwd: abs, encoding: "utf8", timeout: 5_000 });
    return r.status === 0 ? r.stdout.trim() : "";
  };
  const common = git("rev-parse", "--path-format=absolute", "--git-common-dir");
  if (!common) return abs; // not in a git repo: claude keys it by the folder too
  if (common.endsWith(`${sep}.git`)) return realpathSync(dirname(common));
  const top = git("rev-parse", "--show-toplevel"); // a submodule's common dir lives under the superproject's .git
  if (!top) throw new Error(`paw: ${abs} has a git dir (${common}) but no top level`);
  return realpathSync(top);
}

function importsSettled(project: { hasClaudeMdExternalIncludesApproved?: unknown; hasClaudeMdExternalIncludesWarningShown?: unknown }): boolean {
  return project.hasClaudeMdExternalIncludesApproved === true || project.hasClaudeMdExternalIncludesWarningShown === true;
}

/** Does claude's user config file ({@link claudeDirs}) hold the trust flags for `abs` — and, inside a git repo, for
 *  its root ({@link claudeProjectKey}) — right now? An unreadable file reads as NOT trusted — the caller's response
 *  (re-writing the entries) is idempotent, so erring that way is safe. */
export function isFolderTrusted(abs: string): boolean {
  const file = claudeDirs().userJson;
  let projects: Record<string, { hasTrustDialogAccepted?: unknown } | undefined> | undefined;
  try {
    projects = JSON.parse(readFileSync(file, "utf8"))?.projects;
  } catch {
    return false;
  }
  return [abs, claudeProjectKey(abs)].every((k) => projects?.[k]?.hasTrustDialogAccepted === true);
}

/** The canonical folder paw's own policy pre-trusts for `cwd` (the rule confineAndTrustCwd applies:
 *  in PAW_ROOT, or paw-managed), or undefined when paw does NOT trust it — never throws, so a watcher
 *  can ask without re-litigating confinement. */
export function pawTrustedFolder(cwd: string): string | undefined {
  try {
    const { canonical, inRoot } = confineCwd(realpathSync(cwd));
    return inRoot ? canonical : undefined;
  } catch {
    return undefined;
  }
}

/** {@link confineAndTrustCwd} without the trust write — for harnesses that never read Claude's trust store. */
export function confineCwdOnly(cwd: string): string {
  if (!isAbsolute(cwd)) throw new Error(`paw: agent cwd must be absolute, got "${cwd}"`);
  return confineCwd(realpathSync(cwd)).canonical;
}

/**
 * Confine + pre-trust a folder before paw asks the manager to spawn an agent there, returning the
 * CANONICAL cwd to hand the manager (so the dir claude runs in matches the trust key). An in-root cwd
 * is pre-trusted; an explicitly-allowed out-of-root cwd (PAW_ALLOW_ANY_CWD=1) is NOT pre-trusted — the
 * override grants access, not silent trust, so claude's trust dialog still gates it.
 */
export function confineAndTrustCwd(cwd: string): string {
  if (!isAbsolute(cwd)) {
    throw new Error(`paw: agent cwd must be absolute, got "${cwd}"`);
  }
  // realpathSync canonicalises symlinks (so the trust key matches the cwd claude reports) and throws
  // ENOENT for a missing folder — fail loud rather than trust a phantom directory.
  const { canonical, inRoot } = confineCwd(realpathSync(cwd));
  if (inRoot) pretrustFolder(canonical);
  return canonical;
}
