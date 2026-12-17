/**
 * `paw mesh` — which spaces live on a REMOTE broker (src/remote-mesh.ts).
 *
 *   paw mesh [ls] [--json]                                   list remote records
 *   paw mesh add <space> --server tls://host:port --root <dir> [--as <name>] [--tls-servername <name>]
 *                [--wg-config <file> --wg-target <host:port>] [--force]
 *   paw mesh set <space> [--as <name>] [--fly-app <app>]      your mesh name there / the Fly app running its broker
 *   paw mesh rm <space>
 *   paw mesh log <space> [-n <lines>]                        the space's broker tunnel log, key-redacted
 *   paw mesh probe <space> [--n N] [--every S]               an on-demand soak of the broker link (src/broker-link.ts)
 *
 * `--as` is the operator's mesh name on the space (src/names.ts `humanPeer`) — default `you`. On a
 * SHARED broker every operator's mailbox would otherwise register as `you`; pick a distinct one.
 *
 * `--fly-app` names the Fly app that runs the space's broker, so `paw doctor` (broker.creds) can read the broker's
 * own daemon creds over `fly ssh`. Never derived from the server's hostname.
 *
 * `--tls-servername` is the name on the broker's certificate when `--server` reaches it at an address the certificate
 * does not carry (a tailnet IP): every connection to that server is verified as that name. It belongs to the server, so
 * a re-add (`--force`) without it drops it. → docs/notes/remote-mesh.md#tls-server-name
 *
 * `--wg-config` + `--wg-target` reach the broker through a WireGuard tunnel paw supervises (src/broker-tunnel.ts):
 * wireproxy forwards `--server`'s port on 127.0.0.1 to `--wg-target`, the broker's private address. Needs
 * `--server tls://127.0.0.1:<port>` and `--tls-servername`; the config must be 0600 and yours. Belongs to the server
 * too: a re-add without them drops the tunnel. → docs/notes/remote-mesh.md#wireguard-tunnel
 *
 * `--root` is a directory whose `.cotal/auth/auth.json` is the space's account signer — the file
 * `cotal auth signer --out` (before cotal 0.100: `cotal mint --signer`) writes on the box that runs the broker. It is a bearer secret: paw checks it
 * loads for this space and is private to you (0600), and never prints it. Local only: no broker is
 * dialled here — the first command that needs the space (ensure()) proves the link.
 */
import { registry, type Command } from "@cotal-ai/core";
import { HUMAN_PEER } from "../names.ts";
import { DEFAULT_SPACE } from "../space.ts";
import { checkTlsServername } from "../broker-guard.ts";
import { checkTunnelServer, checkTunnelTarget, checkWgConfigFile, checkWgConfigPath } from "../broker-tunnel-spec.ts";
import { checkFlyApp, checkHumanName, checkRemoteServer, checkSpaceName, listRemoteMeshes, readRemoteMesh, removeRemoteMesh, writeRemoteMesh } from "../remote-mesh.ts";
import { writeJson } from "../stdout.ts";
import { checkSignerRoot } from "../signer-root.ts";
import { readAgentType, readSandbox } from "../session.ts";
import { kitBinPath, kitTlsFlagProblem } from "../kit.ts";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export { checkSignerRoot };

const USAGE = "mesh [ls [--json]] | mesh add <space> --server tls://host:port --root <dir> [--as <name>] [--tls-servername <name>] [--wg-config <file> --wg-target <host:port>] [--force] | mesh set <space> [--as <name>] [--fly-app <app>] | mesh rm <space> | mesh log <space> [-n <lines>] | mesh probe <space> [--n N] [--every S]";

export interface MeshArgs {
  verb: "ls" | "add" | "set" | "rm" | "log" | "probe";
  space?: string;
  server?: string;
  root?: string;
  /** `--as`: the operator's mesh name on this space (validated by checkHumanName). */
  human?: string;
  /** `--fly-app`: the Fly app running this space's broker (validated by checkFlyApp). */
  flyApp?: string;
  /** `--tls-servername`: the name the broker's certificate carries, when `server` dials an address it doesn't. */
  tlsServername?: string;
  /** `--wg-config`: the WireGuard config the space's broker tunnel uses (absolute; 0600 checked at add). */
  wgConfig?: string;
  /** `--wg-target`: the broker's private host:port inside that WireGuard network. */
  wgTarget?: string;
  /** `-n`: how many tunnel log lines `mesh log` shows. */
  lines?: number;
  /** `--n`: how many probes `mesh probe` runs (default {@link PROBE_DEFAULT_N}). */
  probes?: number;
  /** `--every`: seconds between `mesh probe`'s probes (default {@link PROBE_DEFAULT_EVERY_S}). */
  everyS?: number;
  force: boolean;
  json: boolean;
}

/** The space's personas a TLS server name strands (a tunnel's `tls://127.0.0.1:<port>`, a pinned address — #187): kit
 *  agents whose kit binary (the host one, or the linux one in the VM) predates `--tls-servername`. Sandboxed claude
 *  seats are not stranded any more: the gateway + VM loopback relays carry them to the tunnel. Read from
 *  `<PAW_HOME>/spaces/<space>/personas/*.md`. */
export function tlsStrandedPersonas(space: string, home = process.env.PAW_HOME?.trim() || join(homedir(), ".paw"), env: NodeJS.ProcessEnv = process.env): Array<{ name: string; why: string }> {
  const dir = join(home, "spaces", space, "personas");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith(".md"))
    .sort()
    .flatMap((f) => {
      const file = join(dir, f);
      if (readAgentType(file) !== "kit") return [];
      const sandboxed = readSandbox(file) !== undefined;
      const host = kitBinPath(env);
      if (!sandboxed && !existsSync(host)) return [];
      const why = kitTlsFlagProblem(sandboxed, host, env);
      return why ? [{ name: f.slice(0, -3), why }] : [];
    });
}

/** bin/paw.ts appends the current `--space`; a positional space wins over it. */
export function parseMeshArgs(argv: string[]): MeshArgs {
  const out: MeshArgs = { verb: "ls", force: false, json: false };
  const pos: string[] = [];
  let flagSpace: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    const value = (): string => {
      const v = argv[++i];
      if (v === undefined || v.startsWith("-")) throw new Error(`paw: ${a} needs a value — ${USAGE}`);
      return v;
    };
    if (a === "--server") out.server = value();
    else if (a === "--root") out.root = value();
    else if (a === "--as") out.human = checkHumanName(value());
    else if (a === "--fly-app") out.flyApp = checkFlyApp(value());
    else if (a === "--tls-servername") out.tlsServername = checkTlsServername(value(), "--tls-servername");
    else if (a === "--wg-config") out.wgConfig = checkWgConfigPath(value(), "--wg-config");
    else if (a === "--wg-target") out.wgTarget = checkTunnelTarget(value(), "--wg-target");
    else if (a === "--space") flagSpace = value();
    else if (a === "--force") out.force = true;
    else if (a === "-n") {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1) throw new Error(`paw: -n needs a positive line count — ${USAGE}`);
      out.lines = n;
    }
    else if (a === "--n") {
      const n = Number(value());
      if (!Number.isInteger(n) || n < 1) throw new Error(`paw: --n needs a positive probe count — ${USAGE}`);
      out.probes = n;
    } else if (a === "--every") {
      const v = Number(value());
      if (!Number.isFinite(v) || v < 0) throw new Error(`paw: --every needs seconds (≥ 0) — ${USAGE}`);
      out.everyS = v;
    }
    else if (a === "--json") out.json = true;
    else if (a.startsWith("-")) throw new Error(`paw: unknown flag "${a}" — ${USAGE}`);
    else pos.push(a);
  }
  const verb = pos.shift() ?? "ls";
  if (verb !== "ls" && verb !== "add" && verb !== "set" && verb !== "rm" && verb !== "log" && verb !== "probe") throw new Error(`paw: unknown \`mesh ${verb}\` — ${USAGE}`);
  out.verb = verb;
  if (pos.length > 1) throw new Error(`paw: unexpected "${pos[1]}" — ${USAGE}`);
  out.space = pos[0] ?? (verb === "ls" ? undefined : flagSpace);
  if (verb !== "add" && (out.server || out.root || out.force || out.tlsServername || out.wgConfig || out.wgTarget))
    throw new Error(`paw: --server/--root/--tls-servername/--wg-config/--wg-target/--force belong to \`paw mesh add\` — ${USAGE}`);
  if (out.lines !== undefined && verb !== "log") throw new Error(`paw: -n belongs to \`paw mesh log\` — ${USAGE}`);
  if ((out.probes !== undefined || out.everyS !== undefined) && verb !== "probe") throw new Error(`paw: --n/--every belong to \`paw mesh probe\` — ${USAGE}`);
  if ((out.wgConfig === undefined) !== (out.wgTarget === undefined)) throw new Error(`paw: --wg-config and --wg-target go together — ${USAGE}`);
  if (out.human !== undefined && verb !== "add" && verb !== "set") throw new Error(`paw: --as belongs to \`paw mesh add\` / \`paw mesh set\` — ${USAGE}`);
  if (out.flyApp !== undefined && verb !== "add" && verb !== "set") throw new Error(`paw: --fly-app belongs to \`paw mesh add\` / \`paw mesh set\` — ${USAGE}`);
  if (verb === "set" && out.human === undefined && out.flyApp === undefined) throw new Error(`paw: \`paw mesh set\` needs --as <name> and/or --fly-app <app> — ${USAGE}`);
  return out;
}

async function mesh(argv: string[]): Promise<void> {
  const args = parseMeshArgs(argv);
  if (args.verb === "ls") {
    const all = listRemoteMeshes();
    if (args.json) return writeJson(all);
    if (!all.length) return console.log("no remote meshes — every space is on the local broker. add one: paw mesh add <space> --server tls://host:port --root <dir>");
    for (const r of all) console.log(`${r.space.padEnd(20)} ${r.server.padEnd(36)} as ${(r.human ?? HUMAN_PEER).padEnd(16)} ${r.root}${r.flyApp ? `  fly:${r.flyApp}` : ""}${r.tlsServername ? `  tls-name:${r.tlsServername}` : ""}${r.tunnel ? `  wg→${r.tunnel.target}` : ""}`);
    return;
  }
  const space = args.space;
  if (!space) throw new Error(`paw: which space? — ${USAGE}`);
  checkSpaceName(space);
  if (args.verb === "log") {
    const { tunnelLogPath, tunnelLogTail } = await import("../broker-tunnel.ts");
    console.error(`${tunnelLogPath(space)} (key-redacted):`);
    return console.log(tunnelLogTail(space, args.lines ?? 40));
  }
  if (args.verb === "probe") return meshProbe(space, args.probes ?? PROBE_DEFAULT_N, args.everyS ?? PROBE_DEFAULT_EVERY_S);
  if (args.verb === "rm") {
    const { managerProcs, mailboxProcs } = await import("../lifecycle.ts");
    const { tunnelProcs, gatewayProcs } = await import("../broker-tunnel.ts");
    if (managerProcs(space).length || mailboxProcs(space).length || tunnelProcs(space).length || gatewayProcs(space).length)
      throw new Error(`paw: space "${space}" still has paw daemons running — \`paw down --space ${space}\` first`);
    if (!removeRemoteMesh(space)) throw new Error(`paw: space "${space}" has no remote record`);
    return console.log(`✓ "${space}" is no longer a remote mesh (the signer under its root was left alone)`);
  }
  if (args.verb === "set") {
    const existing = readRemoteMesh(space);
    if (!existing) throw new Error(`paw: space "${space}" has no remote record — \`paw mesh add ${space} --server … --root …\` first`);
    const { human: oldHuman, ...rest } = existing;
    const human = args.human ?? oldHuman;
    writeRemoteMesh({
      ...rest,
      ...(human !== undefined && human !== HUMAN_PEER ? { human } : {}),
      ...(args.flyApp !== undefined ? { flyApp: args.flyApp } : {}),
      ts: new Date().toISOString(),
    });
    if (args.flyApp !== undefined)
      console.log(`✓ "${space}"'s broker runs on Fly app ${args.flyApp}${existing.flyApp && existing.flyApp !== args.flyApp ? ` (was ${existing.flyApp})` : ""} — \`paw doctor --space ${space}\` reads its creds there (broker.creds)`);
    if (args.human !== undefined) {
      console.log(`✓ you are "${args.human}" on "${space}" (was "${oldHuman ?? HUMAN_PEER}")`);
      console.log(`  running daemons keep the old name until restarted — \`paw restart --full --space ${space}\` (mailbox + manager, revives live agents with the new brief)`);
      console.log(`  your identity (nkey, unread inbox) is unchanged: a DM inbox is keyed by id, not name`);
    }
    return;
  }
  if (space === DEFAULT_SPACE) throw new Error(`paw: "${DEFAULT_SPACE}" is the local default space — a remote mesh needs its own space name`);
  if (!args.server) throw new Error(`paw: --server tls://host:port is required — ${USAGE}`);
  if (!args.root) throw new Error(`paw: --root <dir> is required (the dir whose .cotal/auth/auth.json is the signer) — ${USAGE}`);
  const server = checkRemoteServer(args.server);
  const root = checkSignerRoot(space, args.root);
  const tunnel = args.wgConfig !== undefined && args.wgTarget !== undefined ? { wgConfig: args.wgConfig, target: args.wgTarget } : undefined;
  if (tunnel) {
    checkTunnelServer(server, args.tlsServername, "--server");
    checkWgConfigFile(tunnel.wgConfig, "--wg-config");
    (await import("../broker-tunnel.ts")).wireproxyBin();
  }
  const existing = readRemoteMesh(space);
  if (existing && !args.force)
    throw new Error(`paw: "${space}" is already remote (${existing.server}, root ${existing.root}) — pass --force to replace it`);
  // --force keeps a name set earlier unless --as replaces it; "you" is the default, so it is not stored.
  const human = args.human ?? existing?.human;
  const flyApp = args.flyApp ?? existing?.flyApp;
  const path = writeRemoteMesh({
    space,
    server,
    root,
    ...(human !== undefined && human !== HUMAN_PEER ? { human } : {}),
    ...(flyApp !== undefined ? { flyApp } : {}),
    ...(args.tlsServername !== undefined ? { tlsServername: args.tlsServername } : {}),
    ...(tunnel ? { tunnel } : {}),
    ts: new Date().toISOString(),
  });
  console.log(`✓ space "${space}" → ${server}${args.tlsServername ? ` (TLS verified as ${args.tlsServername})` : ""} (signer under ${root}), you are "${human ?? HUMAN_PEER}" there`);
  console.log(`  record: ${path}`);
  if (args.tlsServername) {
    const stranded = tlsStrandedPersonas(space);
    if (stranded.length)
      console.error(
        `⚠ paw: on "${space}" (verified as ${args.tlsServername}) these kit agents can't start until their kit is rebuilt:\n` +
          stranded.map((p) => `    ${p.name.padEnd(20)} ${p.why}`).join("\n") +
          `\n  rebuild them first, or roll the space back (docs/notes/remote-mesh.md#sandboxed-and-kit-seats)`,
      );
  }
  if (tunnel) console.log(`  broker tunnel: wireproxy ${server.replace("tls://", "")} → ${tunnel.target} over WireGuard (${tunnel.wgConfig}); paw starts and supervises it`);
  if (existing && (existing.server !== server || existing.tlsServername !== args.tlsServername || JSON.stringify(existing.tunnel) !== JSON.stringify(tunnel)))
    console.log(`  running daemons and agents keep dialing ${existing.server}${existing.tlsServername ? ` as ${existing.tlsServername}` : ""} until restarted — \`paw restart --full --space ${space}\``);
  console.log(`  next: paw dm --space ${space} <folder> "hi"   (paw runs a manager + mailbox here; it never starts that broker)`);
}

export const PROBE_DEFAULT_N = 10;
export const PROBE_DEFAULT_EVERY_S = 1;

/** `paw mesh probe`: N raw handshakes (src/link-probe-broker.ts) to the space's broker on the path its seats dial, one
 *  line each, then the summary doctor's `broker.link` prints. Ctrl-C ends early with the summary so far. Records nothing. */
async function meshProbe(space: string, n: number, everyS: number): Promise<void> {
  const rec = readRemoteMesh(space);
  if (!rec) throw new Error(`paw: space "${space}" has no remote record — the link probe is for a remote broker (\`paw mesh ls\`)`);
  const { probeBroker, probeTargetOf } = await import("../link-probe-broker.ts");
  const { runSoak, summarizeResults, summaryText } = await import("../broker-link.ts");
  const target = probeTargetOf(rec);
  console.error(`probing ${rec.server}${target.servername ? ` as ${target.servername}` : ""} — ${n} handshake${n === 1 ? "" : "s"}, every ${everyS}s (TCP, INFO, TLS; no credentials)`);
  const results: Awaited<ReturnType<typeof probeBroker>>[] = [];
  const say = () => console.log(`${space}: ${summaryText(summarizeResults(results))}`);
  // First Ctrl-C: stop now (the gap is cut short; a probe in flight ends within its ceiling), then the summary.
  // Second: the summary so far, and out.
  const stop = new AbortController();
  const onInt = () => {
    if (!stop.signal.aborted) return stop.abort();
    say();
    process.exit(130);
  };
  process.on("SIGINT", onInt);
  try {
    await runSoak(n, everyS * 1000, () => probeBroker(target), stop.signal, (r) => {
      results.push(r);
      const at = new Date().toTimeString().slice(0, 8);
      console.log(`${at} ${String(r.ms).padStart(5)}ms ${r.ok ? "ok" : `${r.kind} (${r.detail})`}`);
    });
  } finally {
    process.off("SIGINT", onInt);
  }
  say();
}

const meshCommand: Command = {
  kind: "command",
  name: "mesh",
  group: "Mesh",
  summary: "which spaces live on a remote broker (add/set/rm/ls) and your name there; local spaces need no record",
  usage: USAGE,
  run: (a) => mesh([...a.raw]),
};

registry.register(meshCommand);
