/**
 * Which PAW_HOME a running paw daemon belongs to, from its command line and (lazily) its environment.
 * Core-free: bin/paw.ts's persona gate reads it before its fast path. Never a guess — unreadable throws.
 */
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

/** Two PAW_HOME paths name the same directory (a `mktemp -d` under /var is /private/var). */
export function sameHome(a: string, b: string): boolean {
  const canon = (p: string) => {
    const abs = resolve(p);
    try {
      return realpathSync(abs);
    } catch {
      return abs;
    }
  };
  return canon(a) === canon(b);
}

/**
 * The PAW_HOME a running mailbox beacon belongs to. `cmd` is its command line, `envCmdOf` the same with
 * its environment appended (`ps -E`, a thunk read only when needed). A beacon from this paw carries the `--home` marker; an older one
 * (spawned before the marker) is read from its environment — `PAW_HOME=…`, or `~/.paw` when its env
 * has none. Throws when neither tells: guessing would let two homes share one space. Pure.
 */
export function mailboxOwnerHome(cmd: string, envCmdOf: string | undefined | (() => string | undefined)): string {
  const args = cmd.trim();
  const marker = / --home (.+)$/.exec(args);
  if (marker) return marker[1];
  return envHome(args, envCmdOf, "mailbox", "no --home");
}

/**
 * The PAW_HOME a running manager (`cotald.ts supervise`) belongs to: the home its release lives under
 * (`<home>/releases/<id>/bin/cotald.ts`), else its environment's `PAW_HOME` (none = `~/.paw`) — a checkout
 * manager (`PAW_RELEASE=dev`) names no release. Throws when neither tells, never a guess. Pure.
 */
export function managerOwnerHome(cmd: string, envCmdOf: string | undefined | (() => string | undefined)): string {
  const fromRelease = /(\S+)\/releases\/[^/\s]+\/bin\/cotald\.ts/.exec(cmd)?.[1];
  if (fromRelease) return fromRelease;
  return envHome(cmd.trim(), envCmdOf, "manager", "no release path");
}

/** `PAW_HOME` from a process's `ps -E` line (`args` = its bare command line); `~/.paw` when the env has none. */
export function envHome(args: string, envCmdOf: string | undefined | (() => string | undefined), what: string, missing: string): string {
  const envCmd = typeof envCmdOf === "function" ? envCmdOf() : envCmdOf; // read lazily: only when the command line doesn't tell
  const env = envCmd?.startsWith(args) ? envCmd.slice(args.length) : envCmd;
  if (!env || !/(^| )PATH=/.test(env)) {
    throw new Error(
      `paw: can't tell which PAW_HOME the running ${what} belongs to — its command line has ${missing} and its environment is unreadable (\`${args}\`)`,
    );
  }
  const m = /(?:^| )PAW_HOME=(.*?)(?= [A-Za-z_][A-Za-z0-9_]*=|$)/.exec(env);
  return m && m[1].trim() ? m[1].trim() : join(homedir(), ".paw");
}
