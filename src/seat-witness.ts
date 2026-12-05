/**
 * The OS's word on a seat the manager just launched: which pid runs it, and is that pid alive.
 *
 * WHY: paw's readiness wait read only the manager's ps. On 2026-11-05 (team2027, #96) the manager
 * launched `canary` as pid 49934, then dropped the seat from its table within two seconds and retired
 * the incarnation, without stopping the process. The ps row was missing, so paw said "its process is
 * gone" and blamed a connector refusal, while pid 49934 ran on and was on the mesh. The manager's
 * table is one witness; the process table is the other, and a verdict about a process needs it.
 *
 * cotal stamps every seat it launches with COTAL_NAME / COTAL_SPACE / COTAL_LIFECYCLE_UID. The uid
 * is per incarnation and comes back in the spawn reply, so it picks out THIS launch and never an
 * older seat of the same name. Only the seat's ROOT counts: its children (MCP servers, shells)
 * inherit the same environment.
 */
import { execFileSync } from "node:child_process";
import { PS_ALL_ENV } from "./ps-env.ts";

export type SeatKey = { space: string; name: string; uid?: string };

function envVal(cmd: string, key: string): string | undefined {
  let last: string | undefined;
  for (const m of cmd.matchAll(new RegExp(`(?:^|\\s)${key}=(\\S*)`, "g"))) last = m[1];
  return last;
}

/** Pure: root pids in `ps <env> -o pid=,ppid=,command=` output that carry this seat's stamps. */
export function seatPidsIn(psText: string, key: SeatKey): number[] {
  const hits: { pid: number; ppid: number }[] = [];
  for (const line of psText.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const cmd = m[3];
    if (envVal(cmd, "COTAL_NAME") !== key.name || envVal(cmd, "COTAL_SPACE") !== key.space) continue;
    if (key.uid !== undefined && envVal(cmd, "COTAL_LIFECYCLE_UID") !== key.uid) continue;
    hits.push({ pid: Number(m[1]), ppid: Number(m[2]) });
  }
  const pids = new Set(hits.map((h) => h.pid));
  return hits.filter((h) => !pids.has(h.ppid)).map((h) => h.pid);
}

/** The seat's root pids, from one `ps` of every process with its environment. */
export function seatPids(key: SeatKey): number[] {
  return seatPidsIn(psWithEnv(), key);
}

/** One `ps` of every process with its environment. A `ps` that fails THROWS: "couldn't look" is never "none". */
function psWithEnv(): string {
  return execFileSync("ps", [...PS_ALL_ENV, "-o", "pid=,ppid=,command="], { encoding: "utf8", maxBuffer: 64 << 20 });
}

/** A seat the process table shows under a restart's owners: its name and its root pid(s). */
export type WitnessedSeat = { name: string; pids: number[] };

/** The process trees a restart takes down with the manager: the manager's own pids (a pty seat is its child — the
 *  manager processes themselves are never seats), and the panes of the space's tmux session (`kill-session` ends them;
 *  a pane's process may itself be the seat). */
export type SeatOwners = { managers: readonly number[]; panes: readonly number[] };

/** Pure: the seats of `space` held by `owners` in `ps <env> -o pid=,ppid=,command=` output — every stamped ROOT
 *  (COTAL_NAME + COTAL_SPACE=space, its parent not stamped: its MCP servers and shells inherit the stamps) that is a pane
 *  or descends from an owner. A stamped process outside those trees is no seat of this manager, and reviving it would
 *  START an agent: a dev server an agent left running, reparented to launchd after `paw stop` with the agent's stamps, or
 *  another home's seat of a same-named space (review of PR #171, P0 gap 3). Sorted by name. */
export function seatsUnderIn(psText: string, space: string, owners: SeatOwners): WitnessedSeat[] {
  const procs = new Map<number, { ppid: number; cmd: string }>();
  for (const line of psText.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
    if (m) procs.set(Number(m[1]), { ppid: Number(m[2]), cmd: m[3] });
  }
  const managers = new Set(owners.managers);
  const roots = new Set([...owners.managers, ...owners.panes]);
  const stamped = (pid: number): boolean => {
    const p = procs.get(pid);
    return !!p && !managers.has(pid) && !!envVal(p.cmd, "COTAL_NAME") && envVal(p.cmd, "COTAL_SPACE") === space;
  };
  const owned = (pid: number): boolean => {
    for (let cur = pid, hops = 0; cur > 1 && hops < 64; hops++) {
      if (roots.has(cur)) return true;
      const p = procs.get(cur);
      if (!p) return false;
      cur = p.ppid;
    }
    return false;
  };
  const out = new Map<string, number[]>();
  for (const [pid, p] of procs) {
    if (!stamped(pid) || stamped(p.ppid) || !owned(pid)) continue;
    const name = envVal(p.cmd, "COTAL_NAME")!;
    (out.get(name) ?? out.set(name, []).get(name)!).push(pid);
  }
  return [...out].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([name, pids]) => ({ name, pids }));
}

/** The seats of `space` under `owners`, from one `ps` of every process with its environment — the witness `paw restart`
 *  falls back on when the manager's ps refused (src/lifecycle.ts stopOwnedManager). Throws when `ps` itself fails. */
export function seatsUnder(space: string, owners: SeatOwners): WitnessedSeat[] {
  return seatsUnderIn(psWithEnv(), space, owners);
}

/** Is `pid` a running process (signal 0: exists, and is ours to signal)? */
export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}
