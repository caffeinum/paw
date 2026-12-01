/**
 * check:space-routing's stub, loaded with `node --import ./scripts/space-routing-hook.mjs bin/paw.ts …`.
 * A module-load hook rewrites two modules AS THEY LOAD (the files on disk are untouched):
 *   - src/lifecycle.ts: `ensure`, `restartManager` and `stop` record the space they were asked for in
 *     $PAW_ROUTING_TRACE, then throw — nothing is booted, dialled or killed;
 *   - src/control.ts: every `ManagerControl` (the manager probe/rail) records its space and carries on.
 * A header the hook can't find fails loud: a changed signature must update the hook, never skip the check.
 */
import { isMainThread } from "node:worker_threads";
import { register } from "node:module";

if (isMainThread) register(import.meta.url);

const STUBS = ["ensure", "restartManager", "stop"];

const TRACE = `
function __pawRoutingNote(what, space) {
  process.getBuiltinModule("node:fs").appendFileSync(process.env.PAW_ROUTING_TRACE, JSON.stringify({ what, space }) + "\\n");
}
function __pawRoutingStop(what, space) {
  __pawRoutingNote(what, space);
  throw new Error(\`paw-routing-stub: \${what} \${String(space)}\`);
}
`;

function insertAfterHeader(source, header, call, file) {
  const at = source.search(header);
  if (at < 0) throw new Error(`space-routing-hook: no ${header} in ${file} — update scripts/space-routing-hook.mjs`);
  const eol = source.indexOf("\n", at);
  if (source[eol - 1] !== "{") throw new Error(`space-routing-hook: ${header} in ${file} is not a one-line header ending in "{" — update the hook`);
  return source.slice(0, eol + 1) + call + "\n" + source.slice(eol + 1);
}

export async function load(url, context, nextLoad) {
  const r = await nextLoad(url, context);
  if (url.endsWith("/src/lifecycle.ts")) {
    let s = String(r.source);
    for (const fn of STUBS) s = insertAfterHeader(s, new RegExp(`^export async function ${fn}\\(opts[:)]`, "m"), `  __pawRoutingStop(${JSON.stringify(fn)}, opts.space);`, url);
    return { ...r, source: s + TRACE, shortCircuit: true };
  }
  if (url.endsWith("/src/control.ts")) {
    const s = insertAfterHeader(String(r.source), /^ {2}constructor\(space: string, server: string/m, `    __pawRoutingNote("ctl", space);`, url);
    return { ...r, source: s + TRACE, shortCircuit: true };
  }
  return r;
}
