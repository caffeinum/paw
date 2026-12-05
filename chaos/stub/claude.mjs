#!/usr/bin/env node
// A fake `claude` for the chaos suite. It copies Claude Code's EXTERNAL contract only, so the shipped manager,
// paw's connector, cotal's launch spec, the pty runtime's confirm gate and the real cotal MCP server all run
// unmodified around it:
//   - the flags cotal + paw pass (an unknown one exits 97 `STUB-CONTRACT: <flag>`: the stub is out of date);
//   - the startup screen the pinned connector's gate expects (strings extracted from its dist at image build);
//   - the plugin channel (`--channels plugin:cotal@cotal-mesh`, enabled by --settings enabledPlugins): an MCP client
//     over stdio to the plugin's server from claude's plugin cache, and that plugin's hooks (plus any --plugin-dir's);
//   - a claude-shaped JSONL transcript under ~/.claude/projects, refusing a taken --session-id, loading --resume.
// On each wake (a notifications/claude/channel nudge, or hook context) it runs a "turn": drain messages, write one
// stub.recv event per message AS DELIVERED (never deduplicated), act on a tiny command language.
// Per-agent fault knobs come from /chaos/out/plan.json (the seat env is an allowlist; a file is the only channel).
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { eventWriter, OUT_DIR } from "../lib/events.mjs";

const STRINGS = JSON.parse(readFileSync(process.env.CHAOS_STUB_STRINGS || "/usr/local/chaos/claude-strings.json", "utf8"));
const VERSION = "2.1.99 (Claude Code)";

// ── flags ─────────────────────────────────────────────────────────────────────────────────────────────────
const VALUE_FLAGS = new Set([
  "--mcp-config", "--plugin-dir", "--allowedTools", "--allowed-tools", "--disallowedTools", "--disallowed-tools",
  "--append-system-prompt", "--append-system-prompt-file", "--system-prompt", "--permission-mode", "--model",
  "--fallback-model", "--session-id", "--resume", "-r", "--channels", "--settings",
  "--add-dir", "--agents", "--effort",
]);
const BOOL_FLAGS = new Set(["--dangerously-skip-permissions", "--fork-session", "--verbose", "--debug", "--ide"]);

function parseArgs(argv) {
  const o = { mcpConfigs: [], pluginDirs: [], prompt: undefined, flags: {} };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--version" || a === "-v") return { version: true };
    if (!a.startsWith("-")) {
      if (o.prompt !== undefined) contract(`second positional ${JSON.stringify(a)}`);
      o.prompt = a;
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    if (BOOL_FLAGS.has(name)) {
      o.flags[name] = true;
      continue;
    }
    if (!VALUE_FLAGS.has(name)) contract(name);
    const v = eq > 0 ? a.slice(eq + 1) : argv[++i];
    if (v === undefined) contract(`${name} without a value`);
    if (name === "--mcp-config") o.mcpConfigs.push(v);
    else if (name === "--plugin-dir") o.pluginDirs.push(v);
    else o.flags[name] = v;
  }
  return o;
}
function contract(what) {
  process.stderr.write(`STUB-CONTRACT: ${what}\n`);
  try {
    eventWriter("stub-contract.jsonl", "stub")("stub.contract", { what, space: process.env.COTAL_SPACE ?? null, name: process.env.COTAL_NAME ?? null, pid: process.pid });
  } catch {}
  process.exit(97);
}

const args = parseArgs(process.argv.slice(2));
if (args.version) {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}

const SPACE = process.env.COTAL_SPACE;
const NAME = process.env.COTAL_NAME;
if (!SPACE || !NAME) {
  process.stderr.write("chaos stub: COTAL_SPACE / COTAL_NAME unset — this fake claude only runs as a managed seat\n");
  process.exit(98);
}
const emit = eventWriter(`stub-${SPACE}-${NAME}.jsonl`, "stub");
const LOGDIR = "/var/log/chaos";
mkdirSync(LOGDIR, { recursive: true });
const logFile = join(LOGDIR, `stub-${SPACE}-${NAME}.log`);
const log = (m) => appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${m}\n`);

// ── the channel plugin: `--channels plugin:<p>@<m>`, enabled per launch by --settings, run from claude's cache ──────
const parseJsonArg = (v) => JSON.parse(v.trim().startsWith("{") ? v : readFileSync(v, "utf8"));
const plugin = (() => {
  const ref = args.flags["--channels"];
  if (ref === undefined) contract("no --channels: a seat joins on the plugin channel");
  const m = /^plugin:([^@]+)@(.+)$/.exec(ref);
  if (!m) contract(`--channels ${ref} is not a plugin channel`);
  const id = `${m[1]}@${m[2]}`;
  const settings = args.flags["--settings"] === undefined ? {} : parseJsonArg(args.flags["--settings"]);
  if (settings.enabledPlugins?.[id] !== true) contract(`--channels ${ref} but --settings does not enable ${id}`);
  const root = join(homedir(), ".claude", "plugins", "cache", m[2], m[1]);
  const versions = existsSync(root) ? readdirSync(root) : [];
  if (versions.length !== 1) throw new Error(`chaos stub: ${root} holds ${versions.length} cached copies of ${id} (${versions.join(", ")}), the stub runs exactly one`);
  const dir = join(root, versions[0]);
  const server = parseJsonArg(join(dir, ".mcp.json")).mcpServers?.[m[1]];
  if (!server) throw new Error(`chaos stub: ${dir}/.mcp.json declares no ${m[1]} server`);
  return { ref, dir, server };
})();

// ── boot number + plan knobs ──────────────────────────────────────────────────────────────────────────────
const stateDir = "/var/lib/chaos-stub";
mkdirSync(stateDir, { recursive: true });
let boot = 1;
for (;; boot++) {
  try {
    closeSync(openSync(join(stateDir, `${SPACE}-${NAME}.boot-${boot}`), "wx"));
    break;
  } catch (e) {
    if (e.code !== "EEXIST") throw e;
  }
}
const plan = JSON.parse(readFileSync(join(OUT_DIR, "plan.json"), "utf8"));
const knobs = plan.stubs?.[`${SPACE}/${NAME}`] ?? {};
const t0 = () => {
  try {
    return JSON.parse(readFileSync(join(OUT_DIR, "t0.json"), "utf8")).t0;
  } catch {
    return undefined;
  }
};
// `bootModes: [{after, mode}]`: the FIRST boot at/after plan offset `after` takes `mode`, once (an O_EXCL marker).
let bootMode = "normal";
{
  const start = t0();
  const modes = knobs.bootModes ?? [];
  for (let i = 0; start !== undefined && i < modes.length; i++) {
    if (start + modes[i].after > Date.now()) continue;
    if (modes[i].until !== undefined) {
      // a windowed mode: every boot inside [after, until)
      if (Date.now() < start + modes[i].until) {
        bootMode = modes[i].mode;
        break;
      }
      continue;
    }
    try {
      closeSync(openSync(join(stateDir, `${SPACE}-${NAME}.mode-${i}`), "wx"));
      bootMode = modes[i].mode;
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}

// ── session + transcript ──────────────────────────────────────────────────────────────────────────────────
const cwd = process.cwd();
const projectDir = join(homedir(), ".claude", "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
const transcriptOf = (id) => join(projectDir, `${id}.jsonl`);
const findTranscript = (id) => {
  const root = join(homedir(), ".claude", "projects");
  if (!existsSync(root)) return undefined;
  const r = spawnSync("find", [root, "-name", `${id}.jsonl`], { encoding: "utf8" });
  return r.stdout.split("\n").find(Boolean);
};
let session;
let history = [];
const resumeId = args.flags["--resume"] ?? args.flags["-r"];
if (args.flags["--session-id"]) {
  session = args.flags["--session-id"];
  if (findTranscript(session)) {
    process.stderr.write(`Error: Session ID ${session} is already in use.\n`);
    emit("stub.exit", { space: SPACE, name: NAME, pid: process.pid, boot, code: 1, why: "session-id in use", session });
    process.exit(1);
  }
} else if (resumeId) {
  const found = findTranscript(resumeId);
  if (!found) {
    process.stderr.write(`No conversation found with session ID: ${resumeId}\n`);
    emit("stub.exit", { space: SPACE, name: NAME, pid: process.pid, boot, code: 1, why: "resume missing", session: resumeId });
    process.exit(1);
  }
  history = readFileSync(found, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  session = args.flags["--fork-session"] ? randomUUID() : resumeId;
} else {
  session = randomUUID();
}
mkdirSync(projectDir, { recursive: true });
// Claude Code opens the session transcript at startup; the connector's event plane waits for it
appendFileSync(transcriptOf(session), "");
let lastUuid = history.at(-1)?.uuid ?? null;
let turns = history.filter((e) => e.type === "user").length;
let lastNonce = [...history].reverse().find((e) => e.chaosNonce)?.chaosNonce ?? null;
if (history.length && args.flags["--fork-session"]) for (const e of history) record({ ...e, sessionId: session }, false);
function record(entry, stamp = true) {
  const e = stamp ? { parentUuid: lastUuid, isSidechain: false, userType: "external", cwd, sessionId: session, version: "2.1.99", uuid: randomUUID(), timestamp: new Date().toISOString(), ...entry } : entry;
  lastUuid = e.uuid;
  appendFileSync(transcriptOf(session), JSON.stringify(e) + "\n");
}
const userTurn = (text, nonce) => {
  turns++;
  if (nonce) lastNonce = nonce;
  record({ type: "user", message: { role: "user", content: text }, ...(nonce ? { chaosNonce: nonce } : {}) });
};
const assistantSay = (text) => record({ type: "assistant", message: { role: "assistant", model: "chaos-stub", content: [{ type: "text", text }], stop_reason: "end_turn" } });

emit("stub.boot", { space: SPACE, name: NAME, pid: process.pid, session, boot, mode: bootMode, resumed: !!resumeId, turns, argv: process.argv.slice(2).filter((a) => !a.startsWith("{")) });
log(`boot ${boot} mode=${bootMode} session=${session} resumed=${!!resumeId} turns=${turns}`);

// ── terminal ──────────────────────────────────────────────────────────────────────────────────────────────
const out = (s) => {
  try {
    writeSync(1, s);
  } catch {}
};
if (process.stdin.isTTY) process.stdin.setRawMode(true);

let mcp;
let shuttingDown = false;
function shutdown(code, why) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`shutdown ${why}`);
  try {
    emit("stub.exit", { space: SPACE, name: NAME, pid: process.pid, boot, code, why, session });
  } catch {}
  // As Claude Code exits: the SessionEnd hook, then the MCP servers' stdio closes (cotal's server leaves the
  // mesh on stdin end). Bounded; a mesh-muted (SIGSTOPped) child can't leave, so it is SIGKILLed after.
  const muted = mcpMuted;
  const finish = () => {
    if (mcp && mcp.exitCode === null) {
      try {
        mcp.kill("SIGKILL");
      } catch {}
    }
    process.exit(code);
  };
  const hard = setTimeout(finish, 4000);
  const hookDone = mcp && !muted ? Promise.race([runHook("SessionEnd", { reason: "other" }), new Promise((r) => setTimeout(r, 2000))]) : Promise.resolve();
  hookDone.then(() => {
    if (!mcp || mcp.exitCode !== null || muted) return finish();
    mcp.once("exit", () => (clearTimeout(hard), finish()));
    try {
      mcp.stdin.end();
    } catch {
      finish();
    }
  });
}
let mcpMuted = false;
for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(sig, () => shutdown(0, sig));

if (bootMode === "exit1") {
  process.stderr.write("Error: chaos stub: boot failure requested by the plan\n");
  emit("stub.exit", { space: SPACE, name: NAME, pid: process.pid, boot, code: 1, why: "exit1 knob", session });
  process.exit(1);
}

out("\x1b[2J\x1b[H");
out(` ✻ Welcome to Claude Code (chaos stub ${VERSION})\r\n\r\n   cwd: ${cwd}\r\n\r\n`);
if (bootMode === "blocker") {
  out(` ${STRINGS.blockers[0]}\r\n\r\n ❯ 1. Dark mode\r\n   2. Light mode\r\n`);
  process.stdin.on("data", () => {});
  process.stdin.on("end", () => shutdown(0, "stdin end"));
} else {
  // claude registers an allowed plugin channel with no prompt: the notice, and the session is ready.
  out(`   Listening for channel messages from: ${plugin.ref}\r\n   messages from ${plugin.ref} inject directly in this session\r\n\r\n`);
  setImmediate(ready);
  let line = "";
  process.stdin.on("data", (buf) => {
    for (const ch of buf.toString("utf8")) {
      if (ch === "\r" || ch === "\n") {
        if (line.trim()) onStdinLine(line.trim());
        line = "";
      } else if (ch === "\x03") shutdown(0, "ctrl-c");
      else line += ch;
    }
  });
  process.stdin.on("end", () => shutdown(0, "stdin end"));
}

function ready() {
  out("\x1b[2J\x1b[H");
  out(` ✻ Claude Code (chaos stub)\r\n\r\n > \r\n\r\n  ${STRINGS.ready[STRINGS.ready.length - 1]}\r\n`);
  emit("stub.ready", { space: SPACE, name: NAME, pid: process.pid, boot, session });
  if (bootMode === "never-join") return log("never-join: MCP never started");
  const delay = bootMode === "slow" ? 90_000 : bootMode === "late" ? 10_000 : 0;
  setTimeout(() => startMcp().catch((e) => log(`mcp start failed: ${e.stack}`)), delay);
}

function onStdinLine(text) {
  emit("stub.recv", { space: SPACE, name: NAME, pid: process.pid, session, boot, via: "stdin", fromName: null, fromId: null, text, nonce: nonceOf(text), redelivery: null });
  userTurn(text, nonceOf(text));
}

// ── MCP client ────────────────────────────────────────────────────────────────────────────────────────────
function mcpServers() {
  const all = {};
  for (const c of args.mcpConfigs) {
    const j = JSON.parse(c.trim().startsWith("{") ? c : readFileSync(c, "utf8"));
    Object.assign(all, j.mcpServers ?? {});
  }
  return all;
}
let rpcId = 0;
const pending = new Map();
function rpc(method, params, ms = 30_000) {
  return new Promise((res, rej) => {
    if (!mcp || mcp.exitCode !== null) return rej(new Error("mcp server gone"));
    const id = ++rpcId;
    const timer = setTimeout(() => (pending.delete(id), rej(new Error(`${method}: no answer in ${ms}ms`))), ms);
    pending.set(id, (m) => (clearTimeout(timer), m.error ? rej(new Error(m.error.message)) : res(m.result)));
    mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
}
async function callTool(name, a) {
  const r = await rpc("tools/call", { name, arguments: a }, 60_000);
  const text = (r.content ?? []).map((c) => c.text ?? "").join("\n");
  return { error: r.isError === true, text };
}

async function startMcp() {
  if (mcpServers().cotal) contract("--mcp-config declares a cotal server beside the plugin's (two seats, one identity)");
  const atRoot = (v) => v.replaceAll("${CLAUDE_PLUGIN_ROOT}", plugin.dir);
  const seat = plugin.server;
  mcp = spawn(atRoot(seat.command), (seat.args ?? []).map(atRoot), { env: { ...process.env, CLAUDE_PLUGIN_ROOT: plugin.dir, ...(seat.env ?? {}) }, stdio: ["pipe", "pipe", "pipe"] });
  emit("stub.mcp", { space: SPACE, name: NAME, pid: process.pid, mcpPid: mcp.pid, boot });
  mcp.stderr.on("data", (d) => appendFileSync(join(LOGDIR, `stub-${SPACE}-${NAME}.mcp.log`), d));
  mcp.on("exit", (code, sig) => {
    log(`mcp exited ${code ?? sig}`);
    for (const [, cb] of pending) cb({ error: { message: "mcp exited" } });
    pending.clear();
  });
  createInterface({ input: mcp.stdout }).on("line", (l) => {
    let m;
    try {
      m = JSON.parse(l);
    } catch {
      return log(`mcp non-json: ${l.slice(0, 200)}`);
    }
    if (m.id !== undefined && (m.result !== undefined || m.error !== undefined)) {
      const cb = pending.get(m.id);
      pending.delete(m.id);
      cb?.(m);
    } else if (m.id !== undefined && m.method) {
      // a server → client request: answer like a client without roots/sampling/elicitation
      const reply = m.method === "ping" ? { result: {} } : { error: { code: -32601, message: `unsupported: ${m.method}` } };
      mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: m.id, ...reply }) + "\n");
    } else if (m.method === "notifications/claude/channel") {
      wake(`channel: ${m.params?.content ?? ""}`);
    }
  });
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: "2.1.99" } });
  mcp.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  await rpc("tools/list", {});
  log("mcp initialized");
  const ctx = await runHook("SessionStart", { source: resumeId ? "resume" : "startup" });
  if (ctx) await handleBlock(ctx, "session-start");
  sessionStarted = true;
  armKnobs();
  wake("boot");
}

// ── hooks (the channel plugin's and each --plugin-dir's hooks.json, as Claude Code runs them) ──────────────
const hooks = {};
for (const dir of [plugin.dir, ...args.pluginDirs]) {
  const f = join(dir, "hooks", "hooks.json");
  if (!existsSync(f)) continue;
  const j = JSON.parse(readFileSync(f, "utf8"));
  for (const [ev, groups] of Object.entries(j.hooks ?? {})) for (const g of groups) for (const h of g.hooks ?? []) if (h.type === "command") (hooks[ev] ??= []).push(h.command.replaceAll("${CLAUDE_PLUGIN_ROOT}", dir));
}
function runHook(event, extra = {}) {
  const cmds = hooks[event] ?? [];
  const input = JSON.stringify({ session_id: session, transcript_path: transcriptOf(session), cwd, hook_event_name: event, permission_mode: args.flags["--permission-mode"] ?? "default", ...extra });
  return Promise.all(
    cmds.map(
      (cmd) =>
        new Promise((res) => {
          const p = spawn("sh", ["-c", cmd], { env: { ...process.env, CLAUDE_PROJECT_DIR: cwd }, stdio: ["pipe", "pipe", "pipe"] });
          let o = "";
          p.stdout.on("data", (d) => (o += d));
          p.stderr.on("data", (d) => log(`hook ${event} stderr: ${String(d).trim().slice(0, 300)}`));
          const kill = setTimeout(() => p.kill("SIGKILL"), 60_000);
          p.on("close", () => {
            clearTimeout(kill);
            try {
              res(JSON.parse(o.trim() || "{}")?.hookSpecificOutput?.additionalContext);
            } catch {
              res(undefined);
            }
          });
          p.stdin.end(input);
        }),
    ),
  ).then((ctxs) => ctxs.filter(Boolean).join("\n\n") || undefined);
}

// ── messages ──────────────────────────────────────────────────────────────────────────────────────────────
const NONCE = /\b(n[0-9a-z]{6,})\b/;
function nonceOf(text) {
  return NONCE.exec(text ?? "")?.[1] ?? null;
}
/** cotal's item rendering (`[DM from x] body`, `[#ch x] body`), continuation lines indented by two spaces. */
const REPEAT_NOTE = "may be a repeat.)"; // cotal's note on a re-injected batch whose earlier handoff was unconfirmed
function parseItems(block) {
  const items = [];
  const repeatBlock = block.includes(REPEAT_NOTE);
  for (const raw of block.split("\n")) {
    const m = /^\[(DM from (.+?)|@(.+?) from (.+?)|#(\S+?)(?: @you)? (.+?))\] (.*)$/.exec(raw);
    if (m) {
      const kind = m[2] !== undefined ? "dm" : m[3] !== undefined ? "anycast" : "channel";
      // cotal ≥0.192 marks a self-asserted sender label: `[DM from cron (unverified name)]` (connector fmtFrom) —
      // the marker is cotal's, not the peer's name.
      const label = m[2] ?? m[4] ?? m[6];
      const unverified = / \(unverified (?:name|role)\)$/.exec(label);
      const from = (unverified ? label.slice(0, unverified.index) : label).replace(/\/.*$/, "");
      let body = m[7];
      const meta = /^\[sender_id=("[^"]*")(?: message_id=("[^"]*"))?[^\]]*\] /.exec(body);
      let fromId = null;
      let msgId = null;
      if (meta) {
        fromId = JSON.parse(meta[1]);
        msgId = meta[2] ? JSON.parse(meta[2]) : null;
        body = body.slice(meta[0].length);
      }
      const historical = body.startsWith("(history) ");
      if (historical) body = body.slice("(history) ".length);
      // cotal ≥0.192 writes `(broker redelivery, delivery N: …)` (connector redeliveryNote); older, `(redelivered, …)`.
      // Unparsed, a redelivered line read as a first delivery, and B3 named a receiving-side reorder "sending side".
      const re = /^\((?:broker redelivery|redelivered), delivery (\d+): [^)]*\) /.exec(body);
      if (re) body = body.slice(re[0].length);
      items.push({ kind, from, fromVerified: !unverified, fromId, msgId, channel: m[5] ?? null, historical, redelivery: re ? Number(re[1]) : null, repeat: repeatBlock, text: body });
    } else if (raw.startsWith("  ") && items.length) items.at(-1).text += `\n${raw.slice(2)}`;
  }
  return items;
}

let turnOpen = false;
let wakeOwed = false;
let busyUntil = 0;
let sessionStarted = false; // Claude Code runs SessionStart to completion before any prompt can be submitted
function wake(why) {
  if (turnOpen || shuttingDown || !sessionStarted) {
    wakeOwed = true;
    return;
  }
  void runTurn(why).catch((e) => log(`turn failed: ${e.stack}`));
}
async function runTurn(why) {
  turnOpen = true;
  wakeOwed = false;
  try {
    const ctx = await runHook("UserPromptSubmit", { prompt: why });
    if (ctx) await handleBlock(ctx, "hook");
    for (let i = 0; i < 20; i++) {
      const r = await callTool("cotal_inbox", {});
      if (r.error || /^Inbox empty/.test(r.text) || /^No pull-only/.test(r.text)) {
        if (r.error) log(`cotal_inbox error: ${r.text.slice(0, 300)}`);
        break;
      }
      const n = await handleBlock(r.text, "inbox");
      if (!n) break;
    }
    // a busy turn works like a real one: a tool call every few seconds, and the hooks around each tool call
    // are where Claude Code hands it messages that arrived mid-turn
    while (Date.now() < busyUntil && !shuttingDown) {
      assistantSay(`still working (busy until ${new Date(busyUntil).toISOString()})`);
      const tool = { tool_name: "Bash", tool_input: { command: "sleep 4" } };
      const pre = await runHook("PreToolUse", tool);
      if (pre) await handleBlock(pre, "hook");
      await new Promise((r) => setTimeout(r, 4000));
      const post = await runHook("PostToolBatch", { tool_calls: [tool] });
      if (post) await handleBlock(post, "hook");
    }
  } finally {
    await runHook("Stop", { stop_hook_active: false }).catch(() => {});
    turnOpen = false;
    if (wakeOwed) setTimeout(() => wake("owed"), 100);
  }
}

async function handleBlock(text, via) {
  const items = parseItems(text);
  log(`${via} block (${items.length} item(s)): ${JSON.stringify(text.slice(0, 600))}`);
  for (const it of items) {
    const nonce = nonceOf(it.text);
    emit("stub.recv", { space: SPACE, name: NAME, pid: process.pid, session, boot, via, mkind: it.kind, channel: it.channel, fromName: it.from, fromVerified: it.fromVerified, fromId: it.fromId, msgId: it.msgId, historical: it.historical, redelivery: it.redelivery, repeat: it.repeat, text: it.text.slice(0, 2000), nonce });
    if (it.kind === "channel") continue;
    const before = lastNonce;
    const recall = /^RECALL\b/.test(it.text.trim());
    userTurn(it.text, recall ? null : nonce);
    await act(it, nonce, before);
  }
  return items.length;
}

/** A reply. `retryMs`: keep trying a refused send for that long, as an agent does with a "Couldn't DM" (B2's replies
 *  timed to land while the broker is down: cotal_dm gives up on "timeout publishing" after one try, and the stub used
 *  to stop there, so no reply ever crossed an outage). One stub.send, after the last try: `calledAt` is the FIRST
 *  attempt's time (when the reply was sent), `attempts` how many it took. */
async function reply(to, text, nonce, { retryMs = 0 } = {}) {
  if (knobs.deaf) return;
  const calledAt = Date.now();
  let attempts = 0;
  for (;;) {
    attempts++;
    const r = await callTool("cotal_dm", { to, text });
    const left = calledAt + retryMs - Date.now();
    if (!r.error || left <= 0 || shuttingDown) {
      emit("stub.send", { space: SPACE, name: NAME, pid: process.pid, session, boot, to, text, nonce, ok: !r.error, calledAt, attempts, result: r.text.slice(0, 300) });
      assistantSay(text);
      return;
    }
    log(`reply to ${to} refused (try ${attempts}): ${r.text.slice(0, 200)} — trying again`);
    await new Promise((res) => setTimeout(res, Math.min(left, 2000 * attempts)));
  }
}
/** How long a planned late/timed reply keeps trying (an outage in the plan is at most 75s). */
const REPLY_RETRY_MS = 120_000;

async function act(it, nonce, before) {
  const t = it.text.trim();
  let m;
  if (/^RECALL\b/.test(t)) return reply(it.from, `RECALL ${nonce ?? "-"} session=${session} turn=${turns} last=${before ?? "-"}`, nonce);
  if ((m = /^busy (\d+)/.exec(t))) {
    busyUntil = Date.now() + Number(m[1]) * 1000;
    return;
  }
  if ((m = /^(L\d+):/.exec(t))) return reply(it.from, `re:${m[1]}`, nonce);
  if ((m = /\becho after (\d+)\b/.exec(t)) && nonce) {
    // a reply that lands later, outside this turn (B2: a reply in flight while the mailbox is dead)
    const to = it.from;
    setTimeout(() => void reply(to, to === "you" || to === "human" ? `re:${nonce}` : `ACK ${nonce}`, nonce, { retryMs: REPLY_RETRY_MS }).catch((e) => log(`late reply: ${e.message}`)), Number(m[1]) * 1000);
    return;
  }
  if ((m = /\becho at \+(\d+)\b/.exec(t)) && nonce && t0() !== undefined) {
    // a reply sent at a planned moment of the run (ms from T0): B2's reply that goes out while the broker is down
    const to = it.from;
    setTimeout(() => void reply(to, to === "you" || to === "human" ? `re:${nonce}` : `ACK ${nonce}`, nonce, { retryMs: REPLY_RETRY_MS }).catch((e) => log(`timed reply: ${e.message}`)), Math.max(0, t0() + Number(m[1]) - Date.now()));
    return;
  }
  if (/\becho\b/.test(t) && nonce) return reply(it.from, it.from === "you" || it.from === "human" ? `re:${nonce}` : `ACK ${nonce}`, nonce);
  if (/^CRON-/.test(t)) return;
}
function armKnobs() {
  const start = t0();
  if (knobs.meshMuteAt !== undefined && start !== undefined) {
    const at = start + knobs.meshMuteAt;
    if (Date.now() < at)
      setTimeout(() => {
        // its MCP child dies (not SIGSTOP: a stopped client never drains its toxiproxy link, which blocks
        // toxiproxy's API for every later fault); the claude process keeps running, off the mesh
        if (mcp && mcp.exitCode === null) {
          emit("stub.mute", { space: SPACE, name: NAME, pid: process.pid, mcpPid: mcp.pid, boot });
          mcpMuted = true;
          process.kill(mcp.pid, "SIGKILL");
        }
      }, at - Date.now());
  }
  if (knobs.chatter) {
    const body = "x".repeat(knobs.chatter.bytes ?? 16384);
    let said = 0;
    setInterval(() => {
      if (!mcp || mcp.exitCode !== null) return;
      callTool("cotal_send", { channel: knobs.chatter.channel ?? "chaos-canary", text: `chatter ${Date.now()} ${body}` })
        .then((r) => said++ < 3 && emit("stub.chatter", { space: SPACE, name: NAME, pid: process.pid, ok: !r.error, result: r.text.slice(0, 300) }))
        .catch((e) => said++ < 3 && emit("stub.chatter", { space: SPACE, name: NAME, pid: process.pid, ok: false, result: String(e.message).slice(0, 300) }));
    }, knobs.chatter.everyMs ?? 1000);
  }
}
