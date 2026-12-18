/** nodecode 0.1.23 accepts ACP mcpServers but doesn't connect to them. Own the host's
 *  stdio shim here and give this session (not the shared organism's env) a local tool path. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { createInterface } from "node:readline";

const dir = mkdtempSync("/tmp/paw-nc-"); // 0700; short enough for Darwin's sockaddr_un
const socket = `${dir}/tools.sock`;
const children = new Set();
let stopping = false;
function stop(error) {
  if (stopping) return;
  stopping = true;
  if (error) console.error(`[paw-nodecode] ${error.message}`);
  process.exitCode = error ? 1 : 0;
  if (!children.size) process.exit();
  for (const child of children) child.kill();
  // The host cancels its 500ms process-group kill as soon as we exit.
  setTimeout(() => {
    for (const child of children) child.kill("SIGKILL");
  }, 250);
}
process.on("exit", () => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(dir, { recursive: true, force: true });
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => stop());
process.stdin.on("end", () => stop());
process.stdout.on("error", stop);

function start(command, args, env) {
  const child = spawn(command, args, { env, stdio: ["pipe", "pipe", "inherit"] });
  children.add(child);
  child.on("error", stop);
  child.stdin.on("error", stop);
  child.stdout.on("error", stop);
  child.stdout.on("end", () => stop(new Error(`${command} closed stdout`)));
  child.on("close", (code, signal) => {
    children.delete(child);
    if (!stopping) stop(new Error(`${command} exited (${signal ?? code})`));
    if (!children.size) process.exit();
  });
  return child;
}

// One JSON-RPC stream, concurrent calls (cotal_invoke can take two minutes).
function mcpClient({ command, args, env }) {
  const shim = start(command, args, { ...process.env, ...Object.fromEntries(env.map(({ name, value }) => [name, value])) });
  const pending = new Map();
  let next = 0;
  createInterface({ input: shim.stdout }).on("line", (line) => {
    const { id, result, error } = JSON.parse(line);
    const call = pending.get(id);
    if (!call) return;
    pending.delete(id);
    clearTimeout(call.timer);
    if (error) call.reject(new Error(error.message));
    else call.resolve(result);
  });
  return (method, params) => {
    const id = method === "notifications/initialized" ? undefined : ++next;
    shim.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    if (id === undefined) return;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`cotal ${method} timed out`));
      }, 135_000);
      pending.set(id, { resolve, reject, timer });
    });
  };
}

async function serveTools(servers) {
  const [entry] = servers;
  if (servers.length !== 1 || entry.name !== "cotal" || !entry.command) throw new Error("expected the ACP host's cotal stdio shim");
  const rpc = mcpClient(entry);
  await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "paw-nodecode", version: "1" } });
  rpc("notifications/initialized", {});
  const { tools } = await rpc("tools/list", {});
  const names = new Set(tools.map((t) => t.name));
  if (!names.has("cotal_dm")) throw new Error("cotal_dm missing from the ACP seat");
  const server = createServer(async (req, res) => {
    res.setHeader("Content-Type", "application/json");
    try {
      if (req.method === "GET" && req.url === "/tools") return res.end(JSON.stringify(tools));
      const name = req.url.slice(1);
      if (req.method !== "POST" || !names.has(name)) throw new Error("GET /tools or POST /<tool-name>");
      let body = "";
      for await (const chunk of req.setEncoding("utf8")) {
        body += chunk;
        if (body.length > 4 * 1024 * 1024) throw new Error("tool arguments too large");
      }
      const result = await rpc("tools/call", { name, arguments: JSON.parse(body) });
      res.writeHead(result.isError ? 422 : 200).end(JSON.stringify(result));
    } catch (error) {
      res.writeHead(400).end(JSON.stringify({ error: error.message }));
    }
  });
  server.listen(socket);
  await once(server, "listening");
}

const curl = `curl -sS --unix-socket ${socket}`;
const instructions = `Paw transport: plain text is private. To reply, use sh to call this session's cotal tools, e.g. ${curl} http://localhost/cotal_dm -d '{"to":"SENDER","text":"REPLY"}'. Replace the placeholders and quote JSON safely. For other tools and schemas: ${curl} http://localhost/tools. POST JSON to /<tool-name>. Never share the socket path.\n\n`;

const agent = start(process.argv[2], ["acp"], process.env);
agent.stdout.pipe(process.stdout);
try {
  for await (const line of createInterface({ input: process.stdin })) {
    const msg = JSON.parse(line);
    if (msg.method === "session/new") {
      await serveTools(msg.params.mcpServers);
      msg.params.mcpServers = []; // never forward the seat's bearer token
    } else if (msg.method === "session/prompt") {
      msg.params.prompt.unshift({ type: "text", text: instructions });
    }
    if (!agent.stdin.write(JSON.stringify(msg) + "\n")) await once(agent.stdin, "drain");
  }
} catch (error) {
  stop(error);
}
