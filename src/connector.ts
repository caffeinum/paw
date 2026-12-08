import { claudeConnector } from "@cotal-ai/connector-claude-code";
import { registry, type Connector, type LaunchOpts, type LaunchSpec } from "@cotal-ai/core";
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { briefWhere } from "./names.ts";
import { permissionMode } from "./bypass-consent.ts";
import { ADDRESSING_BRIEF, BACKGROUND_BASH_BRIEF, CRON_BRIEF, GITHUB_BRIEF, CHANNELS_BRIEF, COTAL_TOOLS_NOTICE_BRIEF, FILES_BRIEF, OPERATOR_REQUESTS_BRIEF, SANDBOX_BRIEF, TASKS_BRIEF, UNATTENDED_BRIEF, WAKE_BRIEF, whereBrief, type BriefWhere } from "./brief.ts";
import { beadsDir } from "./beads-dir.ts";
import { voiceLineFor } from "./personality.ts";
import { personaTranscriptRoots, readClaudeArgs, readCwd, readHeadless, readNice, readResumeId, readSandbox, transcriptExists } from "./session.ts";
import { sandboxHomeDir, sandboxHostPath, sandboxLaunch } from "./sandbox.ts";
import { channelRegistration, recordChannelLaunch } from "./channel-registration.ts";
import { refuseHub } from "./hub/paths.ts";
import { claudeDirs } from "./claude-dirs.ts";
import { assertCotalPlugin, channelAdmission, COTAL_PLUGIN_CHANNEL, preparePluginCache } from "./cotal-plugin.ts";
import { assertPluginChannelOnly, toPluginChannel } from "./plugin-launch.ts";
import { composeLaunchSettings, mcpPluginsToDisable, mcpServersToDeny } from "./launch-settings.ts";
import { pawTrustedFolder, pretrustFolder } from "./cwd.ts";
import { isRemoteSpace } from "./server.ts";
import { localHost, machineName, stampHost } from "./host-stamp.ts";
import { readTracepaperUrl, routeTracepaperDirect } from "./tracepaper-direct.ts";
import { brokerGuardEnv } from "./broker-guard-seat.ts";

const BACKGROUND_PROBE = fileURLToPath(new URL("./background-scan.ts", import.meta.url));

/** TLS trust a REMOTE space's seats need. cotal's launch env is an allowlist without the CA knobs, so a
 *  broker on a private CA (NODE_EXTRA_CA_CERTS on the manager) left every seat's cotal MCP unable to
 *  finish the handshake — the agent ran and never reached the mesh. Local spaces: nothing added. */
export function remoteTlsEnv(opts: LaunchOpts): { envAllow?: string[] } {
  if (!isRemoteSpace(opts.space)) return {};
  const keys = ["NODE_EXTRA_CA_CERTS", "SSL_CERT_FILE"].filter((k) => process.env[k]);
  return keys.length ? { envAllow: [...(opts.envAllow ?? []), ...keys] } : {};
}

/** A remote space's seats REQUIRE TLS. The seat's cotal MCP reads its transport from `COTAL_TLS` only
 *  (the launch material carries servers + creds, never a TLS flag), and nothing in cotal's launch sets
 *  it, so a seat dialled the tls:// broker with `tls: false`: it upgraded only because the broker asked,
 *  and a plaintext listener at that address would have been handed the seat's creds. Local: nothing. */
export function remoteSeatTls(space: string): { COTAL_TLS?: "1" } {
  return isRemoteSpace(space) ? { COTAL_TLS: "1" } : {};
}

/** Remove every `flag <value>` pair from args. Mutates args in place. */
function dropFlag(args: string[], flag: string): void {
  for (let i = args.indexOf(flag); i !== -1; i = args.indexOf(flag)) {
    if (i + 1 >= args.length) throw new Error(`paw: cotal's claude launch ends with a bare ${flag}`);
    args.splice(i, 2);
  }
}

/** Agents already warned about running unattended this process, so the notice prints once each. */
const warnedBypass = new Set<string>();

/** Make the unattended-permission posture loud (design §6): one stderr line per agent. */
function warnUnattended(name: string, mode: string): void {
  if (warnedBypass.has(name)) return;
  warnedBypass.add(name);
  console.warn(`paw: "${name}" launching with --permission-mode ${mode} (acts unattended; set PAW_PERMISSION to change)`);
}

/**
 * The mesh brief appended to every paw agent's system prompt: who it is and how to reach its
 * peers (the human included) over the cotal tools. The sections live in src/brief.ts, where
 * src/kit.ts composes its own brief from the ones that hold for any harness. `where` is the machine the
 * agent runs on and the human peer chatting from it (`briefWhere(space)`, src/names.ts).
 */
export function meshBrief(name: string, voice: string | undefined, where: BriefWhere): string {
  return [
    `You are "${name}", a paw agent rooted at this folder and a peer on the cotal mesh.`,
    ...(voice ? [voice] : []),
    ...whereBrief(where),
    `Reach teammates with the cotal_* MCP tools: cotal_dm(to, text) for a direct message,`,
    `cotal_anycast(role, text) to reach any agent of a role, cotal_roster to see who is online,`,
    `and cotal_inbox to drain messages waiting for you.`,
    `CRITICAL: NO human is watching this session — text you write here reaches NO ONE. The ONLY way`,
    `to answer a message is to call cotal_dm(sender, your_answer). When you cotal_inbox a DM, you MUST`,
    `then cotal_dm your reply back to that exact sender (a human by their peer name, e.g.`,
    `cotal_dm("${where.human}", …) when "${where.human}" wrote; a teammate by their agent name). Ending your turn without`,
    `cotal_dm means your reply is silently lost — reading the inbox is NOT replying.`,
    ...ADDRESSING_BRIEF,
    ...CHANNELS_BRIEF,
    ...UNATTENDED_BRIEF,
    ...FILES_BRIEF,
    ...WAKE_BRIEF,
    ...CRON_BRIEF,
    ...GITHUB_BRIEF,
    ...TASKS_BRIEF,
    ...OPERATOR_REQUESTS_BRIEF,
    ...BACKGROUND_BASH_BRIEF,
    ...COTAL_TOOLS_NOTICE_BRIEF,
  ].join(" ");
}


/**
 * Append text to an existing `--append-system-prompt` value if the base launch already set one
 * (cotal adds it for an agent-file persona), otherwise add a fresh flag — so the flag is never
 * emitted twice. Mutates args in place.
 */
function appendSystemPrompt(args: string[], text: string): void {
  // cotal ≥0.48 hands claude the persona as a FILE (`--append-system-prompt-file <tmp>`), and claude
  // refuses the two flags together ("Cannot use both …") — every seat exited 1 at launch, silently,
  // under the pty runtime. paw's brief is appended INTO a sibling file rather than the inline flag:
  // a paw-owned copy beside cotal's (never mutating cotal's file — it is cotal's to reap), so the
  // persona and the brief reach claude as one prompt through the one flag cotal chose.
  const f = args.indexOf("--append-system-prompt-file");
  if (f !== -1 && f + 1 < args.length) {
    const personaFile = args[f + 1];
    const merged = join(dirname(personaFile), "paw-brief.md");
    writeFileSync(merged, `${readFileSync(personaFile, "utf8")}\n\n${text}`);
    args[f + 1] = merged;
    return;
  }
  const i = args.indexOf("--append-system-prompt");
  if (i !== -1 && i + 1 < args.length) {
    args[i + 1] = `${args[i + 1]}\n\n${text}`;
    return;
  }
  args.push("--append-system-prompt", text);
}

/**
 * paw's connector: cotal's claude connector plus paw's opinions — unattended permissions, a mesh
 * brief, optional session resume, and folder pre-trust. Pure composition over
 * claudeConnector.buildLaunch; never edits cotal source. Self-registers under "paw" on import;
 * bin/paw.ts also aliases it to the manager's default agent type.
 */
/** Run the launch under `nice -n <n>` (`paw nice`). nice execs, so the pid cotal tracks IS claude, and
 *  every tool, build and dev server the agent starts inherits the priority. 0 = no wrapper. */
export function niced(spec: LaunchSpec, nice: number): LaunchSpec {
  return nice === 0 ? spec : { ...spec, command: "/usr/bin/nice", args: ["-n", String(nice), spec.command, ...spec.args] };
}

/** What claude prints from the plugin channel flag — the startup watch's `confirm` (cotal requires one for its ready texts
 *  and blockers). Not the proof: claude may fold it under "N more notice hidden", and prints it even when it skips the
 *  server. Whether the channel registered is {@link channelRegistration}'s answer, from claude's MCP log. */
export const PLUGIN_CHANNEL_NOTICE = `messages from ${COTAL_PLUGIN_CHANNEL} inject directly in this session`;

/** claude's prompt before a dev channel loads (a personal plan's plugin channel, src/cotal-plugin.ts channelAdmission):
 *  its default choice is "I am using this for local development", so the startup watch answers it with Enter. */
export const DEV_CHANNEL_PROMPT = "WARNING: Loading development channels";

/** cotal's dev-channel wording, which a plugin-channel seat never shows. launchHint goes; the other two are reworded. */
const { launchHint: _devLaunchHint, ...claudeCapabilities } = claudeConnector;

/**
 * The last step of every claude launch, run again on `paw claude --fg`'s passthrough: refuse anything that cuts the seat
 * off its plugin channel, then fold every `--settings` into ONE (claude keeps the last) carrying paw's per-launch
 * plugin/MCP settings. A sandboxed seat (`hostPath` maps its VM paths) has its VM's own user scope (`paw mcp add --to`),
 * so only a host seat denies the operator's servers. Mutates args.
 */
export function sealClaudeLaunch(args: string[], o: { cwd: string | undefined; hostPath?: (p: string) => string }): void {
  assertPluginChannelOnly(args);
  const dirs = claudeDirs();
  const hostPath = o.hostPath ?? ((p: string) => p);
  composeLaunchSettings(args, {
    disable: mcpPluginsToDisable(dirs, o.cwd),
    deny: o.hostPath ? [] : mcpServersToDeny(dirs, o.cwd, args, hostPath),
    hostPath,
  });
}

/** paw's connector, plus the hook paw's manager patch asks once a seat's startup watch ends (src/channel-registration.ts). */
export type PawConnector = Connector & { channelRegistration(seat: { name: string; cwd: string | undefined }): Promise<string | undefined> };

export const pawConnector: PawConnector = {
  // Inherit EVERY capability the claude connector declares (eventChannel, requires, supportsPrompt, …), then
  // override only the name, the launch and the dev-channel wording. cotal ≥0.5x refuses to start a seat
  // whose connector lacks `eventChannel` ("does not publish an AG-UI event plane") — a hand-copied
  // subset of fields silently dropped it, and every spawn failed. New upstream capabilities now
  // travel without paw having to learn their names.
  ...claudeCapabilities,
  kind: "connector",
  name: "paw",
  onceNeedsConfirmed: `claude did not register the ${COTAL_PLUGIN_CHANNEL} channel (its MCP log says why, in manager.log)`,
  idleWakeNeedsConfirmed: `claude did not register the ${COTAL_PLUGIN_CHANNEL} channel, so mesh traffic does not wake it while idle — manager.log says why; check \`paw doctor\` (cotal.plugin) and the organization's allowedChannelPlugins`,
  channelRegistration,
  buildLaunch(opts: LaunchOpts): LaunchSpec {
    // Every claude seat is the cotal plugin's (src/cotal-plugin.ts): refuse here, before anything is written,
    // a plugin that isn't exactly this cotal release, and hub mode, which can't serve it.
    refuseHub(opts.space);
    if (readHeadless(opts.configPath))
      throw new Error(`paw: "${opts.name}" is headless, which needs the cotal hub to deliver its messages — the hub can't serve the plugin channel seat, so headless agents are off; drop \`headless:\` from its persona`);
    const dirs = claudeDirs();
    const pluginState = assertCotalPlugin(dirs);
    const admission = channelAdmission(dirs);
    if ("problem" in admission) throw new Error(`paw: the cotal plugin channel can't reach this seat: ${admission.problem} (\`paw doctor\` cotal.plugin)`);
    // `mcpServersExclusive`: cotal hands claude only the servers `paw mcp` shares and passes no ambient server's
    // env. cwd is NOT passed on: cotal ≥0.145 then asserts a user-scope `cotal` MCP entry for its dev channel, which
    // the plugin channel replaces (and paw never writes). The folder's claude trust is paw's (below).
    const cotalOpts: LaunchOpts = { ...opts, cwd: undefined, mcpServersExclusive: true, ...remoteTlsEnv(opts) };
    // A spawn preview: cotal's own validation, nothing written.
    if (opts.validateOnly) return claudeConnector.buildLaunch(cotalOpts);
    // claude runs the plugin from its cache: paw's patched runtime goes there before every launch (src/cotal-plugin.ts).
    preparePluginCache(dirs.config, pluginState);
    // The card's `meta.host` comes from the persona's `host:` (src/host-stamp.ts): stamped HERE, by the
    // machine about to launch it, so `paw status`/`paw chat` anywhere on the mesh can say where it runs.
    // No persona (a bare cotal_spawn peer) ⇒ nothing to stamp, and its card claims no host.
    if (opts.configPath) stampHost(opts.configPath, { host: localHost(), machine: machineName(opts.space) });
    const spec = claudeConnector.buildLaunch(cotalOpts);
    const args = [...spec.args];
    toPluginChannel(args, admission.mode);
    // `sandbox: container` (src/sandbox.ts): the seat runs inside the VM, so tracepaper's host-loopback server
    // doesn't apply to it.
    const sandboxed = readSandbox(opts.configPath) !== undefined;
    recordChannelLaunch(opts.name, sandboxed ? { sandboxHome: sandboxHomeDir(opts.name) } : {});
    // The folder-trust dialog cotal's startup watch used to answer: paw pre-trusts what its own policy trusts
    // (src/cwd.ts) for EVERY spawn here, cotal_spawn peers included. A folder outside it meets the dialog, and the
    // seat ends loudly at cotal's startup bound.
    const trusted = !sandboxed && opts.cwd ? pawTrustedFolder(opts.cwd) : undefined;
    if (trusted) pretrustFolder(trusted);

    // tracepaper direct (src/tracepaper-direct.ts): one shared HTTP server instead of a ~17MB stdio
    // bridge per agent. The canvas follows the agent's folder, read from its persona.
    const tpUrl = sandboxed ? undefined : readTracepaperUrl(opts.space);
    if (tpUrl) {
      const cwd = readCwd(opts.configPath);
      if (!cwd) throw new Error(`paw: tracepaper direct needs "${opts.name}"'s folder (persona pawCwd:) to pick its canvas — none in ${opts.configPath}`);
      routeTracepaperDirect(args, tpUrl, cwd);
    }

    // cotal ≥0.80 launches every managed claude with `--permission-mode bypassPermissions` unless its
    // own launch options name one. paw owns the mode (PAW_PERMISSION), so cotal's pair is dropped and
    // paw's is always explicit — `default` included, or cotal's bypass would silently win it.
    const mode = permissionMode();
    dropFlag(args, "--permission-mode");
    if (mode !== "default") warnUnattended(opts.name, mode);
    args.push("--permission-mode", mode);

    // A warm agent has no human at its pty — the operator is on the MESH. Tools that block the
    // terminal waiting for a keystroke (the AskUserQuestion picker, plan-mode ExitPlanMode) hang the
    // agent forever: it's stuck mid-turn, so it can never drain a DM. Deny them — with no way to ask
    // on the screen, the agent asks in plain text over cotal_dm instead (a normal mesh round-trip).
    args.push("--disallowedTools", "AskUserQuestion,ExitPlanMode");

    // The personality's VOICE line (src/personality.ts) rides right after the identity line; a malformed
    // vibe/emoji/hue throws here, at spawn, rather than reaching the model half-read.
    appendSystemPrompt(args, [meshBrief(opts.name, voiceLineFor(opts.configPath), briefWhere(opts.space)), ...(sandboxed ? [SANDBOX_BRIEF.join("\n")] : [])].join("\n\n"));

    // Durable session pin: paw writes a stable `resume:` id into every persona (minted at birth, or
    // a real past id via `adopt`). If its transcript exists → resume it; if not, this is the first
    // boot → create the session AT that id so every later restart resumes instead of cold-starting a
    // fresh, amnesiac session. (The paw-reset bug of 2026-06-26: pinless agents lost all history on
    // any mesh bounce / reboot because claude auto-generated a new session id each launch.)
    const resumeId = readResumeId(opts.configPath);
    // The store is the persona's: a sandboxed claude writes only into its own mounted config dir.
    if (resumeId) args.push(transcriptExists(resumeId, personaTranscriptRoots(opts.configPath)) ? "--resume" : "--session-id", resumeId);

    // The operator's own claude flags, recorded when the agent was created (`paw claude --model opus`).
    // LAST on purpose: a flag the operator named should beat paw's default for the same flag, and
    // claude resolves a repeated flag to the last occurrence. Session flags are never stored here —
    // the durable pin above owns those, and two sources for one session is how you get two writers.
    args.push(...readClaudeArgs(opts.configPath));
    sealClaudeLaunch(args, { cwd: opts.cwd, hostPath: sandboxed ? (p) => sandboxHostPath(opts.name, opts.configPath!, p) : undefined });

    // The fleet's shared task list (beads). BEADS_DIR pins every agent to the machine-wide global db
    // (~/.beads) regardless of cwd — bd resolves a repo-local .beads FIRST otherwise, so an agent in
    // team2027 would silently file fleet tasks into that repo's own project db. The brief tells them
    // what it's for; this makes bare `bd` hit the right store.
    // BEADS_ACTOR makes the audit trail honest: without it bd falls back to git user.name and every
    // agent-filed task reads "created by Aleksey Bykhun" — the one fact the operator's hover card
    // exists to answer ("which agent filed this?") fabricated away by a default.
    // PAW_BACKGROUND_PROBE: read by the PATCHED mcp.cjs's Stop hook (patches/, laid into claude's plugin cache by
    // preparePluginCache) to report a turn that ended with background work still running as working (beads-y1eg).
    // PAW_BROKER_GUARD: the same patched mcp.cjs puts paw's broker guard on its bundled nats.js (backoff + a hard broker budget).
    const env = { ...spec.env, ...remoteSeatTls(opts.space), BEADS_DIR: beadsDir(), BEADS_ACTOR: opts.name, PAW_BACKGROUND_PROBE: BACKGROUND_PROBE, ...brokerGuardEnv("claude") };

    // The startup watch waits for the plugin channel's registration notice; its ready texts and blockers stay, the
    // once-seat `confirmNotice` (server:cotal, never shown) goes. cotal's workspace-trust replies stay off: with any
    // `confirmBefore` cotal 0.192 matches `confirm` as a whole screen line, and claude's notice sits inside a longer
    // line that wraps at the pane's 120 cols — the watch would end `ready`, never `confirmed`
    // (docs/notes/cotal-dependency.md#the-plugin-channel-2026-12-03).
    // A personal plan's dev channel instead stops on claude's dev-channel prompt first: `confirm` is that prompt, which
    // the watch answers with Enter (its default choice), then the seat is up — no notice to wait for.
    const confirm = admission.mode === "allowlist" ? PLUGIN_CHANNEL_NOTICE : DEV_CHANNEL_PROMPT;
    const { confirmBefore: _trustReplies, confirmNotice: _devNotice, ...plugin } = { ...spec, args, env, confirm };

    // A sandboxed seat is a VM with its own CPUs: `nice` on the host-side launcher would schedule nothing.
    if (sandboxed) return sandboxLaunch(plugin, { space: opts.space, name: opts.name, configPath: opts.configPath });
    return niced(plugin, readNice(opts.configPath));
  },
};

registry.register(pawConnector);
