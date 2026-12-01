/**
 * check:space-routing's stub, loaded with `node --import ./scripts/space-routing-hook.mjs bin/paw.ts …`.
 * A module-load hook rewrites modules AS THEY LOAD (the files on disk are untouched):
 *   - src/lifecycle.ts: `ensure`, `restartManager` and `stop` record the space they were asked for in
 *     $PAW_ROUTING_TRACE. The FIRST `ensure` then returns `{ space, server: pawServer(space) }` without
 *     booting anything, so the verb's own body runs after the gate (and its mesh/manager traffic is judged
 *     too); every later `ensure`, and every `restartManager`/`stop`, throws — nothing is booted, dialled
 *     or killed by paw itself. PAW_ROUTING_ENSURE=throw makes the first `ensure` throw as well (a verb
 *     that serves forever once up, e.g. `paw web`);
 *   - src/server.ts: every `pawServer(space)` — the one way a space becomes a broker URL — records the
 *     space it resolved (a defaulted call records PAW_SPACE's);
 *   - src/control.ts: every `ManagerControl` (the manager probe/rail) records its space and carries on;
 *   - every src/ + bin/ module: each `new CotalEndpoint({…})` records its `space` and carries on (the
 *     dial itself goes to the dead PAW_SERVER / record broker and fails there).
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
function __pawRoutingEnsure(space) {
  const g = globalThis;
  if (g.__pawRoutingEnsured || process.env.PAW_ROUTING_ENSURE === "throw") __pawRoutingStop("ensure", space);
  g.__pawRoutingEnsured = true;
  __pawRoutingNote("ensure", space);
  return { space, server: pawServer(space) };
}
function __pawRoutingEndpoint(Ctor, opts) {
  __pawRoutingNote("endpoint", opts?.space);
  return new Ctor(opts);
}
`;

function insertAfterHeader(source, header, call, file) {
  const at = source.search(header);
  if (at < 0) throw new Error(`space-routing-hook: no ${header} in ${file} — update scripts/space-routing-hook.mjs`);
  const eol = source.indexOf("\n", at);
  if (source[eol - 1] !== "{") throw new Error(`space-routing-hook: ${header} in ${file} is not a one-line header ending in "{" — update the hook`);
  return source.slice(0, eol + 1) + call + "\n" + source.slice(eol + 1);
}

/** `new CotalEndpoint(x)` → `__pawRoutingEndpoint(CotalEndpoint, x)`: the call's own `)` closes it. */
function traceEndpoints(source) {
  return source.includes("new CotalEndpoint(") ? source.replaceAll("new CotalEndpoint(", "__pawRoutingEndpoint(CotalEndpoint, ") : source;
}

export async function load(url, context, nextLoad) {
  const r = await nextLoad(url, context);
  if (!url.startsWith("file:") || url.includes("/node_modules/") || !/\/(src|bin)\/[^?]*\.(ts|mts|mjs)$/.test(url)) return r;
  let s = String(r.source);
  let touched = false;
  if (url.endsWith("/src/lifecycle.ts")) {
    s = insertAfterHeader(s, /^export async function ensure\(opts[:)]/m, `  return __pawRoutingEnsure(opts.space);`, url);
    for (const fn of STUBS.filter((f) => f !== "ensure"))
      s = insertAfterHeader(s, new RegExp(`^export async function ${fn}\\(opts[:)]`, "m"), `  __pawRoutingStop(${JSON.stringify(fn)}, opts.space);`, url);
    if (!/^import \{[^}]*\bpawServer\b[^}]*\} from "\.\/server\.ts";/m.test(s)) throw new Error(`space-routing-hook: src/lifecycle.ts no longer imports pawServer from ./server.ts — update the hook`);
    touched = true;
  }
  if (url.endsWith("/src/server.ts")) {
    s = insertAfterHeader(s, /^export function pawServer\(space: string = resolveSpace\(\)\): string \{/m, `  __pawRoutingNote("server", space);`, url);
    touched = true;
  }
  if (url.endsWith("/src/control.ts")) {
    s = insertAfterHeader(s, /^ {2}constructor\(space: string, server: string/m, `    __pawRoutingNote("ctl", space);`, url);
    touched = true;
  }
  const traced = traceEndpoints(s);
  if (traced !== s) {
    s = traced;
    touched = true;
  }
  return touched ? { ...r, source: s + TRACE, shortCircuit: true } : r;
}
