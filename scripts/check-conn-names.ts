/**
 * Every broker connection paw opens carries a client name (src/broker-guard.ts connName), so the broker's monitoring
 * (/connz) can say whose a connection is:
 *   N1 an unnamed connect is named `paw:<role>@<machine>` — the role from argv, the env (a seat's), or setConnRole
 *   N2 a named connect keeps its own name
 *   N3 roleOfArgv: paw verbs, cotald supervise → manager, a dir's daemon entry → the dir
 *   N4 no secrets or user content: odd characters are cleaned, parts are capped
 * Against a PRIVATE nats-server (random port, its own monitor port) — never 127.0.0.1:4222 or a shared broker.
 * NATS_SERVER overrides the nats-server binary.
 *   node scripts/check-conn-names.ts
 */
import { spawn } from "node:child_process";
import { readdirSync } from "node:fs";
import net from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("..", import.meta.url));
for (const k of ["PAW_CONN_ROLE", "PAW_CONN_MACHINE", "PAW_MACHINE"]) delete process.env[k];
await import("../src/broker-guard-nats.ts");
const { connect } = await import("@nats-io/transport-node");
const { connName, roleOfArgv, setConnMachine, setConnRole, CONN_ROLE_ENV } = await import("../src/broker-guard.ts");

const NATS =
  process.env.NATS_SERVER ??
  (() => {
    const pnpm = join(REPO, "node_modules", ".pnpm");
    const dir = readdirSync(pnpm).find((d) => d.startsWith(`@eplightning+nats-server-${process.platform}-${process.arch}@`));
    if (!dir) throw new Error("no nats-server: set NATS_SERVER");
    return join(pnpm, dir, "node_modules", "@eplightning", `nats-server-${process.platform}-${process.arch}`, "bin", "nats-server");
  })();

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const freePort = () =>
  new Promise<number>((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as net.AddressInfo).port;
      s.close(() => r(p));
    });
  });

// N3, N4 — pure.
ok("N3 paw verb", roleOfArgv(["node", "/r/bin/paw.ts", "status"]) === "status");
ok("N3 bare paw", roleOfArgv(["node", "/r/bin/paw.ts"]) === "cli");
ok("N3 cotald supervise → manager", roleOfArgv(["node", "/r/bin/cotald.ts", "supervise", "--space", "s"]) === "manager");
ok("N3 cotald up", roleOfArgv(["node", "/r/bin/cotald.ts", "up"]) === "cotald-up");
ok("N3 hub daemon → hub", roleOfArgv(["node", "/r/src/hub/daemon.mjs"]) === "hub");
ok("N3 other script", roleOfArgv(["node", "/x/mcp.cjs"]) === "mcp");
ok("N3 env role beats argv", connName(["node", "/x/mcp.cjs"], { [CONN_ROLE_ENV]: "seat-claude", PAW_CONN_MACHINE: "box" }, "h") === "paw:seat-claude@box");
ok("N3 hostname's first label when no machine is set", connName(["node", "/r/bin/paw.ts", "dm"], {}, "aleks-mini.local") === "paw:dm@aleks-mini");
ok("N3 PAW_MACHINE when no PAW_CONN_MACHINE", connName(["node", "/r/bin/paw.ts", "dm"], { PAW_MACHINE: "fly-agents" }, "683e51") === "paw:dm@fly-agents");
const odd = connName(["node", "/r/bin/paw.ts", "a b/../$(x)".repeat(10)], { PAW_CONN_MACHINE: "m" }, "h");
ok("N4 odd characters cleaned, part capped", /^paw:[A-Za-z0-9._-]{1,40}@m$/.test(odd), odd);

// N1, N2 — against a private broker.
const [port, mon] = [await freePort(), await freePort()];
const srv = spawn(NATS, ["-a", "127.0.0.1", "-p", String(port), "-m", String(mon)], { stdio: "ignore" });
const server = `nats://127.0.0.1:${port}`;
const connz = async (): Promise<string[]> => {
  const r = await fetch(`http://127.0.0.1:${mon}/connz`);
  return ((await r.json()) as { connections?: Array<{ name?: string }> }).connections?.map((c) => c.name ?? "") ?? [];
};
try {
  for (let i = 0; ; i++) {
    try {
      await connz();
      break;
    } catch (e) {
      if (i > 50) throw new Error(`private nats-server never came up (monitor :${mon}): ${(e as Error).message}`);
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  setConnRole("check");
  setConnMachine("test.box!");
  const unnamed = await connect({ servers: server });
  const named = await connect({ servers: server, name: "cotal:intern" });
  const names = await connz();
  ok("N1 unnamed connect gets paw:<role>@<machine>", names.includes("paw:check@test.box"), JSON.stringify(names));
  ok("N2 named connect untouched", names.includes("cotal:intern"), JSON.stringify(names));
  ok("N1/N2 every connection named", names.length === 2 && names.every(Boolean), JSON.stringify(names));
  await unnamed.close();
  await named.close();
} finally {
  srv.kill("SIGKILL");
}
if (fails) {
  console.error(`check:conn-names: ${fails} failed`);
  process.exit(1);
}
console.log("check:conn-names: ok");
