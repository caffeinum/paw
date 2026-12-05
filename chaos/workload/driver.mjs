// The in-container workload + fault driver. It EXECUTES /chaos/out/plan.json (nothing random is drawn here):
// paw CLI calls (as an operator types them), signals to processes paw started, iptables on paw-host, chat
// sessions under a pseudo-terminal, the keeper loop, and the process sampler. Every action is an event.
//   node driver.mjs            (reads /chaos/out/plan.json + /chaos/out/t0.json)
import { spawn, spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { cap, eventWriter, OUT_DIR } from "../lib/events.mjs";
import { descendants, findTarget, sample } from "./proc.mjs";

const MODE = process.argv[2] ?? "run";
const plan = JSON.parse(readFileSync(`${OUT_DIR}/plan.json`, "utf8"));
const t0 = MODE === "setup" ? Date.now() : JSON.parse(readFileSync(`${OUT_DIR}/t0.json`, "utf8")).t0;
const wl = eventWriter("workload.jsonl", "workload");
const fl = eventWriter("faults.jsonl", "fault");
const ps = eventWriter("ps.jsonl", "ps");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const at = (off) => sleep(Math.max(0, t0 + off - Date.now()));
const BASE_ENV = { ...process.env, PAW_SPACE: "alpha", NO_COLOR: "1" };
delete BASE_ENV.COTAL_SPACE;
delete BASE_ENV.COTAL_NAME;
// alpha (the space B8 freezes) dials the broker directly, never through toxiproxy: a SIGSTOPped client's link
// stalls toxiproxy's API (2.12 waits on every link of a proxy to add or remove a toxic), which silently held
// beta's B3 timeout toxic in place for the rest of a run. The broker is the same; only the path differs.
const ALPHA_SERVER = "nats://nats:4222";
function spaceOf(argv, env) {
  const i = argv.indexOf("--space");
  if (i >= 0) return argv[i + 1];
  const hash = argv.map((a) => /^[A-Za-z0-9._-]+#([a-z0-9-]+)$/.exec(a)?.[1]).find(Boolean);
  return hash ?? env.PAW_SPACE;
}

// ── process sampler ─────────────────────────────────────────────────────────────────────────────────────
// + paw-host's own cgroup memory: an OOM kill inside the container is the harness starving paw, never a paw verdict
const mem = eventWriter("mem.jsonl", "mem");
const cgKv = (file) => Object.fromEntries(readFileSync(`/sys/fs/cgroup/${file}`, "utf8").trim().split("\n").map((l) => l.split(" ")).map(([k, v]) => [k, Number(v)]));
const memEvents = () => cgKv("memory.events");
const memCurrent = () => Number(readFileSync("/sys/fs/cgroup/memory.current", "utf8").trim());
/** What pressure looks like when nothing is killed (round 2: anon memory pinned at the cap, 1.2 GiB swapped, 30k major
 *  faults, 600s of CPU throttling — and no OOM): anon vs page cache, swap, major faults, CPU throttling. */
const pressure = () => {
  const st = cgKv("memory.stat");
  const out = { anon: st.anon, file: st.file, pgmajfault: st.pgmajfault, swapCurrent: undefined, cpuThrottledUsec: undefined, cpuNrThrottled: undefined };
  try {
    out.swapCurrent = Number(readFileSync("/sys/fs/cgroup/memory.swap.current", "utf8").trim());
  } catch {
    /* no swap accounting on this kernel: left undefined, never a made-up 0 */
  }
  try {
    const cpu = cgKv("cpu.stat");
    out.cpuThrottledUsec = cpu.throttled_usec;
    out.cpuNrThrottled = cpu.nr_throttled;
  } catch {
    /* no cpu controller: left undefined */
  }
  return out;
};
/** When each space's mailbox was last in the process table (a planned kill that finds none asks what ended it). */
const mailboxSeenAt = new Map();
let sampling = true;
(async () => {
  let n = 0;
  let lastOom;
  while (sampling) {
    try {
      const procs = sample().procs;
      ps("ps.sample", { procs });
      for (const p of procs) if (p.role === "mailbox" && p.space) mailboxSeenAt.set(p.space, Date.now());
    } catch (e) {
      ps("ps.error", { error: e.message });
    }
    try {
      const ev = memEvents();
      if (lastOom === undefined || ev.oom_kill !== lastOom || n % 5 === 0) mem("mem.sample", { events: ev, current: memCurrent(), ...pressure() });
      lastOom = ev.oom_kill;
    } catch (e) {
      if (n === 0) mem("mem.error", { error: e.message });
    }
    n++;
    await sleep(2000);
  }
})();

// ── CLI ─────────────────────────────────────────────────────────────────────────────────────────────────
const sems = { b1: { max: 4, n: 0, q: [] } };
async function acquire(lane) {
  const s = sems[lane];
  if (!s) return () => {};
  if (s.n >= s.max) await new Promise((r) => s.q.push(r));
  s.n++;
  return () => {
    s.n--;
    s.q.shift()?.();
  };
}

const running = new Map(); // step id → child
/** Every `paw restart`/`stop`/`down` run: one may end a SIGSTOPped mailbox, which is the verb's to do. */
const fleetRuns = []; // { cid, space, start, end? }
// every plan field of a step rides on its cli.start event (the oracles key on them), minus the mechanics
const MECHANICS = new Set(["id", "at", "kind", "argv", "env", "stdin", "timeoutMs", "action", "cid", "lane", "behaviour", "intent", "target", "nonce", "nonceFromArgv"]);
const meta = (step) => Object.fromEntries(Object.entries(step).filter(([k, v]) => !MECHANICS.has(k) && v !== undefined));
function cli(step) {
  return new Promise(async (resolve) => {
    const release = await acquire(step.lane);
    // a step its lane queued into a quiet window (where a revived mailbox would spoil B2's dead-mailbox window)
    // waits it out, as the plan keeps every unqueued step out of it
    const quietNow = () => (plan.quiet ?? []).find((q) => Date.now() - t0 >= q.from && Date.now() - t0 < q.until);
    for (let q; !step.forced && (q = quietNow()); ) await at(q.until);
    const env = { ...BASE_ENV, ...(step.env ?? {}) };
    if (spaceOf(step.argv, env) === "alpha") env.PAW_SERVER = ALPHA_SERVER;
    const t = Date.now();
    const cid = step.cid ?? step.id;
    wl("cli.start", { cid, step: step.id, behaviour: step.behaviour, lane: step.lane, argv: step.argv, env: { PAW_SPACE: env.PAW_SPACE, PAW_HOME: env.PAW_HOME }, intent: step.intent, target: step.target ?? null, nonce: step.nonce ?? (step.nonceFromArgv !== undefined ? /\b(n[0-9a-z]{6,})\b/.exec(step.argv[step.nonceFromArgv])?.[1] : undefined) ?? null, queuedMs: t - (t0 + step.at), stdin: step.stdin ?? null, ...meta(step) });
    if (step.action) wl("action.begin", { aid: cid, ...step.action, step: step.id });
    const p = spawn("paw", step.argv, { env, cwd: "/", stdio: ["pipe", "pipe", "pipe"] });
    running.set(cid, p);
    const fleetRun = ["restart", "stop", "down"].includes(step.argv[0]) ? { cid, space: spaceOf(step.argv, env), start: t } : undefined;
    if (fleetRun) fleetRuns.push(fleetRun);
    p.on("exit", () => fleetRun && (fleetRun.end = Date.now()));
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    p.stdin.on("error", () => {});
    if (step.stdin !== undefined) p.stdin.end(step.stdin);
    else p.stdin.end();
    let killed = null;
    const timer = setTimeout(() => {
      killed = "timeout";
      p.kill("SIGKILL");
    }, step.timeoutMs ?? 5 * 60_000);
    const early = step.killAfterMs
      ? setTimeout(() => {
          killed = "planned";
          wl("cli.kill", { cid, step: step.id, pid: p.pid });
          p.kill("SIGKILL");
        }, step.killAfterMs)
      : null;
    p.on("close", (code, sig) => {
      clearTimeout(timer);
      if (early) clearTimeout(early);
      running.delete(cid);
      release();
      wl("cli.end", { cid, step: step.id, behaviour: step.behaviour, exit: code, signal: sig, killed, ms: Date.now() - t, stdout: cap(out), stderr: cap(err) });
      if (step.action) wl("action.end", { aid: cid, ...step.action, step: step.id });
      resolve({ code, out, err });
    });
  });
}

// ── signals / network ───────────────────────────────────────────────────────────────────────────────────
const stoppedBy = new Map(); // fault id → the pids its SIGSTOP froze: SIGCONT resumes exactly those
const lastMailboxKill = new Map(); // space → the last planned mailbox SIGKILL that hit one: { fid, at }
const stoppedAtOf = new Map(); // fault id → when its SIGSTOP landed
function signal(step) {
  const { pids, all } = findTarget(step.target);
  let targets = step.target.proc === "stub" && (step.sig === "SIGSTOP" || step.sig === "SIGCONT") ? pids.flatMap((p) => [p, ...descendants(all, p)]) : pids;
  if (step.sig === "SIGSTOP" && step.fault?.fid) stoppedBy.set(step.fault.fid, targets), stoppedAtOf.set(step.fault.fid, Date.now());
  if (step.sig === "SIGCONT" && step.fault?.fid && stoppedBy.has(step.fault.fid)) targets = stoppedBy.get(step.fault.fid);
  if (step.action) wl("action.begin", { aid: step.id, ...step.action, step: step.id });
  const done = [];
  for (const pid of targets) {
    try {
      process.kill(pid, step.sig);
      done.push(pid);
    } catch (e) {
      wl("signal.error", { step: step.id, pid, error: e.message });
    }
  }
  wl("signal", { step: step.id, sig: step.sig, target: step.target, pids: done });
  // A SIGSTOPped MAILBOX that a `paw restart`/`stop` of its space ended while it was stopped: the verb may end it
  // (B6), so the resume found nothing to resume — the fault ended early, not a harness break. (A restart that waits
  // out a broker blip now runs into a lane's mailbox-stop window, seeds 123/1010885373, 2026-12-05.)
  if (!done.length && step.sig === "SIGCONT" && step.target.proc === "mailbox" && step.fault?.fid && stoppedBy.has(step.fault.fid)) {
    const stoppedAt = stoppedAtOf.get(step.fault.fid);
    const by = fleetRuns.find((r) => r.space === step.target.space && r.start <= Date.now() && (r.end === undefined || r.end >= stoppedAt));
    if (by) {
      wl("fault.target-ended", { fid: step.fault.fid, target: step.target, pids: stoppedBy.get(step.fault.fid), by: by.cid });
      fl("fault.end", { fid: step.fault.fid, fault: step.fault.fault, target: step.fault.target, params: { sig: step.sig, pids: [], endedBy: by.cid }, behaviour: step.behaviour });
      if (step.action) wl("action.end", { aid: step.id, ...step.action, step: step.id });
      return;
    }
  }
  // A planned mailbox KILL that finds no mailbox: something already ended it and nothing has revived it since — the
  // lane's previous kill (no paw verb ran to restart it: round 2's s123, killed at 905s and still gone at 975s while the
  // burst restarts held the lock), or a restart/stop of its space. The space is in the state the fault wanted; said as
  // such, with what ended it, instead of failing the run. An end nothing explains stays a harness error.
  if (!done.length && step.sig === "SIGKILL" && step.target.proc === "mailbox" && step.fault?.fid) {
    const seen = mailboxSeenAt.get(step.target.space) ?? 0;
    const prior = lastMailboxKill.get(step.target.space);
    const run = fleetRuns.find((r) => r.space === step.target.space && (r.end === undefined || r.end >= seen));
    const endedBy = prior && prior.at >= seen - 3000 ? prior.fid : run?.cid;
    if (endedBy) {
      wl("fault.target-gone", { fid: step.fault.fid, target: step.target, endedBy, mailboxSeenAt: seen });
      fl("fault.begin", { fid: step.fault.fid, fault: step.fault.fault, target: step.fault.target, params: { sig: step.sig, pids: [], gone: true, endedBy }, behaviour: step.behaviour, until: step.fault.until === undefined ? undefined : t0 + step.fault.until });
      if (step.action) wl("action.end", { aid: step.id, ...step.action, step: step.id });
      return;
    }
  }
  if (done.length && step.sig === "SIGKILL" && step.target.proc === "mailbox" && step.fault?.fid) lastMailboxKill.set(step.target.space, { fid: step.fault.fid, at: Date.now() });
  // a planned signal that hit nothing is a fault that never happened: the run's premise broke (proc.mjs role() no
  // longer recognises the process, or it wasn't there) — a harness error, never a silently "applied" fault
  if (!done.length) fl("fault.error", { fid: step.fault?.fid ?? step.id, error: `${step.sig} to ${JSON.stringify(step.target)} matched no process (proc.mjs role() blind, or the target wasn't running)` });
  if (step.fault) fl(step.fault.end ? "fault.end" : "fault.begin", { fid: step.fault.fid, fault: step.fault.fault, target: step.fault.target, params: { sig: step.sig, pids: done }, behaviour: step.behaviour, until: step.fault.until === undefined ? undefined : t0 + step.fault.until });
  if (step.action) wl("action.end", { aid: step.id, ...step.action, step: step.id });
}

const toxiIp = () => spawnSync("getent", ["hosts", "toxiproxy"], { encoding: "utf8" }).stdout.split(/\s+/)[0];
const seatOf = (pid) => {
  try {
    const e = readFileSync(`/proc/${pid}/environ`, "utf8");
    return { name: /(?:^|\0)COTAL_NAME=([^\0]*)/.exec(e)?.[1] ?? null, space: /(?:^|\0)COTAL_SPACE=([^\0]*)/.exec(e)?.[1] ?? null };
  } catch {
    return { name: null, space: null };
  }
};
/** Every established paw-host → toxiproxy TCP flow: local port + owning process (`ss`, as an operator reads it). */
function flowsTo(ip) {
  const r = spawnSync("ss", ["-tnpH", "state", "established", "dst", ip], { encoding: "utf8" });
  const flows = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^\s*\d+\s+(\d+)\s+\S+:(\d+)\s+\S+.*?pid=(\d+)/.exec(line);
    if (m) flows.push({ sport: Number(m[2]), pid: Number(m[3]), sendQ: Number(m[1]), ...seatOf(Number(m[3])) });
  }
  return flows;
}
const iptablesRun = (step, args) => {
  const r = spawnSync("iptables", args, { encoding: "utf8" });
  if (r.status !== 0) wl("iptables.error", { step: step.id, args, stderr: r.stderr });
};
// A silent black hole on the path to the broker, as a NAT that lost its state makes one: while it lasts every packet
// paw-host ⇄ toxiproxy is dropped (no RST); when it "heals", NEW dials get through again, but the established flows of
// the processes named by `pin` (the canary seats' links) stay dropped for good (the router forgot them). Those come
// back only by a redial — a stale link that waits on its old flow never does.
// What toxiproxy sends down a pinned flow is answered with a RST to toxiproxy (REJECT on INPUT; the seat's own socket
// sees nothing — its outbound stays DROPped, so its link is as silent as before): a DROP there left toxiproxy's writer
// to that flow blocked until the kernel's retransmission timeout (~15.5 min), and toxiproxy can't remove a toxic while
// a link's writer is blocked, so B5's timeout toxic stayed on the broker path for the rest of the run (CI run
// 47051004056: every beta daemon down from +737s, every behaviour `harness-blind`). The pinned OUTPUT DROP spares RST
// segments, or it would swallow REJECT's own RST (it leaves with the pinned source port; CI run 47059538086). A seat
// sends a RST only when it aborts that socket — it has given the flow up by then, so its view is unchanged.
// A pinned flow's rules match its local PORT, not the flow: once the seat's socket is gone the kernel hands that port to
// the next dial, whose SYN they would black-hole too (seed 123 round 5: `paw inbox` at +550s drew c2's old port 41084 and
// read "mesh unreachable" after 5s with no fault on the path). A router that forgot a flow passes a new one, so a pinned
// port's rules are lifted as soon as its owner no longer holds a socket on it (`unpinWhenGone`, from the heal on).
const pinnedRules = [];
const pinRules = (ip, sport) => [
  ["OUTPUT", "-p", "tcp", "-d", ip, "--sport", String(sport), "--tcp-flags", "RST", "NONE", "-j", "DROP"],
  ["INPUT", "-p", "tcp", "-s", ip, "--dport", String(sport), "-j", "REJECT", "--reject-with", "tcp-reset"],
];
const holds = (ip, f) => {
  const r = spawnSync("ss", ["-tanpH", "dst", ip, "sport", "=", `:${f.sport}`], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`chaos: ss failed reading port ${f.sport}: ${r.stderr}`);
  return r.stdout.split("\n").some((l) => l.includes(`pid=${f.pid},`));
};
async function unpinWhenGone(step, ip) {
  const healedAt = Date.now();
  while (pinnedRules.length && Date.now() < t0 + plan.endAt) {
    for (const f of [...pinnedRules]) {
      if (holds(ip, f)) continue;
      for (const rule of pinRules(ip, f.sport)) iptablesRun(step, ["-D", ...rule]);
      pinnedRules.splice(pinnedRules.indexOf(f), 1);
      wl("iptables.unpin", { step: step.id, sport: f.sport, pid: f.pid, name: f.name, afterHealMs: Date.now() - healedAt });
    }
    await sleep(250);
  }
}
function iptables(step) {
  const ip = toxiIp();
  if (!ip) throw new Error("chaos: can't resolve toxiproxy");
  const blanket = [
    ["OUTPUT", "-d", ip],
    ["INPUT", "-s", ip],
  ];
  if (step.op === "drop") {
    const pinned = flowsTo(ip).filter((f) => f.space === "beta" && (step.pin ?? []).includes(f.name));
    for (const f of pinned) {
      for (const rule of pinRules(ip, f.sport)) iptablesRun(step, ["-I", ...rule]);
      pinnedRules.push(f);
    }
    for (const [chain, dir, addr] of blanket) iptablesRun(step, ["-I", chain, dir, addr, "-j", "DROP"]);
    fl("fault.begin", { fid: step.fault.fid, fault: "iptables-drop", target: `paw-host→toxiproxy ${ip}`, params: { pinned }, behaviour: step.behaviour, until: step.fault.until === undefined ? undefined : t0 + step.fault.until });
  } else {
    for (const [chain, dir, addr] of blanket) iptablesRun(step, ["-D", chain, dir, addr, "-j", "DROP"]);
    fl("fault.end", { fid: step.fault.fid, fault: "iptables-drop", behaviour: step.behaviour });
    return unpinWhenGone(step, ip);
  }
}

// A dm's own link to the broker dies under its publish, as on a Wi-Fi roam or a NAT reset: every outbound segment that
// carries this dm's text (its nonce) is black-holed, so the publish never reaches the broker and the stream behind it
// stalls (Send-Q stays up), while what the broker sends still arrives. `resetAfterMs` after the publish got stuck, the
// stuck socket is killed (`ss -K`, the RST a roaming client sees — the dm's own redial follows) and only then is the
// black hole lifted, so a stuck copy can never slip through late: the text reaches the broker only if paw sends it again.
async function linkCut(step) {
  const ip = toxiIp();
  if (!ip) throw new Error("chaos: can't resolve toxiproxy");
  const rule = ["OUTPUT", "-p", "tcp", "-d", ip, "-m", "string", "--string", step.nonce, "--algo", "bm", "-j", "DROP"];
  iptablesRun(step, ["-I", ...rule]);
  const stuck = new Map(); // local port → pid, of the dm's flows with unsent bytes
  const deadline = Date.now() + 90_000;
  let since;
  while (Date.now() < deadline && (since === undefined || Date.now() < since + step.resetAfterMs)) {
    const p = running.get(step.dmStep);
    if (p) {
      const { all } = sample();
      const tree = new Set([p.pid, ...descendants(all, p.pid)]);
      for (const f of flowsTo(ip)) if (tree.has(f.pid) && f.sendQ > 0 && !stuck.has(f.sport)) stuck.set(f.sport, f.pid);
    }
    if (since === undefined && stuck.size) {
      since = Date.now();
      fl("fault.begin", { fid: step.fid, fault: "link-cut", behaviour: step.behaviour, target: `paw dm → toxiproxy, local port ${[...stuck.keys()].join(",")}`, params: { dmStep: step.dmStep, nonce: step.nonce, stuck: Object.fromEntries(stuck) }, until: since + step.resetAfterMs });
    }
    if (!p && since === undefined) break;
    await sleep(250);
  }
  const killed = [...stuck.keys()].map((sport) => spawnSync("ss", ["-K", "dst", ip, "sport", "=", `:${sport}`], { encoding: "utf8" }).status === 0);
  iptablesRun(step, ["-D", ...rule]);
  if (since === undefined) return wl("link-cut.miss", { step: step.id, dmStep: step.dmStep, why: "the dm's publish never met the black hole" });
  fl("fault.end", { fid: step.fid, fault: "link-cut", behaviour: step.behaviour, params: { killed: killed.every(Boolean), sports: [...stuck.keys()] } });
}

function ssSample(step) {
  const ip = toxiIp();
  const r = spawnSync("ss", ["-tnpH", "dst", ip], { encoding: "utf8" });
  const socks = [];
  for (const line of r.stdout.split("\n")) {
    const m = /^\S+\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+).*pid=(\d+)/.exec(line);
    if (!m) continue;
    const pid = Number(m[5]);
    let name = null;
    let space = null;
    try {
      const e = readFileSync(`/proc/${pid}/environ`, "utf8");
      name = /(?:^|\0)COTAL_NAME=([^\0]*)/.exec(e)?.[1] ?? null;
      space = /(?:^|\0)COTAL_SPACE=([^\0]*)/.exec(e)?.[1] ?? null;
    } catch {}
    socks.push({ recvq: Number(m[1]), sendq: Number(m[2]), local: m[3], peer: m[4], pid, name, space });
  }
  wl("net.sendq", { step: step.id, socks });
}

// ── chat under a pseudo-terminal ────────────────────────────────────────────────────────────────────────
const pty = createRequire("/app/package.json")("@lydell/node-pty");
const ANSI = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]|[\x00-\x08\x0b-\x1f\x7f]/g;
async function chat(step) {
  const env = { ...BASE_ENV, TERM: "xterm-256color" };
  const t = Date.now();
  wl("chat.start", { session: step.session, target: step.target, space: step.space });
  const p = pty.spawn("paw", ["chat", `@${step.target}`, "--space", step.space], { name: "xterm-256color", cols: 120, rows: 40, cwd: "/", env });
  let raw = "";
  let seenNotSent = 0;
  let coin = step.seed;
  const flip = () => ((coin = (coin * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff) < step.retryP;
  let screenAt = 0;
  const flushScreen = () => {
    if (raw.length === screenAt) return;
    wl("pty.screen", { session: step.session, text: cap(raw.slice(screenAt).replace(ANSI, "")) });
    screenAt = raw.length;
  };
  p.onData((d) => {
    raw += d;
    const text = raw.replace(ANSI, "");
    const n = (text.match(/✕ not sent/g) ?? []).length;
    if (n > seenNotSent) {
      seenNotSent = n;
      if (flip()) {
        // The screen that said `✕ not sent` is logged BEFORE the retry it caused: the 1s sampler logged it after,
        // and B3 rule 2 (a verdict, then /retry) read a retried line as reordered (seed 4242, 2026-12-05).
        flushScreen();
        wl("chat.retry", { session: step.session });
        p.write("/retry\r");
      }
    }
  });
  let exited = null;
  p.onExit(({ exitCode, signal }) => (exited = { exitCode, signal, t: Date.now() }));
  const flush = setInterval(flushScreen, 1000);
  for (const l of step.lines) {
    if (!l.early) await sleep(Math.max(0, t + l.dt - Date.now()));
    if (exited) break;
    wl("chat.type", { session: step.session, line: l.text, nonce: /\b(n[0-9a-z]{6,})\b/.exec(l.text)?.[1], early: !!l.early });
    p.write(`${l.text}\r`);
  }
  await sleep(Math.max(0, t + step.quitAt - Date.now()));
  const quitAt = Date.now();
  wl("chat.quit", { session: step.session });
  if (!exited) p.write("/quit\r");
  for (let i = 0; i < 300 && !exited; i++) await sleep(100);
  if (!exited) {
    p.kill("SIGKILL");
    await sleep(500);
  }
  clearInterval(flush);
  wl("pty.screen", { session: step.session, text: cap(raw.slice(screenAt).replace(ANSI, "")) });
  wl("chat.end", { session: step.session, exit: exited?.exitCode ?? null, signal: exited?.signal ?? null, quitMs: exited ? exited.t - quitAt : null, transcript: cap(raw.replace(ANSI, "")) });
}

// ── keeper loop: `paw global` back to back, 30s gap (launchd StartInterval semantics) ───────────────────
let keeperOn = true;
let keeperN = 0;
const keeperTick = (extra = {}) =>
  cli({ id: `k${keeperN++}`, at: Date.now() - t0, lane: "keeper", behaviour: "keeper", argv: ["global", "--space", plan.keeper.space], intent: "keeper-tick", action: { intent: "wake", space: plan.keeper.space, agent: "global" }, timeoutMs: 20 * 60_000, ...extra });
if (MODE === "setup") await setup();
(async () => {
  while (keeperOn && Date.now() < t0 + plan.endAt) {
    const off = Date.now() - t0;
    const pause = (plan.keeper.pauses ?? []).find((p) => off >= p.from && off < p.until);
    if (pause) {
      // A tick running at `from` is never cut short (launchd starts no tick, it doesn't kill one), so the pause
      // can begin late; it still lasts its planned length from when it began — B10's liveness needs the full gap.
      const fid = `keeper-pause-${pause.from}`;
      const until = Math.max(pause.until, off + (pause.until - pause.from));
      if (pause.fault) fl("fault.begin", { fid, fault: "keeper-pause", target: "keeper loop", params: {}, behaviour: pause.behaviour, until: t0 + until });
      await at(until);
      if (pause.fault) fl("fault.end", { fid, fault: "keeper-pause" });
      continue;
    }
    await keeperTick();
    // the gap ends early at a planned pause — or at once for one already due (the tick ran across its start)
    const now = Date.now() - t0;
    const next = (plan.keeper.pauses ?? []).filter((p) => p.until > now).map((p) => p.from).sort((a, b) => a - b)[0];
    await sleep(Math.min(plan.keeper.gapMs, next === undefined ? Infinity : Math.max(0, next - now)));
  }
})();

// ── the plan ────────────────────────────────────────────────────────────────────────────────────────────
wl("phase", { name: "driver", t0, endAt: t0 + plan.endAt });
const inflight = [];
// steps of one group (`pair` / `markGroup`) run back to back: a step naming `after` starts when the group's
// previous step has ENDED (two reads "back to back", never overlapping)
const groupTail = new Map();
for (const step of plan.steps) {
  await at(step.at);
  const group = step.pair ?? step.markGroup;
  const prev = step.after && group ? groupTail.get(group) : undefined;
  const run = async () => {
    if (prev) await prev;
    switch (step.kind) {
      case "cli":
        return cli(step);
      case "signal":
        return signal(step);
      case "iptables":
        return iptables(step);
      case "ss":
        return ssSample(step);
      case "link-cut":
        return linkCut(step);
      case "chat":
        return chat(step);
      case "note":
        return wl("note", { step: step.id, behaviour: step.behaviour, note: step.note, target: step.target });
      case "keeper-burst":
        wl("keeper.burst", { step: step.id });
        return Promise.all([keeperTick({ cid: `${step.id}-a` }), keeperTick({ cid: `${step.id}-b` })]);
      case "keeper-kill": {
        const cid = `${step.id}-k`;
        return keeperTick({ cid, killAfterMs: step.afterMs });
      }
      default:
        throw new Error(`chaos driver: unknown step kind ${step.kind}`);
    }
  };
  const p = run().catch((e) => wl("step.error", { step: step.id, error: String(e?.stack ?? e).slice(0, 2000) }));
  if (group) groupTail.set(group, p);
  inflight.push(p);
}
await at(plan.endAt);
keeperOn = false;
wl("phase", { name: "driver-end" });
await Promise.race([Promise.all(inflight), sleep(30_000)]);
for (const [cid, p] of running) {
  wl("cli.abandon", { cid });
  p.kill("SIGKILL");
}
sampling = false;
await sleep(2500);
process.exit(0);

async function setup() {
  wl("phase", { name: "setup" });
  const sh = (cmd) => spawnSync("sh", ["-c", cmd], { encoding: "utf8" });
  let n = 0;
  // every setup verb runs with PAW_SPACE = the space it names: named-space routing is judged by B9's own verbs, never
  // by setup (a routing regression must turn B9 red, not abort the whole run before the chaos window)
  const run = (argv, extra = {}) => cli({ id: `setup${n++}`, at: Date.now() - t0, lane: "setup", behaviour: "setup", argv, intent: "setup", timeoutMs: 5 * 60_000, env: { PAW_SPACE: spaceOf(argv, BASE_ENV) }, ...extra });
  const must = async (argv, extra) => {
    for (let i = 1; ; i++) {
      const r = await run(argv, extra);
      if (r.code === 0) return r;
      if (i >= 3) throw new Error(`chaos setup: \`paw ${argv.join(" ")}\` failed ${i}x: ${r.err.trim().slice(-600)}`);
      await sleep(3000);
    }
  };
  const agents = Object.entries(plan.setup.spaces).flatMap(([space, names]) => names.map((name) => [space, name]));
  for (const [space, name] of agents) sh(`mkdir -p /work/${space}/${name}`);
  // the fleet, three at a time (one manager per space is booted by the first verb that needs it)
  const queue = [...agents];
  const firstOf = new Set();
  const ordered = [];
  for (const [space, name] of queue) if (!firstOf.has(space)) { firstOf.add(space); ordered.unshift([space, name]); } else ordered.push([space, name]);
  for (const [space, name] of ordered.slice(0, 2)) await must(["open", `/work/${space}/${name}`, "--no-attach", "--space", space]);
  const rest = ordered.slice(2);
  await Promise.all([0, 1, 2].map(async (k) => {
    for (let i = k; i < rest.length; i += 3) await must(["open", `/work/${rest[i][0]}/${rest[i][1]}`, "--no-attach", "--space", rest[i][0]]);
  }));
  // opt-in hibernation where the plan sleeps agents (s8 now, the wake pool later)
  for (const name of ["s3", "s4", "s5", "s6", "s8"]) if (plan.setup.spaces.beta.includes(name)) await must(["sleep", name, "--after", "60m", "--space", "beta"]);
  for (const [space, name] of plan.setup.stopped) await must(["stop", name, "--space", space], { action: { intent: "stop", space, agent: name } });
  for (const [space, name] of plan.setup.asleep) await must(["sleep", name, "--now", "--force", "--space", space], { action: { intent: "sleep", space, agent: name } });
  await must(["global", "--space", plan.keeper.space], { timeoutMs: 10 * 60_000 });
  wl("phase", { name: "setup-done" });
  sampling = false;
  await sleep(2500);
  process.exit(0);
}
