/**
 * The broker tunnel against a REAL WireGuard peer and broker (docs/notes/remote-mesh.md#wireguard-tunnel), isolated:
 * a throwaway PAW_HOME and test space whose record dials `tls://127.0.0.1:<free port>` through wireproxy to the
 * broker's private address. No credentials exist for the test space there, so nothing authenticates: the run proves
 * the transport — the supervised tunnel comes up, carries the broker's INFO and a TLS handshake VERIFIED as the
 * broker's hostname, survives its client being killed, and `paw doctor` (the real CLI) reports it.
 *
 *   E2E_WG_CONFIG=<wg-quick conf, 0600, read by wireproxy only> E2E_WG_TARGET=<app>.internal:4222 \
 *   E2E_TLS_SERVERNAME=<broker cert hostname> node scripts/e2e-broker-tunnel.ts
 *
 * Never touches a live space, its daemons or its record; the WireGuard config is used by path, never read here.
 * Refuses to run while ANY wireproxy of this user runs (a live tunnel on the same peer key would be degraded: two
 * clients on one peer fight over the endpoint). SIGINT/SIGTERM/SIGHUP or a crash still stop the test's tunnel.
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const need = (k: string): string => {
  const v = process.env[k]?.trim();
  if (!v) throw new Error(`e2e-broker-tunnel: set ${k}`);
  return v;
};
const wgConfig = need("E2E_WG_CONFIG");
const target = need("E2E_WG_TARGET");
const servername = need("E2E_TLS_SERVERNAME");
const REPO = fileURLToPath(new URL("..", import.meta.url));
const dir = realpathSync(mkdtempSync(join(tmpdir(), "paw-e2e-tunnel-")));
const space = `test-tunnel-${process.pid}`;
process.env.PAW_HOME = join(dir, "home");
delete process.env.PAW_TLS_SERVERNAME;

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const port = await new Promise<number>((resolve) => {
  const s = net.createServer().listen(0, "127.0.0.1", () => {
    const p = (s.address() as net.AddressInfo).port;
    s.close(() => resolve(p));
  });
});

const t = await import("../src/broker-tunnel.ts");
const running = t.wireproxyProcs();
if (running.length) {
  console.error(`e2e-broker-tunnel: refused — a wireproxy already runs (pid ${running.map((p) => p.pid).join(", ")}); it may be a live tunnel on this peer, and a second client would degrade it. Stop it first.`);
  rmSync(dir, { recursive: true, force: true });
  process.exit(2);
}
// Whatever ends this run, the test's supervisor and wireproxy (on the REAL peer key) must not outlive it.
const killNow = () => {
  for (const p of [...t.tunnelProcs(space)].sort((a, b) => Number(b.supervisor) - Number(a.supervisor)))
    try {
      process.kill(p.pid, "SIGKILL");
    } catch {}
};
process.on("exit", killNow);
for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const)
  process.on(sig, () => {
    void t.stopBrokerTunnel(space, `e2e ${sig}`).finally(() => {
      rmSync(dir, { recursive: true, force: true });
      process.exit(130);
    });
  });
const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
const doctor = () => {
  const r = spawnSync(process.execPath, [join(REPO, "bin", "paw.ts"), "doctor", "--space", space, "--json"], {
    env: { ...process.env, PAW_SPACE: space, PAW_RELEASE: "dev", COTAL_HOME: join(dir, "cotal"), NODE_OPTIONS: "" },
    encoding: "utf8",
    timeout: 60_000,
  });
  const rows = (JSON.parse(r.stdout) as { checks: Array<{ id: string; space?: string; status: string; fact: string }> }).checks;
  return (id: string) => rows.find((x) => x.id === id && x.space === space);
};

try {
  writeRemoteMesh({ space, server: `tls://127.0.0.1:${port}`, root: dir, tlsServername: servername, tunnel: { wgConfig, target }, ts: new Date().toISOString() });
  const d0 = doctor()("broker.tunnel");
  ok("1 doctor before start: the tunnel is down with the space", d0?.status === "ok" && /down with the space/.test(d0.fact), d0?.fact);

  const t0 = Date.now();
  const started = await t.ensureBrokerTunnel(space);
  const procs = t.tunnelProcs(space);
  ok("2 ensureBrokerTunnel starts wireproxy under its supervisor", started === "started" && procs.filter((p) => p.supervisor).length === 1 && procs.filter((p) => !p.supervisor).length === 1, `${Date.now() - t0}ms`);

  const samples: number[] = [];
  let bad = 0;
  for (let i = 0; i < 10; i++) {
    const p = await t.probeTunnel(port, servername);
    if (p.ok) samples.push(p.infoMs + p.tlsMs);
    else bad++;
  }
  samples.sort((a, b) => a - b);
  ok("3 the broker's INFO then a TLS handshake verified as its hostname, 10/10", bad === 0, `p50 ${samples[5]}ms max ${samples.at(-1)}ms`);
  const wrong = await t.probeTunnel(port, "not-the-broker.example");
  ok("3b control: the same handshake as another name is refused", !wrong.ok && /TLS as not-the-broker\.example failed/.test(wrong.why), wrong.ok ? "" : wrong.why);

  const d1 = doctor();
  ok("4 doctor: broker.tunnel answers, TLS verified", d1("broker.tunnel")?.status === "ok" && /answers, TLS verified as/.test(d1("broker.tunnel")!.fact), d1("broker.tunnel")?.fact);
  ok("4b doctor: the space's broker row answers over TLS through the tunnel (paw's own connect diagnosis, pinned name)", d1("broker")?.status === "ok", d1("broker")?.fact);

  const client = procs.find((p) => !p.supervisor)!.pid;
  process.kill(client, "SIGKILL");
  const k0 = Date.now();
  let back = false;
  while (Date.now() - k0 < 30_000) {
    await sleep(250);
    const now = t.tunnelProcs(space).filter((p) => !p.supervisor);
    if (now.length && now[0]!.pid !== client && (await t.probeTunnel(port, servername, 3000)).ok) {
      back = true;
      break;
    }
  }
  ok("5 wireproxy SIGKILLed → restarted by the supervisor, verified TLS again", back, `${Date.now() - k0}ms`);
  ok("5b the restart is in the tunnel log", t.recentRestarts(space) === 1);
  const d2 = doctor()("broker.tunnel");
  ok("5c doctor counts it", d2?.status === "ok" && /1 restart in the last hour/.test(d2.fact), d2?.fact);
} finally {
  await t.stopBrokerTunnel(space, "e2e teardown");
  ok("6 teardown: no tunnel process left", t.tunnelProcs(space).length === 0);
  rmSync(dir, { recursive: true, force: true });
}
process.exit(fails ? 1 : 0);
