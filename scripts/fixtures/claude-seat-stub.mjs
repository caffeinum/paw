#!/usr/bin/env node
// A fake `claude` for HOST e2e runs (scripts/e2e-authed-spawn.ts): put it on the manager's PATH as `claude` and a managed
// claude seat JOINS the mesh with no model and no login. It copies Claude Code's external contract only as far as a seat
// needs to join and answer: the plugin channel (`--channels plugin:<p>@<m>`, enabled by `--settings` enabledPlugins) runs
// the cached plugin's own `.mcp.json` server — cotal's real seat — over stdio MCP, its SessionStart hook runs, the startup
// screen shows the channel notice and the pinned connector's ready text (read from its dist, so a connector bump that
// moves it fails here loudly), and `--session-id`/`--resume` get a transcript file. Each channel wake is one "turn":
// drain `cotal_inbox`, and a DM saying `reply with just the word: <w>` is answered `<w>` by `cotal_dm` to its sender.
// The chaos suite's chaos/stub/claude.mjs is the full one (docker paths, fault knobs, a command language).
import { spawn } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const VERSION = "2.1.336 (Claude Code)";
const argv = process.argv.slice(2);
if (argv[0] === "--version" || argv[0] === "-v") {
  process.stdout.write(`${VERSION}\n`);
  process.exit(0);
}
const fail = (why) => {
  process.stderr.write(`claude-seat-stub: ${why}\n`);
  process.exit(97);
};
const flag = (name) => {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === name) return argv[i + 1];
    if (argv[i].startsWith(`${name}=`)) return argv[i].slice(name.length + 1);
  }
  return undefined;
};
const json = (v) => JSON.parse(v.trim().startsWith("{") ? v : readFileSync(v, "utf8"));

const config = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
const logFile = join(config, "claude-seat-stub.log");
const log = (m) => appendFileSync(logFile, `${new Date().toISOString()} [${process.pid}] ${process.env.COTAL_NAME ?? "?"}: ${m}\n`);

const channel = flag("--channels") ?? fail("no --channels: a managed seat joins on the plugin channel");
const m = /^plugin:([^@]+)@(.+)$/.exec(channel) ?? fail(`--channels ${channel} is not a plugin channel`);
const [, pluginName, marketplace] = m;
const settings = flag("--settings") === undefined ? {} : json(flag("--settings"));
if (settings.enabledPlugins?.[`${pluginName}@${marketplace}`] !== true) fail(`--channels ${channel} but --settings does not enable ${pluginName}@${marketplace}`);
const cacheRoot = join(config, "plugins", "cache", marketplace, pluginName);
const versions = existsSync(cacheRoot) ? readdirSync(cacheRoot) : [];
if (versions.length !== 1) fail(`${cacheRoot} holds ${versions.length} cached copies of the plugin (${versions.join(", ")}); the stub runs exactly one`);
const pluginDir = join(cacheRoot, versions[0]);
const server = json(join(pluginDir, ".mcp.json")).mcpServers?.[pluginName] ?? fail(`${pluginDir}/.mcp.json declares no ${pluginName} server`);

const connectorDist = fileURLToPath(new URL("../../node_modules/@cotal-ai/connector-claude-code/dist/index.js", import.meta.url));
const ready = /CLAUDE_READY_TEXTS\s*=\s*Object\.freeze\(\[\s*"((?:[^"\\]|\\.)*)"/.exec(readFileSync(connectorDist, "utf8"));
if (!ready) fail(`no CLAUDE_READY_TEXTS in ${connectorDist}: the connector changed shape, revisit the stub`);
const readyText = JSON.parse(`"${ready[1]}"`);

const cwd = process.cwd();
const session = flag("--session-id") ?? flag("--resume") ?? flag("-r") ?? fail("no --session-id or --resume: paw pins every seat's session");
const projectDir = join(config, "projects", cwd.replace(/[^a-zA-Z0-9]/g, "-"));
mkdirSync(projectDir, { recursive: true });
appendFileSync(join(projectDir, `${session}.jsonl`), "");

const out = (s) => {
  try {
    writeSync(1, s);
  } catch {}
};
out(`\x1b[2J\x1b[H ✻ Welcome to Claude Code (seat stub ${VERSION})\r\n\r\n   cwd: ${cwd}\r\n\r\n`);
out(`   Listening for channel messages from: ${channel}\r\n   messages from ${channel} inject directly in this session\r\n\r\n > \r\n\r\n  ${readyText}\r\n`);
log(`boot session=${session} plugin=${pluginDir}`);

const atRoot = (v) => v.replaceAll("${CLAUDE_PLUGIN_ROOT}", pluginDir);
const env = { ...process.env, CLAUDE_PLUGIN_ROOT: pluginDir, ...(server.env ?? {}) };
const seat = spawn(atRoot(server.command), (server.args ?? []).map(atRoot), { env, stdio: ["pipe", "pipe", "pipe"] });
seat.stderr.on("data", (d) => appendFileSync(join(config, "claude-seat-stub.mcp.log"), d));
seat.on("exit", (code, sig) => {
  log(`seat exited ${code ?? sig}`);
  process.exit(code ?? 1);
});
let id = 0;
const pending = new Map();
const rpc = (method, params) =>
  new Promise((res, rej) => {
    const n = ++id;
    const timer = setTimeout(() => (pending.delete(n), rej(new Error(`${method}: no answer in 30s`))), 30_000);
    pending.set(n, (msg) => (clearTimeout(timer), msg.error ? rej(new Error(msg.error.message)) : res(msg.result)));
    seat.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: n, method, params })}\n`);
  });
createInterface({ input: seat.stdout }).on("line", (line) => {
  let msg;
  try {
    msg = JSON.parse(line);
  } catch {
    return log(`seat non-json: ${line.slice(0, 200)}`);
  }
  if (msg.id !== undefined && (msg.result !== undefined || msg.error !== undefined)) {
    pending.get(msg.id)?.(msg);
    pending.delete(msg.id);
  } else if (msg.id !== undefined && msg.method) {
    const reply = msg.method === "ping" ? { result: {} } : { error: { code: -32601, message: `unsupported: ${msg.method}` } };
    seat.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", id: msg.id, ...reply })}\n`);
  } else if (msg.method === "notifications/claude/channel") {
    log(`channel: ${JSON.stringify(msg.params?.content ?? "").slice(0, 300)}`);
    wake();
  }
});

const hooks = (event) => {
  const file = join(pluginDir, "hooks", "hooks.json");
  if (!existsSync(file)) return [];
  return (json(file).hooks?.[event] ?? []).flatMap((g) => g.hooks ?? []).filter((h) => h.type === "command").map((h) => atRoot(h.command));
};
/** Run `event`'s hooks as Claude Code does; resolves to the additionalContext they hand the session (cotal delivers
 *  messages there too), joined. */
const runHook = (event, extra) =>
  Promise.all(
    hooks(event).map(
      (cmd) =>
        new Promise((res) => {
          const p = spawn("sh", ["-c", cmd], { env: { ...env, CLAUDE_PROJECT_DIR: cwd }, stdio: ["pipe", "pipe", "pipe"] });
          let stdout = "";
          p.stdout.on("data", (d) => (stdout += d));
          p.stderr.on("data", (d) => log(`hook ${event} stderr: ${String(d).trim().slice(0, 300)}`));
          p.on("close", () => {
            try {
              res(JSON.parse(stdout.trim() || "{}")?.hookSpecificOutput?.additionalContext);
            } catch {
              res(undefined);
            }
          });
          p.stdin.end(JSON.stringify({ session_id: session, transcript_path: join(projectDir, `${session}.jsonl`), cwd, hook_event_name: event, permission_mode: flag("--permission-mode") ?? "default", ...extra }));
        }),
    ),
  ).then((ctx) => ctx.filter(Boolean).join("\n\n"));

const callTool = async (name, args) => {
  const r = await rpc("tools/call", { name, arguments: args });
  return { error: r.isError === true, text: (r.content ?? []).map((c) => c.text ?? "").join("\n") };
};
/** cotal's delivery items: `[DM from <label>] [sender_id="…" message_id="…"] <body>`, continuation lines indented. */
const dmItems = (block) => {
  const items = [];
  for (const raw of block.split("\n")) {
    const m = /^\[DM from (.+?)\] (?:\[sender_id=("[^"]*")[^\]]*\] )?(.*)$/.exec(raw);
    if (m) items.push({ to: m[2] ? JSON.parse(m[2]) : m[1].replace(/ \(unverified name\)$/, ""), text: m[3] });
    else if (raw.startsWith("  ") && items.length) items.at(-1).text += `\n${raw.slice(2)}`;
  }
  return items;
};
/** Answer every `reply with just the word: <w>` DM in a delivered block; resolves to how many DMs it held. */
const answer = async (block, via) => {
  const items = dmItems(block);
  log(`${via} (${items.length} DM(s)): ${JSON.stringify(block.slice(0, 400))}`);
  for (const it of items) {
    const word = /reply with just the word: (\S+)/.exec(it.text)?.[1];
    if (!word) continue;
    const sent = await callTool("cotal_dm", { to: it.to, text: word });
    log(`replied ${word} to ${it.to}: ${sent.error ? "ERROR " : ""}${sent.text.slice(0, 200)}`);
  }
  return items.length;
};
let turnOpen = false;
let wakeOwed = false;
let started = false;
/** One turn: what the prompt hook hands over, then `cotal_inbox` until it holds no DM. `handed` = context a hook
 *  already delivered outside a turn (SessionStart). */
function wake(handed) {
  if (turnOpen || !started) return void (wakeOwed = true);
  turnOpen = true;
  wakeOwed = false;
  void (async () => {
    if (handed) await answer(handed, "session-start");
    const prompt = await runHook("UserPromptSubmit", { prompt: "channel" });
    if (prompt) await answer(prompt, "hook");
    for (let i = 0; i < 20; i++) {
      const r = await callTool("cotal_inbox", {});
      if (r.error) log(`cotal_inbox error: ${r.text.slice(0, 300)}`);
      if (r.error || !(await answer(r.text, "inbox"))) break;
    }
    await runHook("Stop", { stop_hook_active: false });
  })()
    .catch((e) => log(`turn failed: ${e.stack}`))
    .finally(() => {
      turnOpen = false;
      if (wakeOwed) setTimeout(() => wake(), 100);
    });
}

const shutdown = (why) => {
  log(`shutdown ${why}`);
  const hard = setTimeout(() => (seat.kill("SIGKILL"), process.exit(0)), 4000);
  Promise.race([runHook("SessionEnd", { reason: "other" }), new Promise((r) => setTimeout(r, 2000))]).then(() => {
    seat.once("exit", () => (clearTimeout(hard), process.exit(0)));
    seat.stdin.end();
  });
};
for (const sig of ["SIGTERM", "SIGHUP", "SIGINT"]) process.on(sig, () => shutdown(sig));
if (process.stdin.isTTY) process.stdin.setRawMode(true);
process.stdin.on("data", () => {});
process.stdin.on("end", () => shutdown("stdin end"));

/** claude's own verdict on the channel, in its MCP log for the plugin's server (what paw's channelRegistration reads):
 *  registered when the server declares the `claude/channel` capability, as claude registers it. */
const logChannelVerdict = (capabilities) => {
  const cache = process.platform === "darwin" ? join(homedir(), "Library", "Caches", "claude-cli-nodejs") : join(process.env.XDG_CACHE_HOME || join(homedir(), ".cache"), "claude-cli-nodejs");
  const dir = join(cache, cwd.replace(/[^a-zA-Z0-9]/g, "-"), `mcp-logs-plugin-${pluginName}-${pluginName}`);
  mkdirSync(dir, { recursive: true });
  const debug = capabilities?.experimental?.["claude/channel"] ? "Channel notifications registered" : "Channel notifications skipped: the server declares no claude/channel capability";
  appendFileSync(join(dir, `${new Date().toISOString().replace(/[:.]/g, "-")}.jsonl`), `${JSON.stringify({ debug, timestamp: new Date().toISOString(), sessionId: session, cwd })}\n`);
  log(debug);
};

try {
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "claude-code", version: VERSION.split(" ")[0] } });
  logChannelVerdict(init?.capabilities);
  seat.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`);
  await rpc("tools/list", {});
  const handed = await runHook("SessionStart", { source: flag("--resume") ? "resume" : "startup" });
  log("seat initialized");
  started = true;
  wake(handed);
} catch (e) {
  log(`seat start failed: ${e.stack}`);
  process.exit(1);
}
