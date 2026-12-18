#!/usr/bin/env node
/**
 * The COTAL composition root — the raw cotal CLI + manager + paw's connector, with none of paw's
 * user-facing commands or alias/space/gating pipeline. Only ever run as a SUBPROCESS: src/lifecycle.ts
 * drives the daemons (`up`, `supervise`) through it, and bin/paw.ts's `paw cotal <verb>` passthrough
 * spawns it — runtime coordination, never a compile-time import from the paw CLI path.
 *
 * **0.12 connector/runtime model (migrated 2026-07-19).** As of @cotal-ai 0.11.4 the published
 * `supervise` command constructs its Manager with `installedExtensions: true` — it resolves connectors
 * AND runtimes from the operator EXTENSION MANIFEST (`cotal ext add`), NOT from static imports, so paw's
 * in-memory-registered connector was invisible → agents failed to spawn ("no connector 'claude'
 * installed"). paw is a DIRECT library Manager user (cotal's own note: "a direct library Manager keeps
 * the registry-only default"), so we no longer route `supervise` through runCli's manifest-mode command:
 * cotald handles `supervise` ITSELF with a minimal `new Manager({ installedExtensions: false })`, so the
 * connector + the tmux/cmux runtimes resolve from the registry these imports populate. Every OTHER verb
 * (`up`, `ps`, `start`, `stop`, `attach`) still goes through runCli — they don't construct a Manager.
 *
 * The manager's default agent type is now "claude" (0.12 `DEFAULT_CONNECTOR`), and importing
 * connector-claude-code SELF-REGISTERS its vanilla `claude` connector; we drop that and register paw's
 * OPINIONATED connector under "claude" (+ a "cotal" alias for any explicit 0.11-era `--agent cotal`).
 */
import "../src/log-stamp-boot.ts"; // first: timestamps a log-redirected daemon's lines (src/log-stamp.ts)
import "../src/broker-guard-nats.ts"; // before anything dials: backoff + a hard broker budget on every connection (src/broker-guard.ts)
import { runCli } from "@cotal-ai/cli";
import { Manager } from "@cotal-ai/manager"; // named import also runs the module → registers up/ps/start/stop/attach
import "@cotal-ai/tmux"; // self-registers the `tmux` runtime (manager ships only `pty`)
import "@cotal-ai/cmux"; // self-registers the `cmux` runtime + terminal-layout providers
import "@cotal-ai/connector-codex"; // self-registers the `codex` connector (host-mode peer over codex app-server)
import "@cotal-ai/connector-opencode"; // self-registers the `opencode` connector (in-process plugin)
import "@cotal-ai/connector-hermes"; // self-registers cotal's `hermes` connector (gateway + plugin), replaced below
import { isReachable, registry, type Connector } from "@cotal-ai/core";
import { parseSeatCapFlag } from "@cotal-ai/workspace";
import { pawServer } from "../src/server.ts";
import { pawConnector } from "../src/connector.ts"; // importing this self-registers the VANILLA `claude` connector (0.12) + paw's `paw`
import { kitConnector } from "../src/kit.ts";
import { pawHermesConnector } from "../src/hermes.ts";
import { pawHome } from "../src/chat-lookup.ts";
import { heldMessage, migratePersonaCwd, reportPersonaCwd } from "../src/persona-cwd-gate.ts";
import { migratePersonaChannels, reportPersonaChannels } from "../src/persona-channels.ts";
import { withBrokerGuard } from "../src/broker-guard-seat.ts";
import { setConnMachine } from "../src/broker-guard.ts";
import { machineName } from "../src/host-stamp.ts";
import { pawAcpConnector, pawNodecodeConnector } from "../src/acp.ts"; // importing cotal-connector-acp self-registers the vanilla `acp`, replaced below

// Replace the vanilla `claude` connector (just self-registered by the connector-claude-code import) with
// paw's opinionated wrapper, so the manager's default agent type "claude" resolves to OURS. `register`
// throws on a duplicate, so unregister the vanilla one first.
registry.unregister("connector", "claude");
registry.register({ ...pawConnector, name: "claude" });
registry.register({ ...pawConnector, name: "cotal" }); // back-compat alias for an explicit `--agent cotal`
// `agent: kit` personas: the lean Go harness (src/kit.ts, docs/notes/kit.md) — speaks cotal itself.
registry.register(kitConnector);
// `agent: hermes` personas: cotal's Hermes connector in a durable paw-owned profile (src/hermes.ts).
registry.unregister("connector", "hermes");
registry.register(pawHermesConnector);
// `agent: acp` personas: any ACP agent (fx acp, codex-acp, …) via the cotal-connector-acp plugin (src/acp.ts).
registry.unregister("connector", "acp");
registry.register(pawAcpConnector);
registry.register(pawNodecodeConnector);
// codex's seat host and opencode's in-process plugin bundle their own nats.js; paw's patch hook in each installs the
// broker guard when the seat env names it (src/broker-guard-seat.ts).
for (const name of ["codex", "opencode"]) {
  const c = registry.resolve<Connector>("connector", name);
  registry.unregister("connector", name);
  registry.register(withBrokerGuard(c));
}

/**
 * Minimal DIRECT-Manager `supervise` (installedExtensions:false → registry-only resolution) — the
 * published `supervise` forces manifest mode. paw only ever passes `--space/--server/[--runtime]`
 * (no roster/launch/resume/console — see src/lifecycle.ts startManagerDaemon), so this is all it needs.
 * The process command line is UNCHANGED (`cotald.ts supervise --space <s> --server <y> [--runtime <r>]`),
 * so paw's pgrep-based manager ownership + `actualManagerRuntime` (reads the `--runtime` flag) still work.
 */
async function supervise(argv: string[]): Promise<void> {
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const space = flag("--space");
  if (!space) throw new Error("cotald: supervise needs --space <s>");
  setConnMachine(machineName(space));
  const server = flag("--server") ?? pawServer(space);
  const runtime = flag("--runtime") ?? "pty"; // paw's default; tmux/cmux resolve from the imported runtime exts
  // The per-owner live-seat ceiling (src/seat-cap.ts). Absent = cotal's default (unlimited); a bad value
  // fails loud here rather than becoming a cap nobody asked for. Not cotal's `manager.<s>.seat-cap.json`
  // record: paw's own setting is the one source, so nothing sticky hides in the cotal root.
  const seatCap = parseSeatCapFlag("--seat-cap", flag("--seat-cap"));
  if (!(await isReachable(server))) throw new Error(`cotald: can't reach NATS at ${server} — run \`cotal up\` first`);
  // Before the manager loads any persona, THIS space only: cotal 0.192 refuses a `cwd:` agent file
  // (src/persona-cwd-gate.ts). A file paw can't move, a space an older daemon still reads, or a pass that
  // can't read the process table is logged, and each agent left on `cwd:` is refused alone (readCwd,
  // unlessRefused in scans) — never the manager. ensureManagerUp already replaced the space's own old mailbox.
  try {
    const pass = migratePersonaCwd(pawHome(), { only: space });
    reportPersonaCwd(pass, (line) => console.error(line));
    if (pass.held.length) console.error(heldMessage(pass.held));
  } catch (e) {
    console.error(`cotald: the \`cwd:\` → \`pawCwd:\` pass failed — agents still on \`cwd:\` stay refused: ${(e as Error).message}`);
  }
  try {
    reportPersonaChannels(migratePersonaChannels(pawHome(), { only: space }), (line) => console.error(line));
  } catch (e) {
    console.error(`cotald: the claudeArgs dev-channel pass failed — agents whose claudeArgs carry it stay refused at spawn: ${(e as Error).message}`);
  }

  const mgr = new Manager({ space, servers: server, runtime, installedExtensions: false, ...(seatCap !== undefined ? { seatCap } : {}) });
  await mgr.start();
  console.log(`✓ manager up (space ${space} · ${runtime}${seatCap !== undefined ? ` · seat cap ${seatCap}` : ""})`);

  // Tear the manager + its spawned teammates down on a clean signal (mirrors runManager's shutdown).
  const shutdown = (): void => {
    void mgr
      .stop()
      .then(() => process.exit(0))
      .catch((err) => {
        console.error(`cotald: manager stop failed on shutdown: ${(err as Error)?.message || String(err)}`);
        process.exit(1);
      });
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  // start() keeps the event loop alive via the mesh connection + timers — no explicit keep-alive needed.
}

const argv = process.argv.slice(2);
try {
  if (argv[0] === "supervise") await supervise(argv);
  else await runCli(registry, argv);
} catch (err) {
  // Failures surface in daemon logs / the passthrough terminal: one clear line, stack behind PAW_DEBUG.
  console.error((err as Error)?.message || `cotald ${argv[0] ?? ""}: failed with no message: ${String(err)}`);
  if (process.env.PAW_DEBUG) console.error(err);
  process.exit(1);
}
