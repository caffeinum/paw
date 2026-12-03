// The chaos event log: every writer appends JSONL to ITS OWN file under the events dir, so lines from
// different processes never interleave. One schema for every line:
//   {"t": <epoch ms>, "src": "...", "kind": "...", "run": "<run id>", "seed": <u32>, ...payload}
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export const EVENTS_DIR = process.env.CHAOS_EVENTS_DIR || "/chaos/events";
export const OUT_DIR = process.env.CHAOS_OUT_DIR || "/chaos/out";
const CAP = 64 * 1024;

let meta;
/** run id + seed from the plan (the plan is the single source of a run's identity). */
export function runMeta() {
  if (meta) return meta;
  try {
    const p = JSON.parse(readFileSync(join(OUT_DIR, "plan.json"), "utf8"));
    meta = { run: p.run, seed: p.seed };
  } catch (e) {
    throw new Error(`chaos events: no readable plan at ${join(OUT_DIR, "plan.json")} (${e.message})`);
  }
  return meta;
}

export const cap = (s) => (typeof s === "string" && s.length > CAP ? `${s.slice(0, CAP)}…[+${s.length - CAP} bytes]` : s);

/** A writer bound to one file. `emit(kind, payload)` appends one line synchronously. */
export function eventWriter(file, src) {
  mkdirSync(EVENTS_DIR, { recursive: true });
  const path = join(EVENTS_DIR, file);
  const { run, seed } = runMeta();
  return (kind, payload = {}) => {
    const line = JSON.stringify({ t: Date.now(), src, kind, run, seed, ...payload });
    appendFileSync(path, line + "\n");
  };
}
