// The process table inside paw-host, read the way an operator would: `ps` + /proc/<pid>/environ.
// The ONE sanctioned coupling to how daemons are launched is the loose argv regex in `role()` below.
import { readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const env = (pid) => {
  try {
    const out = {};
    for (const kv of readFileSync(`/proc/${pid}/environ`, "utf8").split("\0")) {
      const i = kv.indexOf("=");
      if (i > 0) {
        const k = kv.slice(0, i);
        if (k === "COTAL_SPACE" || k === "COTAL_NAME" || k === "PAW_HOME" || k === "PAW_SPACE") out[k] = kv.slice(i + 1);
      }
    }
    return out;
  } catch {
    return {};
  }
};

/** Every process: pid, ppid, start (clock ticks since boot, stable per incarnation), stat, argv. */
export function processes() {
  const r = spawnSync("ps", ["-eo", "pid=,ppid=,stat=,args="], { encoding: "utf8", maxBuffer: 16 << 20 });
  const rows = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    let start;
    try {
      start = Number(readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[19]);
    } catch {
      continue;
    }
    rows.push({ pid, ppid: Number(m[2]), stat: m[3], start, argv: m[4] });
  }
  return rows;
}

/** What a process is, from its argv (loose on purpose) and, for seats, its COTAL_* env. */
export function role(p) {
  const a = p.argv;
  let m;
  if (/^claude\b/.test(a) && /chaos\/stub\/claude\.mjs/.test(a)) return { role: "stub" };
  // a daemon is a node/tsx/bun process: paw's own `pgrep -f "cotald\.ts supervise --space beta --server|…"` names the
  // same words and once read as a manager for space "beta(" (CI run 47070884803, B8 + B9 false positives)
  const runtime = /^(?:\S*\/)?(?:node|tsx|bun)\s/.test(a);
  if (runtime && (m = /\bcotald(?:\.ts|\.js)?\b.*\bsupervise\b.*--space[ =](\S+)/.exec(a))) return { role: "manager", space: m[1] };
  if (runtime && (m = /\bpaw(?:\.ts|\.mjs)?\b\s+mailbox\b.*--space[ =](\S+)/.exec(a))) return { role: "mailbox", space: m[1], home: /--home[ =](\S+)/.exec(a)?.[1] ?? null };
  if (/connector-claude-code\/dist\/mcp\.cjs/.test(a)) return { role: "mcp" };
  if ((m = /\/app\/bin\/paw\.mjs\s+(\S+)/.exec(a)) || (m = /\bbin\/paw\.ts\s+(\S+)/.exec(a))) return { role: "cli", verb: m[1] };
  return null;
}

/** The sample the oracles read: only the processes paw and the suite care about. */
export function sample() {
  const all = processes();
  const procs = [];
  for (const p of all) {
    const r = role(p);
    if (!r) continue;
    const row = { pid: p.pid, ppid: p.ppid, start: p.start, stat: p.stat, argv: p.argv.slice(0, 300), ...r };
    if (r.role === "stub" || r.role === "mcp" || r.role === "mailbox" || r.role === "cli") Object.assign(row, env(p.pid));
    procs.push(row);
  }
  return { procs, all };
}

export function descendants(all, pid) {
  const out = [];
  const kids = (p) => all.filter((x) => x.ppid === p);
  const walk = (p) => {
    for (const k of kids(p)) {
      out.push(k.pid);
      walk(k.pid);
    }
  };
  walk(pid);
  return out;
}

/** Pids for a plan target {proc: manager|mailbox|stub, space, name}. */
export function findTarget(target, home = "/p") {
  const { procs, all } = sample();
  if (target.proc === "manager") return { pids: procs.filter((p) => p.role === "manager" && p.space === target.space).map((p) => p.pid), all };
  if (target.proc === "mailbox") return { pids: procs.filter((p) => p.role === "mailbox" && p.space === target.space && (p.home ?? p.PAW_HOME ?? home) === home).map((p) => p.pid), all };
  if (target.proc === "stub") return { pids: procs.filter((p) => p.role === "stub" && p.COTAL_SPACE === target.space && p.COTAL_NAME === target.name).map((p) => p.pid), all };
  throw new Error(`chaos: unknown signal target ${JSON.stringify(target)}`);
}
