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
let sampling = true;
(async () => {
  while (sampling) {
    try {
      ps("ps.sample", { procs: sample().procs });
    } catch (e) {
      ps("ps.error", { error: e.message });
    }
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
// every plan field of a step rides on its cli.start event (the oracles key on them), minus the mechanics
const MECHANICS = new Set(["id", "at", "kind", "argv", "env", "stdin", "timeoutMs", "action", "cid", "lane", "behaviour", "intent", "target", "nonce", "nonceFromArgv"]);
const meta = (step) => Object.fromEntries(Object.entries(step).filter(([k, v]) => !MECHANICS.has(k) && v !== undefined));
function cli(step) {
  return new Promise(async (resolve) => {
    const release = await acquire(step.lane);
    const env = { ...BASE_ENV, ...(step.env ?? {}) };
    if (spaceOf(step.argv, env) === "alpha") env.PAW_SERVER = ALPHA_SERVER;
    const t = Date.now();
    const cid = step.cid ?? step.id;
    wl("cli.start", { cid, step: step.id, behaviour: step.behaviour, lane: step.lane, argv: step.argv, env: { PAW_SPACE: env.PAW_SPACE, PAW_HOME: env.PAW_HOME }, intent: step.intent, target: step.target ?? null, nonce: step.nonce ?? (step.nonceFromArgv !== undefined ? /\b(n[0-9a-z]{6,})\b/.exec(step.argv[step.nonceFromArgv])?.[1] : undefined) ?? null, queuedMs: t - (t0 + step.at), stdin: step.stdin ?? null, ...meta(step) });
    if (step.action) wl("action.begin", { aid: cid, ...step.action, step: step.id });
    const p = spawn("paw", step.argv, { env, cwd: "/", stdio: ["pipe", "pipe", "pipe"] });
    running.set(cid, p);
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
function signal(step) {
  const { pids, all } = findTarget(step.target);
  let targets = step.target.proc === "stub" && (step.sig === "SIGSTOP" || step.sig === "SIGCONT") ? pids.flatMap((p) => [p, ...descendants(all, p)]) : pids;
  if (step.sig === "SIGSTOP" && step.fault?.fid) stoppedBy.set(step.fault.fid, targets);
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
  if (step.fault) fl(step.fault.end ? "fault.end" : "fault.begin", { fid: step.fault.fid, fault: step.fault.fault, target: step.fault.target, params: { sig: step.sig, pids: done }, behaviour: step.behaviour, until: step.fault.until === undefined ? undefined : t0 + step.fault.until });
  if (step.action) wl("action.end", { aid: step.id, ...step.action, step: step.id });
}

const toxiIp = () => spawnSync("getent", ["hosts", "toxiproxy"], { encoding: "utf8" }).stdout.split(/\s+/)[0];
function iptables(step) {
  const ip = toxiIp();
  if (!ip) throw new Error("chaos: can't resolve toxiproxy");
  const rules = [
    ["OUTPUT", "-d", ip],
    ["INPUT", "-s", ip],
  ];
  for (const [chain, dir, addr] of rules) {
    const args = step.op === "drop" ? ["-I", chain, dir, addr, "-j", "DROP"] : ["-D", chain, dir, addr, "-j", "DROP"];
    const r = spawnSync("iptables", args, { encoding: "utf8" });
    if (r.status !== 0) wl("iptables.error", { step: step.id, args, stderr: r.stderr });
  }
  fl(step.op === "drop" ? "fault.begin" : "fault.end", { fid: step.fault.fid, fault: "iptables-drop", target: `paw-host→toxiproxy ${ip}`, params: {}, behaviour: step.behaviour, until: step.fault.until === undefined ? undefined : t0 + step.fault.until });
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
  p.onData((d) => {
    raw += d;
    const text = raw.replace(ANSI, "");
    const n = (text.match(/✕ not sent/g) ?? []).length;
    if (n > seenNotSent) {
      seenNotSent = n;
      if (flip()) {
        wl("chat.retry", { session: step.session });
        p.write("/retry\r");
      }
    }
  });
  let exited = null;
  p.onExit(({ exitCode, signal }) => (exited = { exitCode, signal, t: Date.now() }));
  const flush = setInterval(() => {
    if (raw.length !== screenAt) {
      wl("pty.screen", { session: step.session, text: cap(raw.slice(screenAt).replace(ANSI, "")) });
      screenAt = raw.length;
    }
  }, 1000);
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
      const fid = `keeper-pause-${pause.from}`;
      if (pause.fault) fl("fault.begin", { fid, fault: "keeper-pause", target: "keeper loop", params: {}, behaviour: pause.behaviour, until: t0 + pause.until });
      await at(pause.until);
      if (pause.fault) fl("fault.end", { fid, fault: "keeper-pause" });
      continue;
    }
    await keeperTick();
    await sleep(plan.keeper.gapMs);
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
  const run = (argv, extra = {}) => cli({ id: `setup${n++}`, at: Date.now() - t0, lane: "setup", behaviour: "setup", argv, intent: "setup", timeoutMs: 5 * 60_000, ...extra });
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
