#!/usr/bin/env node
// One command for the whole chaos run:
//   node chaos/run.mjs [--seed N] [--duration 30m | --minutes 5] [--only B1,B4] [--profile ci|local]
//                      [--plan out/plan.json [--force-code]] [--out <dir>] [--no-build] [--keep] [--rerun-on-fail]
// Seeds a plan (or re-executes a saved one), brings the compose stack up under a unique project name, sets up
// the fleet, runs the workload + faults, collects the event log and artifacts, runs the oracles, prints a
// PASS/FAIL table and exits non-zero on any fail or vacuous verdict. Always tears the stack down
// (`docker compose down -v --remove-orphans`) unless --keep.
// A plan replays the PLAN, not the code: plan.json records what ran it (`provenance`: git sha, dirty flag, cotal
// version, image ids), and `--plan` refuses to re-execute it against other code unless --force-code.
import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { makePlan, parseDuration } from "./plan.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2).filter((a) => a !== "--");
const flag = (name) => {
  const i = args.indexOf(name);
  if (i === -1) return undefined;
  const v = args[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`chaos: ${name} needs a value`);
  return v;
};
const has = (name) => args.includes(name);
const known = new Set(["--seed", "--duration", "--minutes", "--only", "--profile", "--plan", "--out", "--no-build", "--keep", "--rerun-on-fail", "--check-only", "--force-code"]);
for (const a of args) if (a.startsWith("--") && !known.has(a)) throw new Error(`chaos: unknown flag ${a}`);

const OUT = resolve(flag("--out") ?? join(HERE, "out"));

if (has("--check-only")) {
  const { check } = await import("./check.mjs");
  const r = check(OUT);
  process.exit(r.ok ? 0 : 1);
}

let plan;
if (flag("--plan")) {
  plan = JSON.parse(readFileSync(resolve(flag("--plan")), "utf8"));
} else {
  const seedArg = flag("--seed");
  const seed = seedArg === undefined || seedArg === "" ? randomBytes(4).readUInt32BE(0) : Number(seedArg);
  const dur = flag("--minutes") ? parseDuration(`${flag("--minutes")}m`) : parseDuration(flag("--duration") || "30m");
  const only = (flag("--only") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => /^B\d+/i.exec(s)?.[0].toUpperCase() ?? s);
  plan = makePlan({ seed, durationMs: dur, only, profile: flag("--profile") ?? "ci" });
}
console.log(`chaos: seed ${plan.seed} · run ${plan.run} · chaos ${plan.durationMs / 1000}s + settle ${plan.settleMs / 1000}s`);
console.log(`chaos: replay with \`node chaos/run.mjs --seed ${plan.seed} --duration ${plan.durationMs / 1000}s${plan.only.length ? ` --only ${plan.only.join(",")}` : ""} --profile ${plan.profile}\``);

const exec = await execute(plan, OUT);
let code = exec.ok ? 0 : 1;
if (!exec.ok && has("--rerun-on-fail") && exec.harness) console.log(`\nchaos: not re-executing — the failure is the harness's (${exec.harness}), not a behaviour's`);
if (!exec.ok && has("--rerun-on-fail") && exec.failed.length && !exec.harness) {
  console.log(`\nchaos: re-executing the same plan once to label ${exec.failed.join(", ")} reproduced or flaky`);
  const again = await execute(plan, join(OUT, "rerun"));
  const labels = Object.fromEntries(exec.failed.map((b) => [b, again.failed.includes(b) ? "reproduced" : "not reproduced (flaky)"]));
  const verdicts = JSON.parse(readFileSync(join(OUT, "verdicts.json"), "utf8"));
  for (const v of verdicts.behaviours) if (labels[v.key]) v.label = labels[v.key];
  writeFileSync(join(OUT, "verdicts.json"), JSON.stringify(verdicts, null, 2));
  const { renderReport } = await import("./check.mjs");
  writeFileSync(join(OUT, "report.md"), renderReport(verdicts, { runUrl: process.env.CHAOS_RUN_URL }));
  for (const [b, l] of Object.entries(labels)) console.log(`  ${b}: ${l}`);
}
process.exit(code);

async function execute(plan, out) {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(join(out, "events"), { recursive: true });
  writeFileSync(join(out, "plan.json"), JSON.stringify(plan, null, 2) + "\n");
  writeFileSync(join(out, "seed"), `${plan.seed}\n`);
  process.env.CHAOS_EVENTS_DIR = join(out, "events");
  process.env.CHAOS_OUT_DIR = out;
  const { eventWriter } = await import(`./lib/events.mjs?out=${encodeURIComponent(out)}`);
  const orch = eventWriter("orchestrator.jsonl", "orch");
  const fl = eventWriter("faults-host.jsonl", "fault");
  const project = `chaos-${plan.seed}-${process.pid}-${out.endsWith("rerun") ? "r" : "a"}`;
  const env = {
    ...process.env,
    CHAOS_OUT: out,
    CHAOS_PAW_IMAGE: process.env.CHAOS_PAW_IMAGE ?? "paw-chaos-paw:local",
    CHAOS_OBSERVER_IMAGE: process.env.CHAOS_OBSERVER_IMAGE ?? "paw-chaos-observer:local",
    ...(plan.profile === "local" ? { CHAOS_PAW_MEM: process.env.CHAOS_PAW_MEM ?? "1792m", CHAOS_NATS_MEM: process.env.CHAOS_NATS_MEM ?? "256m" } : {}),
  };
  const compose = (...a) => {
    const r = spawnSync("docker", ["compose", "-p", project, "-f", join(HERE, "compose.yml"), ...a], { env, encoding: "utf8", maxBuffer: 256 << 20 });
    if (r.status !== 0) throw new Error(`docker compose ${a.join(" ")} failed: ${r.stderr.trim().slice(-2000)}`);
    return r.stdout;
  };
  const container = (svc) => compose("ps", "-q", svc).trim();
  let ok = false;
  let failed = [];
  const log = (m) => console.log(`[${new Date().toISOString().slice(11, 19)}] ${m}`);
  try {
    orch("phase", { name: "build" });
    if (!has("--no-build") && !out.endsWith("rerun")) {
      log("building images");
      const b = spawnSync("docker", ["compose", "-p", project, "-f", join(HERE, "compose.yml"), "build"], { env, stdio: "inherit" });
      if (b.status !== 0) throw new Error("docker compose build failed");
    }
    const prov = provenance(env);
    const was = plan.provenance;
    if (was && !out.endsWith("rerun")) {
      const code = ["git", "dirty", "cotal"].filter((k) => was[k] !== prov[k]);
      const images = ["pawImage", "observerImage"].filter((k) => was[k] !== prov[k]);
      if (code.length && !has("--force-code"))
        throw new Error(`chaos: this plan ran against other code (${code.map((k) => `${k} ${was[k]} → ${prov[k]}`).join(", ")}); a replay would judge different code. Check out ${was.git} (or pass --force-code to run it anyway)`);
      if (code.length) console.log(`chaos: ⚠ --force-code: replaying against other code (${code.join(", ")})`);
      if (images.length) console.log(`chaos: ⚠ the images differ from the run that made this plan (${images.join(", ")}): same code, other build — compare logs before reading anything into a difference`);
    }
    plan.provenance = { ...prov, ...(was && was.git !== prov.git ? { replayedFrom: was } : {}) };
    writeFileSync(join(out, "plan.json"), JSON.stringify(plan, null, 2) + "\n");
    orch("phase", { name: "up", project });
    log(`compose up (${project})`);
    compose("up", "-d", "nats", "toxiproxy", "paw-host", "observer");
    const port = compose("port", "toxiproxy", "8474").trim().split(":").pop();
    const toxi = `http://127.0.0.1:${port}`;
    const api = async (method, path, body) => {
      for (let i = 0; ; i++) {
        try {
          const r = await fetch(`${toxi}${path}`, { method, headers: { "content-type": "application/json" }, body: body ? JSON.stringify(body) : undefined, signal: AbortSignal.timeout(15_000) });
          if (!r.ok && r.status !== 404) throw new Error(`toxiproxy ${method} ${path}: ${r.status} ${await r.text()}`);
          return r.status === 204 ? null : r.json().catch(() => null);
        } catch (e) {
          if (i > 20) throw e;
          await new Promise((r) => setTimeout(r, 500));
        }
      }
    };
    await api("POST", "/proxies", { name: "nats", listen: "0.0.0.0:14222", upstream: "nats:4222", enabled: true });
    const paw = container("paw-host");
    const nats = container("nats");
    const dexec = (cmdArgs, opts = {}) =>
      new Promise((res) => {
        const p = spawn("docker", ["exec", paw, ...cmdArgs], { env, stdio: ["ignore", "pipe", "pipe"] });
        let o = "";
        p.stdout.on("data", (d) => ((o += d), opts.echo && process.stdout.write(d)));
        p.stderr.on("data", (d) => ((o += d), opts.echo && process.stderr.write(d)));
        p.on("close", (code) => res({ code, out: o }));
      });

    orch("phase", { name: "setup" });
    log("setting up the fleet");
    const s = await dexec(["node", "/app/chaos/workload/driver.mjs", "setup"], { echo: false });
    writeFileSync(join(out, "setup.log"), s.out);
    if (s.code !== 0) throw new Error(`fleet setup failed (exit ${s.code}):\n${s.out.slice(-3000)}`);

    const t0 = Date.now() + 5000;
    writeFileSync(join(out, "t0.json"), JSON.stringify({ t0 }) + "\n");
    orch("phase", { name: "chaos", t0, endAt: t0 + plan.endAt });
    log(`chaos window: ${plan.durationMs / 1000}s, settle until +${plan.endAt / 1000}s`);
    const driver = dexec(["node", "/app/chaos/workload/driver.mjs", "run"]);

    // host-side faults: the broker container and the toxiproxy API
    const sleepUntil = (off) => new Promise((r) => setTimeout(r, Math.max(0, t0 + off - Date.now())));
    const hostRuns = [];
    const toxicName = (f, suffix) => `${f.id}-${suffix}`;
    for (const f of plan.host) {
      await sleepUntil(f.at);
      const one = (async () => {
        const begin = (params) => fl("fault.begin", { fid: f.id, fault: f.fault, target: "broker path", params, behaviour: f.behaviour, until: t0 + f.at + (f.durationMs ?? f.downMs) });
        const end = () => fl("fault.end", { fid: f.id, fault: f.fault, behaviour: f.behaviour });
        if (f.fault === "nats-down") {
          begin({ downMs: f.downMs });
          spawnSync("docker", ["stop", "-t", "2", nats], { env });
          await sleepUntil(f.at + f.downMs);
          spawnSync("docker", ["start", nats], { env });
          end();
        } else if (f.fault === "toxic") {
          begin(f.toxic);
          const streams = ["downstream"]; // one direction: latency 1500ms means 1500ms, not a doubled round trip
          for (const st of streams) await api("POST", "/proxies/nats/toxics", { name: toxicName(f, st), type: f.toxic.type, stream: st, toxicity: 1, attributes: f.toxic.attributes });
          await sleepUntil(f.at + f.durationMs);
          for (const st of streams) await api("DELETE", `/proxies/nats/toxics/${toxicName(f, st)}`);
          end();
        } else if (f.fault === "reset-bursts") {
          begin({ everyMs: f.everyMs });
          for (let t = f.at; t < f.at + f.durationMs; t += f.everyMs) {
            await sleepUntil(t);
            await api("POST", "/proxies/nats/toxics", { name: toxicName(f, `r${t}`), type: "reset_peer", stream: "downstream", toxicity: 1, attributes: { timeout: 0 } });
            await new Promise((r) => setTimeout(r, Math.min(2000, f.everyMs / 2)));
            await api("DELETE", `/proxies/nats/toxics/${toxicName(f, `r${t}`)}`);
          }
          end();
        } else if (f.fault === "proxy-disable") {
          begin({ durationMs: f.durationMs, held: !!f.held });
          await api("POST", "/proxies/nats", { enabled: false });
          await sleepUntil(f.at + f.durationMs);
          await api("POST", "/proxies/nats", { enabled: true });
          end();
        } else throw new Error(`chaos: unknown host fault ${f.fault}`);
      })().catch((e) => fl("fault.error", { fid: f.id, error: String(e?.message ?? e) }));
      hostRuns.push(one);
    }
    await Promise.all(hostRuns);
    const d = await driver;
    writeFileSync(join(out, "driver.log"), d.out);
    orch("phase", { name: "collect", driverExit: d.code });
    log(`driver exited ${d.code}; collecting artifacts`);
    collect(compose, paw, out, env);
  } catch (e) {
    orch("phase", { name: "error", error: String(e?.stack ?? e).slice(0, 4000) });
    console.error(`chaos: ${e.stack ?? e}`);
    try {
      collect(compose, container("paw-host"), out, env);
    } catch {}
  } finally {
    if (!has("--keep")) {
      log("tearing down");
      try {
        compose("down", "-v", "--remove-orphans", "-t", "3");
      } catch (e) {
        console.error(`chaos: teardown: ${e.message}`);
      }
    } else log(`--keep: the stack stays up as project ${project}`);
  }
  const { check } = await import("./check.mjs");
  const r = check(out, { runUrl: process.env.CHAOS_RUN_URL });
  ok = r.ok;
  failed = r.failed;
  return { ok, failed, harness: r.verdicts.harnessError };
}

/** What code a run judged: the commit, whether the tree had uncommitted changes, the pinned cotal, the image ids. */
function provenance(env) {
  const git = (...a) => spawnSync("git", a, { cwd: HERE, encoding: "utf8" });
  const sha = git("rev-parse", "HEAD").stdout.trim() || null;
  const dirty = git("status", "--porcelain", "--untracked-files=no").stdout.trim().length > 0;
  const pkg = JSON.parse(readFileSync(join(HERE, "..", "package.json"), "utf8"));
  const image = (ref) => spawnSync("docker", ["image", "inspect", "-f", "{{.Id}}", ref], { env, encoding: "utf8" }).stdout.trim() || null;
  return { git: sha, dirty, cotal: pkg.dependencies?.["@cotal-ai/core"] ?? null, pawImage: image(env.CHAOS_PAW_IMAGE), observerImage: image(env.CHAOS_OBSERVER_IMAGE) };
}

function collect(compose, paw, out, env) {
  mkdirSync(join(out, "logs"), { recursive: true });
  for (const svc of ["nats", "toxiproxy", "paw-host", "observer"]) {
    try {
      writeFileSync(join(out, "logs", `${svc}.log`), compose("logs", "--no-color", "-t", svc));
    } catch {}
  }
  if (paw) {
    const tar = spawnSync("docker", ["exec", paw, "sh", "-c", "tar czf - $(find /p /p2 -name '*.log' 2>/dev/null) /var/log/chaos 2>/dev/null"], { env, maxBuffer: 512 << 20 });
    if (tar.stdout?.length) writeFileSync(join(out, "paw-logs.tgz"), tar.stdout);
  }
}
