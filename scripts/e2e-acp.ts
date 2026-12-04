/**
 * END-TO-END: `agent: acp` seats on a REAL, ISOLATED cotal 0.192 mesh — paw's manager runs the vendored
 * cotal-connector-acp with a scripted ACP agent (no login, nothing of the operator's), on both seat hosts.
 *
 *   1 the default host: `paw start` comes up on the pinned Rust binary ($PAW_HOME/bin/cotal-acp-host-<rev12>)
 *   2 `paw status` shows it live + idle with harness acp
 *   3 a DM reaches the agent as a session/prompt, the first one carrying paw's brief
 *   4 `paw stop` takes it down through 0.192's control exchange: the host process and its launch artifacts are gone
 *   5 `paw start` revives it and a DM reaches the new session
 *   6 `acpHost: ts`: the plugin's node host comes up, gets a DM, stops
 *
 *   PAW_HOME=$(mktemp -d /tmp/pw.XXXX) && COTAL_ACP_REPO=<cotal-connector-acp checkout> \
 *     node bin/paw.mjs acp-host install   # the pinned Rust host, into that PAW_HOME
 *   PAW_HOME=… PAW_SPACE=acp-test-$$ PAW_RELEASE=dev PAW_COTAL_ROOT=$(mktemp -d) PAW_BEADS_DIR=$(mktemp -d) \
 *     node scripts/e2e-acp.ts             # needs nats-server on PATH
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import "../src/broker-guard-nats.ts"; // stop() asks the manager through paw's patched core, which needs the guard

const space = process.env.PAW_SPACE ?? "";
if (!process.env.PAW_HOME || !space.startsWith("acp-test-") || process.env.PAW_RELEASE !== "dev" || !process.env.PAW_COTAL_ROOT || !process.env.PAW_BEADS_DIR)
  throw new Error("isolated run only: PAW_HOME, PAW_SPACE=acp-test-*, PAW_RELEASE=dev, PAW_COTAL_ROOT, PAW_BEADS_DIR");
const REPO = fileURLToPath(new URL("..", import.meta.url));

const { acpHostBinPath, isExecutable } = await import("../src/acp-host.ts");
const hostBin = acpHostBinPath();
if (!isExecutable(hostBin)) throw new Error(`e2e:acp needs the pinned Rust host at ${hostBin} — run \`node bin/paw.mjs acp-host install\` with this PAW_HOME first`);

const freePort = () =>
  new Promise<number>((r) => {
    const s = createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });

const work = realpathSync(mkdtempSync(join(tmpdir(), "acp-e2e-")));
/** The scripted ACP agent: records every message it receives to $FAKE_RECORD, ends each turn at once. */
const FAKE_ACP = `#!/usr/bin/env node
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
createInterface({ input: process.stdin }).on("line", (line) => {
  const msg = JSON.parse(line);
  appendFileSync(process.env.FAKE_RECORD, line + "\\n");
  if (msg.id !== undefined && msg.method === undefined) return;
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true, sse: false } }, authMethods: [] } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess-" + process.pid } });
  if (msg.method === "session/prompt") return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "no " + msg.method } });
}).on("close", () => process.exit(0));
`;
const fakeAgent = join(work, "fake-acp.mjs");
writeFileSync(fakeAgent, FAKE_ACP);
chmodSync(fakeAgent, 0o755);

const port = await freePort();
process.env.PAW_SERVER = `nats://127.0.0.1:${port}`;
process.env.PAW_RUNTIME = "pty";
delete process.env.PAW_COTAL_HUB;
const nats = spawn("nats-server", ["-js", "-p", String(port), "-a", "127.0.0.1", "-sd", mkdtempSync(join(tmpdir(), "acpjs-"))], { stdio: "ignore" });

const { CotalEndpoint } = await import("@cotal-ai/core");
const { removeMesh } = await import("@cotal-ai/workspace");
const { stop, managerProcs, mailboxProcs } = await import("../src/lifecycle.ts");
const { ensurePersonaFile, setFolderName, setPersonaKeys } = await import("../src/addressing.ts");

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const until = async <T>(fn: () => T | undefined | Promise<T | undefined>, ms: number, every = 500): Promise<T | undefined> => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(every)) {
    const v = await fn();
    if (v) return v;
  }
  return undefined;
};
const paw = (...args: string[]) => {
  const r = spawnSync(process.execPath, [join(REPO, "bin/paw.mjs"), ...args, "--space", space], { env: process.env, encoding: "utf8", timeout: 300_000 });
  return { code: r.status, out: r.stdout ?? "", err: r.stderr ?? "" };
};
const tail = (s: string, n = 4) => s.trim().split("\n").slice(-n).join(" | ");
type Row = { name: string; live?: boolean; mesh?: string; harness?: string };
const statusRow = (name: string): Row | undefined => {
  const r = paw("status", "--json");
  try {
    return (JSON.parse(r.out) as { rows: Row[] }).rows.find((x) => x.name === name);
  } catch {
    return undefined;
  }
};
const liveIdle = (name: string) => until(() => (statusRow(name)?.live && statusRow(name)?.mesh === "idle" ? statusRow(name) : undefined), 120_000, 1500);
/** `ps` lines naming `pattern` (a seat's launch-artifact watcher shell names it too, so callers pick by argv). */
const procs = (pattern: string) => (spawnSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" }).stdout ?? "").split("\n").map((l) => l.trim()).filter((l) => l.includes(pattern));
const argv0 = (line: string) => line.replace(/^\d+\s+/, "").split(" ")[0];
type Rec = { method?: string; params?: { prompt?: Array<{ text?: string }> } };
const records = (file: string): Rec[] => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l) as Rec) : []);
const promptText = (r: Rec) => (r.params?.prompt ?? []).map((p) => p.text ?? "").join("\n");

function persona(name: string, extra: Record<string, string> = {}): string {
  const folder = realpathSync(mkdtempSync(join(tmpdir(), `acp-${name}-`)));
  const record = join(work, `${name}.ndjson`);
  setFolderName(space, folder, name);
  ensurePersonaFile(space, name, { brief: `You are ${name}, a test agent.` });
  setPersonaKeys(space, name, {
    agent: "acp",
    acpCommand: `'${JSON.stringify([process.execPath, fakeAgent])}'`,
    acpEnv: `'${JSON.stringify({ FAKE_RECORD: record })}'`,
    shareTools: "none",
    ...extra,
  });
  return record;
}

let prober: InstanceType<typeof CotalEndpoint> | undefined;
const dm = async (name: string, word: string, record: string) => {
  const pr = await until(() => prober!.getRoster().find((p) => p.card.name === name && p.status !== "offline"), 60_000, 200);
  if (!pr) return undefined;
  await prober!.unicast(pr.card.id, `say ${word}`);
  return until(() => records(record).find((r) => r.method === "session/prompt" && promptText(r).includes(word)), 60_000, 300);
};

try {
  await until(() => spawnSync("nc", ["-z", "127.0.0.1", String(port)]).status === 0 || undefined, 10_000, 100);
  prober = new CotalEndpoint({ space, servers: process.env.PAW_SERVER!, channels: ["general"], consume: true, registerPresence: true, watchPresence: true, card: { name: "prober", kind: "endpoint", id: "prober" } });
  prober.on("error", () => {});
  prober.on("message", (_m: unknown, d: { ack(): void }) => d.ack());

  // ── 1-2 the Rust host ─────────────────────────────────────────────────────────────────────────
  const R = "acprs";
  const rRec = persona(R);
  const st = paw("start", R);
  ok("paw start of an agent: acp persona (default host)", st.code === 0, tail(st.out + st.err));
  await prober.start();
  ok("…live + idle on the mesh, harness acp", (await liveIdle(R))?.harness === "acp", JSON.stringify(statusRow(R)));
  const rHost = procs(hostBin);
  ok("…the seat runs on the pinned Rust host", rHost.some((l) => argv0(l) === hostBin), rHost.join(" | "));
  const rDirs = rHost.flatMap((l) => l.match(/\/\S+\/cotal-(?:ctl|launch)-[^\s/]+/g) ?? []);
  // The seat removes its launch material once read; the control socket's private dir lives as long as the seat.
  ok("…under cotal's artifact watcher, with its control dir and launch material (kept through nice)", rDirs.length === 2 && rDirs.some((d) => /cotal-ctl-/.test(d) && existsSync(d)), rDirs.map((d) => `${d}:${existsSync(d)}`).join(" "));
  ok("…which started the scripted agent", records(rRec).some((r) => r.method === "initialize") && records(rRec).some((r) => r.method === "session/new"));

  // ── 3 DM → session/prompt ───────────────────────────────────────────────────────────────────
  const p1 = await dm(R, "MARK-ONE", rRec);
  ok("a DM reaches the agent as a session/prompt", !!p1, JSON.stringify(records(rRec).map((r) => r.method)));
  const first = records(rRec).find((r) => r.method === "session/prompt");
  ok("…the first prompt carries paw's brief", !!first && promptText(first).includes(`You are "${R}", a paw agent`));

  // ── 4 stop through the control exchange ────────────────────────────────────────────────────
  const sp = paw("stop", R);
  ok("paw stop", sp.code === 0, tail(sp.out + sp.err));
  ok("…it is down", !!(await until(() => (statusRow(R)?.live === false ? true : undefined), 60_000, 1000)), JSON.stringify(statusRow(R)));
  ok("…its control dir and launch material are removed", !!(await until(() => (rDirs.every((d) => !existsSync(d)) ? true : undefined), 30_000, 500)), rDirs.filter((d) => existsSync(d)).join(" "));
  ok("…and its Rust host is gone", !!(await until(() => (procs(hostBin).length === 0 ? true : undefined), 30_000, 500)), procs(hostBin).join(","));

  // ── 5 revive ───────────────────────────────────────────────────────────────────────────────
  const st2 = paw("start", R);
  ok("paw start revives it", st2.code === 0, tail(st2.out + st2.err));
  ok("…live + idle again", !!(await liveIdle(R)), JSON.stringify(statusRow(R)));
  ok("a DM after the revival reaches the new session", !!(await dm(R, "MARK-TWO", rRec)));

  // ── 6 acpHost: ts ──────────────────────────────────────────────────────────────────────────
  const T = "acpts";
  const tRec = persona(T, { acpHost: "ts" });
  const st3 = paw("start", T);
  ok("paw start of an acpHost: ts persona", st3.code === 0, tail(st3.out + st3.err));
  ok("…live + idle", !!(await liveIdle(T)), JSON.stringify(statusRow(T)));
  const tHost = procs("cotal-connector-acp/dist/host.js");
  ok("…on the plugin's node host", tHost.some((l) => argv0(l) === process.execPath), tHost.join(" | "));
  ok("a DM reaches the node-hosted agent", !!(await dm(T, "MARK-THREE", tRec)));
  const sp3 = paw("stop", T);
  ok("paw stop of the node-hosted seat", sp3.code === 0 && !!(await until(() => (statusRow(T)?.live === false ? true : undefined), 60_000, 1000)), tail(sp3.out + sp3.err));
  ok("…and its node host is gone", !!(await until(() => (procs("cotal-connector-acp/dist/host.js").length === 0 ? true : undefined), 30_000, 500)));
} finally {
  await prober?.stop().catch(() => {});
  await stop({ space }).catch((e) => console.error("stop:", (e as Error).message));
  await sleep(2000);
  ok("down: manager + mailbox gone", managerProcs(space).length === 0 && mailboxProcs(space).length === 0);
  removeMesh(space);
  nats.kill("SIGTERM");
}
console.log(fails ? `\n${fails} FAILED` : "\ne2e passed");
process.exit(fails ? 1 : 0);
