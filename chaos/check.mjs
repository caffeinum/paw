#!/usr/bin/env node
// The oracle checker: merge every events/*.jsonl into one time-sorted stream, run each behaviour's oracle
// (a pure function of that stream + the plan), write verdicts.json + report.md, print a PASS/FAIL table.
// `vacuous` (the liveness pair was not met) is a failure; `not run` (filtered out, or the chaos window is
// too short for it) is reported as such and is never a pass.
//   node chaos/check.mjs [out dir]        (also: node chaos/run.mjs --check-only [--out dir])
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { BEHAVIOURS } from "./plan.mjs";
import { index } from "./oracles/lib.mjs";
import { b1 } from "./oracles/b1.mjs";
import { b2 } from "./oracles/b2.mjs";
import { b3 } from "./oracles/b3.mjs";
import { b4 } from "./oracles/b4.mjs";
import { b5 } from "./oracles/b5.mjs";
import { b6 } from "./oracles/b6.mjs";
import { b7 } from "./oracles/b7.mjs";
import { b8 } from "./oracles/b8.mjs";
import { b9 } from "./oracles/b9.mjs";
import { b10 } from "./oracles/b10.mjs";

const ORACLES = { B1: b1, B2: b2, B3: b3, B4: b4, B5: b5, B6: b6, B7: b7, B8: b8, B9: b9, B10: b10 };

export function loadEvents(out) {
  const dir = join(out, "events");
  if (!existsSync(dir)) throw new Error(`chaos check: no events dir at ${dir}`);
  const events = [];
  const bad = [];
  for (const f of readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort()) {
    const lines = readFileSync(join(dir, f), "utf8").split("\n");
    lines.forEach((l, i) => {
      if (!l.trim()) return;
      try {
        events.push({ ...JSON.parse(l), _file: f, _line: i + 1 });
      } catch {
        // a writer SIGKILLed mid-line leaves one torn tail line; anything else is a broken log
        if (i < lines.length - 2) bad.push(`${f}:${i + 1}`);
      }
    });
  }
  if (bad.length) throw new Error(`chaos check: unparseable event lines ${bad.slice(0, 5).join(", ")}`);
  events.sort((a, b) => a.t - b.t || (a._file < b._file ? -1 : a._file > b._file ? 1 : a._line - b._line));
  return events;
}

export function check(out, opts = {}) {
  const plan = JSON.parse(readFileSync(join(out, "plan.json"), "utf8"));
  const events = loadEvents(out);
  const ix = index(events, plan);
  // a fault the harness could not apply or remove leaves the run's premise broken: never a paw verdict
  const faultError = events.find((e) => e.kind === "fault.error");
  const orchError = events.find((e) => e.kind === "phase" && e.name === "error") ?? (faultError && { error: `fault ${faultError.fid} could not be applied/removed: ${faultError.error ?? JSON.stringify(faultError)}` });
  const contract = events.filter((e) => e.kind === "stub.contract");
  const results = [];
  for (const [key, id] of Object.entries(BEHAVIOURS)) {
    const status = plan.status?.[key] ?? "run";
    if (status !== "run") {
      results.push({ id, key, verdict: "not run", why: status.replace(/^not run: /, ""), liveness: {}, violations: [], violationCount: 0, evidence: [] });
      continue;
    }
    if (!ix.t0) {
      results.push({ id, key, verdict: "fail", liveness: {}, violations: [{ rule: "harness", msg: `the chaos window never started${orchError ? `: ${orchError.error.split("\n")[0]}` : ""}`, refs: [] }], violationCount: 1, evidence: [] });
      continue;
    }
    try {
      results.push(ORACLES[key](ix));
    } catch (e) {
      results.push({ id, key, verdict: "fail", liveness: {}, violations: [{ rule: "oracle-crashed", msg: String(e?.stack ?? e).slice(0, 800), refs: [] }], violationCount: 1, evidence: [] });
    }
  }
  // the kernel OOM-killed something inside paw-host: the harness starved the run (its memory budget), so no verdict
  // of this run is about paw — every behaviour that ran fails with that said, never silently
  const mems = events.filter((e) => e.kind === "mem.sample" && typeof e.events?.oom_kill === "number");
  const oomKills = mems.length ? Math.max(...mems.map((m) => m.events.oom_kill)) - mems[0].events.oom_kill : 0;
  const memPeak = mems.length ? Math.max(...mems.map((m) => m.current ?? 0)) : null;
  if (oomKills > 0) {
    const first = mems.find((m) => m.events.oom_kill > mems[0].events.oom_kill);
    for (const r of results.filter((r) => r.verdict !== "not run"))
      r.violations.unshift({ rule: "harness-oom", msg: `paw-host hit its container memory limit: the kernel OOM-killed ${oomKills} process(es) (first seen ${new Date(first.t).toISOString()}); this run's verdicts are about the suite's memory budget, not paw (raise CHAOS_PAW_MEM)`, refs: [`mem:mem.sample@${first.t}`] }), (r.verdict = "fail"), r.violationCount++;
  }
  if (contract.length)
    for (const r of results.filter((r) => r.verdict !== "not run"))
      r.violations.unshift({ rule: "stub-out-of-date", msg: `the fake claude met a flag it does not know (${[...new Set(contract.map((c) => c.what))].join(", ")}): the STUB is out of date, not necessarily paw`, refs: contract.slice(0, 3).map((c) => `stub:stub.contract@${c.t}`) }), (r.verdict = "fail"), r.violationCount++;
  const verdicts = {
    run: plan.run,
    seed: plan.seed,
    durationMs: plan.durationMs,
    only: plan.only,
    profile: plan.profile,
    replay: replayCommand(plan),
    harnessError: orchError ? orchError.error.split("\n")[0] : oomKills > 0 ? `paw-host OOM-killed ${oomKills} process(es)` : null,
    pawHostMemPeakMiB: memPeak === null ? null : Math.round(memPeak / 1048576),
    events: events.length,
    behaviours: results,
  };
  const failed = results.filter((r) => r.verdict === "fail" || r.verdict === "vacuous").map((r) => r.key);
  const ok = failed.length === 0 && !orchError && results.some((r) => r.verdict === "pass");
  writeFileSync(join(out, "verdicts.json"), JSON.stringify(verdicts, null, 2) + "\n");
  writeFileSync(join(out, "report.md"), renderReport(verdicts, opts));
  printTable(verdicts);
  return { ok, failed, verdicts };
}

export function replayCommand(plan) {
  return `node chaos/run.mjs --seed ${plan.seed} --duration ${plan.durationMs / 1000}s --profile ${plan.profile}${plan.only?.length ? ` --only ${plan.only.join(",")}` : ""}`;
}

const brief = (l) =>
  Object.entries(l ?? {})
    .map(([k, v]) => `${k}=${Array.isArray(v) ? `[${v.join(",")}]` : v}`)
    .join(" ");

export function renderReport(v, opts = {}) {
  const lines = [];
  lines.push(`# paw chaos — ${v.behaviours.some((b) => b.verdict === "fail" || b.verdict === "vacuous") || v.harnessError ? "FAILING" : "passing"}`);
  lines.push("");
  lines.push(`- seed: \`${v.seed}\` · run: \`${v.run}\` · chaos window: ${v.durationMs / 1000}s · profile: ${v.profile}${v.only?.length ? ` · only: ${v.only.join(",")}` : ""}`);
  if (opts.runUrl ?? process.env.CHAOS_RUN_URL) lines.push(`- run: ${opts.runUrl ?? process.env.CHAOS_RUN_URL}`);
  lines.push(`- replay: \`${v.replay}\` (or \`node chaos/run.mjs --plan out/plan.json\` for this exact plan)`);
  if (v.harnessError) lines.push(`- harness error: \`${v.harnessError}\``);
  lines.push("");
  lines.push("| behaviour | verdict | liveness |");
  lines.push("|---|---|---|");
  for (const b of v.behaviours) lines.push(`| ${b.id} | **${b.verdict.toUpperCase()}**${b.label ? ` (${b.label})` : ""}${b.why ? ` — ${b.why}` : ""} | ${brief(b.liveness).replace(/\|/g, "/")} |`);
  for (const b of v.behaviours.filter((b) => b.violations.length || b.verdict === "vacuous")) {
    lines.push("");
    lines.push(`## ${b.id} — ${b.verdict}${b.label ? ` (${b.label})` : ""}`);
    if (b.verdict === "vacuous") lines.push(`The liveness pair was not met (${brief(b.liveness)}): the run never proved the property was exercised.`);
    if (b.violations.length) lines.push(`${b.violationCount} violation(s); the first ${Math.min(5, b.violations.length)}:`);
    for (const x of b.violations.slice(0, 5)) lines.push(`- \`${x.rule}\` ${x.msg}${x.refs?.length ? ` — ${x.refs.slice(0, 4).join(", ")}` : ""}`);
  }
  lines.push("");
  return lines.join("\n");
}

function printTable(v) {
  const w = Math.max(...v.behaviours.map((b) => b.id.length));
  console.log("");
  console.log(`chaos verdicts — seed ${v.seed} (${v.run})`);
  for (const b of v.behaviours) {
    const tag = { pass: "PASS", fail: "FAIL", vacuous: "FAIL (vacuous)", "not run": "not run" }[b.verdict] ?? b.verdict;
    console.log(`  ${b.id.padEnd(w)}  ${tag.padEnd(15)} ${b.verdict === "not run" ? b.why : brief(b.liveness)}`);
    for (const x of b.violations.slice(0, 3)) console.log(`  ${" ".repeat(w)}    ✕ ${x.rule}: ${x.msg.split("\n")[0].slice(0, 220)}`);
  }
  if (v.harnessError) console.log(`  harness error: ${v.harnessError}`);
  console.log(`replay: ${v.replay}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const r = check(resolve(process.argv[2] ?? join(fileURLToPath(new URL(".", import.meta.url)), "out")));
  process.exit(r.ok ? 0 : 1);
}
