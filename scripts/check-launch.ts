/**
 * Smoke check for paw's connector + cwd safety. Verifies buildLaunch composes cotal's launch with
 * paw's opinions (bypass permissions, mesh brief, channel wake, blocking-tool denial, env passthrough)
 * and that resume-id parsing is robust; and that confineAndTrustCwd (src/cwd.ts — folder pre-trust +
 * PAW_ROOT confinement, which moved out of the connector when cotal #43 gave the manager the cwd)
 * lands trust in ~/.claude.json and confines correctly. Runs against an isolated temp HOME so the real
 * config is never touched. Run: pnpm check:launch
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Isolate ~/.claude.json before pre-trust reads it (os.homedir() honours $HOME on posix).
const home = mkdtempSync(join(tmpdir(), "paw-home-"));
process.env.HOME = home;
writeFileSync(join(home, ".claude.json"), "{}");

// The cwd checks below pre-trust folders under tmpdir; point PAW_ROOT at the canonical tmpdir so they
// count as in-root. The dedicated confinement tests at the end override this to exercise the guard.
process.env.PAW_ROOT = realpathSync(tmpdir());

const { fakeCotalPlugin } = await import("./fixtures/cotal-plugin.ts");
const claudeCfg = fakeCotalPlugin({ enabledPlugins: { "mcpy@mk": true, "skills@mk": true } });
{
  const cache = join(claudeCfg, "plugins", "cache");
  mkdirSync(join(cache, "mcpy"), { recursive: true });
  writeFileSync(join(cache, "mcpy", ".mcp.json"), "{}");
  mkdirSync(join(cache, "skills", ".claude-plugin"), { recursive: true });
  writeFileSync(join(cache, "skills", ".claude-plugin", "plugin.json"), JSON.stringify({ name: "skills" }));
  writeFileSync(join(claudeCfg, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: { "mcpy@mk": [{ scope: "user", installPath: join(cache, "mcpy") }], "skills@mk": [{ scope: "user", installPath: join(cache, "skills") }] } }));
}

const { pawConnector, niced } = await import("../src/connector.ts");
const { claudeDirs } = await import("../src/claude-dirs.ts");
/** claude's user config as paw resolves it NOW (CLAUDE_CONFIG_DIR is re-pointed by later imports). */
const liveUserJson = () => claudeDirs().userJson;
const { readResumeId, readNice } = await import("../src/session.ts");
const { confineAndTrustCwd } = await import("../src/cwd.ts");

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) {
    console.log(`  ok  ${msg}`);
  } else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}
function throws(fn: () => unknown): boolean {
  try {
    fn();
    return false;
  } catch {
    return true;
  }
}

// ---- connector: buildLaunch composition (the connector no longer takes a cwd as of cotal #43) ----
const work = mkdtempSync(join(tmpdir(), "paw-work-"));
// cotal >= 0.5x: the claude connector refuses to emit events without a workspaceRoot (the event WAL's
// home). The manager always passes one; paw's own direct caller (`paw claude --fg`) must too.
assert(
  throws(() => pawConnector.buildLaunch({ space: "demo", name: "noroot" })),
  "buildLaunch without workspaceRoot throws (so `paw claude` must pass pawCotalRoot)",
);
assert(
  readFileSync(join(import.meta.dirname, "..", "src", "claude.ts"), "utf8").includes("workspaceRoot: pawCotalRoot(space)"),
  "src/claude.ts passes workspaceRoot: pawCotalRoot(space) to buildLaunch",
);
// The manager refuses a seat whose connector has no `eventChannel` (cotal ≥0.5x). paw's connector must
// carry every capability the claude connector declares, not a hand-copied subset.
{
  const { claudeConnector } = await import("@cotal-ai/connector-claude-code");
  for (const k of Object.keys(claudeConnector) as Array<keyof typeof claudeConnector>) {
    if (k === "name" || k === "buildLaunch" || k === "launchHint" || k === "idleWakeNeedsConfirmed" || k === "onceNeedsConfirmed") continue;
    assert(pawConnector[k as keyof typeof pawConnector] === claudeConnector[k], `pawConnector inherits claude's \`${String(k)}\``);
  }
  assert(typeof pawConnector.eventChannel === "function", "pawConnector publishes the AG-UI event plane (eventChannel)");
  assert(pawConnector.name === "paw", "pawConnector keeps its own name");
  assert(pawConnector.launchHint === undefined && !/development-channels/.test(String(pawConnector.idleWakeNeedsConfirmed)) && /plugin:cotal@cotal-mesh/.test(String(pawConnector.onceNeedsConfirmed)), "the dev-channel wording is gone; startup notices name the plugin channel");
}
const spec = pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "tester" });
assert(spec.env?.COTAL_WORKSPACE_ROOT === work, "the workspaceRoot reaches the seat env as COTAL_WORKSPACE_ROOT");
const args = spec.args;
const joined = args.join(" ");
const appendIdx = args.indexOf("--append-system-prompt");

assert(spec.command === "/usr/bin/nice" && spec.args.slice(0, 3).join(" ") === "-n 10 claude", "launch runs claude under nice -n 10 (default)");
assert(niced({ command: "claude", args: ["-x"] }, 0).command === "claude", "nice 0 → no wrapper");
{
  const pf = join(home, "nice-persona.md");
  writeFileSync(pf, "---\nname: n\nnice: 3\n---\n");
  assert(readNice(pf) === 3, "persona nice: overrides the default");
  writeFileSync(pf, "---\nname: n\nnice: low\n---\n");
  let threw = false;
  try { readNice(pf); } catch { threw = true; }
  assert(threw, "bad persona nice: throws");
  process.env.PAW_NICE = "5";
  assert(readNice(undefined) === 5, "PAW_NICE overrides the default");
  delete process.env.PAW_NICE;
}
assert(
  args.indexOf("--permission-mode") !== -1 && args[args.indexOf("--permission-mode") + 1] === "bypassPermissions",
  "bypassPermissions injected by default",
);
assert(args.filter((a) => a === "--channels").length === 1 && args[args.indexOf("--channels") + 1] === "plugin:cotal@cotal-mesh", "the seat's channel is the cotal plugin's (--channels plugin:cotal@cotal-mesh)");
assert(!joined.includes("--dangerously-load-development-channels") && !joined.includes("server:cotal") && !args.includes("--plugin-dir"), "no dev channel, no node_modules --plugin-dir");
assert(!args.includes("--strict-mcp-config"), "no --strict-mcp-config (it connects no plugin server)");
{
  const at = args.indexOf("--mcp-config");
  assert(at === -1 || JSON.parse(args[at + 1]).mcpServers?.cotal === undefined, "cotal's own `cotal` MCP entry is gone (the plugin's server is the seat)");
  const settings = args.flatMap((a, i) => (a === "--settings" ? [args[i + 1]] : []));
  const parsed = settings.length === 1 ? JSON.parse(settings[0]) : {};
  assert(settings.length === 1 && parsed.enabledPlugins?.["cotal@cotal-mesh"] === true && parsed.disableClaudeAiConnectors === true, "ONE --settings enables the cotal plugin per launch and keeps claude.ai connectors off");
  assert(parsed.enabledPlugins?.["mcpy@mk"] === false && parsed.enabledPlugins?.["skills@mk"] === undefined, "a user plugin with MCP servers is off for the seat; a skills-only one is left alone");
  assert(spec.confirm === "messages from plugin:cotal@cotal-mesh inject directly in this session" && spec.confirmBefore === undefined, "the startup watch waits for the plugin channel's registration notice");
  for (const k of ["COTAL_LAUNCH_MATERIAL", "COTAL_CONTROL_SOCKET", "COTAL_NAME"]) assert(!!spec.env?.[k], `the seat env still carries ${k}`);
  assert(spec.env?.COTAL_CHANNEL === "1", "COTAL_CHANNEL=1 still set");
}
// ---- a personal plan (Pro/Max) admits the plugin channel only as a dev channel (src/cotal-plugin.ts channelAdmission) ----
{
  const { channelAdmission, isMeshCommand } = await import("../src/cotal-plugin.ts");
  const { DEV_CHANNEL_PROMPT } = await import("../src/connector.ts");
  const policyFile = join(process.env.CLAUDE_CONFIG_DIR!, "remote-settings.json");
  const userJson = liveUserJson();
  const policy = readFileSync(policyFile, "utf8");
  const userBefore = existsSync(userJson) ? readFileSync(userJson, "utf8") : undefined;
  const plan = (t: string | undefined) => writeFileSync(userJson, JSON.stringify(t === undefined ? {} : { oauthAccount: { organizationType: t } }));
  const admission = () => JSON.stringify(channelAdmission());
  writeFileSync(policyFile, "{}");
  plan("claude_max");
  const dev = pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "maxer" });
  const d = dev.args;
  const at = d.indexOf("--dangerously-load-development-channels");
  assert(admission() === '{"mode":"development"}' && at !== -1 && d[at + 1] === "plugin:cotal@cotal-mesh" && !d.includes("--channels") && !d.includes("server:cotal"), "Max, no org policy: the seat loads plugin:cotal@cotal-mesh as a dev channel, no --channels");
  assert(dev.confirm === DEV_CHANNEL_PROMPT && dev.confirmBefore === undefined && dev.confirmNotice === undefined, "the startup watch answers claude's dev-channel prompt (Enter = its default choice)");
  assert(isMeshCommand(d.join(" ")), "the dev-channel plugin seat is a mesh seat in ps (named.ts never takes it for a hand-run claude)");
  plan("claude_pro");
  assert(admission() === '{"mode":"development"}', "Pro is a personal plan too");
  writeFileSync(policyFile, JSON.stringify({ channelsEnabled: false }));
  assert("problem" in channelAdmission(), "a personal plan whose cached policy turns channels OFF is refused");
  writeFileSync(policyFile, "{}");
  plan("claude_team");
  assert("problem" in channelAdmission() && throws(() => pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "teamer" })), "a Team org without channelsEnabled refuses the launch (no dev-channel fallback for an org)");
  plan(undefined);
  assert("problem" in channelAdmission(), "no account and no policy: refused, never guessed personal");
  writeFileSync(policyFile, policy);
  plan("claude_max");
  assert(admission() === '{"mode":"allowlist"}', "an org policy that admits the plugin wins over the plan: --channels");
  if (userBefore === undefined) rmSync(userJson);
  else writeFileSync(userJson, userBefore);
}
{
  const pf = join(home, "settings-persona.md");
  const sf = join(home, "gh-settings.json");
  writeFileSync(sf, JSON.stringify({ env: { GH_CONFIG_DIR: "/x/gh" } }));
  writeFileSync(pf, `---\nname: s\nclaudeArgs: ["--settings","${sf}"]\n---\n`);
  const a = pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "s", configPath: pf }).args;
  const vals = a.flatMap((x, i) => (x === "--settings" ? [a[i + 1]] : []));
  const merged = vals.length === 1 ? JSON.parse(vals[0]) : {};
  assert(vals.length === 1 && merged.env?.GH_CONFIG_DIR === "/x/gh" && merged.enabledPlugins?.["cotal@cotal-mesh"] === true, "a persona --settings file is merged into the one --settings, its env kept");
  writeFileSync(pf, `---\nname: s\nclaudeArgs: ["--channels","server:x"]\n---\n`);
  assert(throws(() => pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "s", configPath: pf })), "a persona --channels is refused (one channel per seat)");
  writeFileSync(pf, "---\nname: s\nheadless: true\n---\n");
  assert(throws(() => pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "s", configPath: pf })), "headless is refused (the hub can't serve the plugin seat)");
  process.env.PAW_COTAL_HUB = "1";
  assert(throws(() => pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "tester" })), "hub mode is refused");
  delete process.env.PAW_COTAL_HUB;
  assert(!throws(() => pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "tester", cwd: work })), "a launch WITH a cwd builds (cotal's declared-server assert is not reached)");
  writeFileSync(join(claudeCfg, "plugins", "marketplaces", "cotal-mesh", ".git", "HEAD"), "0000000000000000000000000000000000000000\n");
  assert(throws(() => pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "tester" })), "a marketplace clone off the pinned commit is refused at launch");
  fakeCotalPlugin();
}
assert(joined.includes("--disallowedTools") && /AskUserQuestion/.test(joined), "blocking tools denied (a warm agent can't hang on a terminal prompt)");
assert(
  appendIdx !== -1 && /paw agent/.test(args[appendIdx + 1]) && /cotal_dm/.test(args[appendIdx + 1]),
  "mesh brief appended to system prompt",
);
assert(
  /CHANNELS ARE DIFFERENT/.test(args[appendIdx + 1]) && /NOT required to answer/.test(args[appendIdx + 1]),
  "brief: a channel message doesn't oblige a reply (only DMs do)",
);
assert(args[appendIdx + 1].includes('cotal_dm("you"'), "brief: the human is \"you\" on a space with no remote record");
assert(
  /MCP server\s+disconnected/.test(args[appendIdx + 1]) && /cotal_spawn, cotal_run/.test(args[appendIdx + 1]) && /keep replying with cotal_dm/.test(args[appendIdx + 1]),
  "brief: Claude Code's 'mcp__cotal__* (4) … MCP server disconnected' notice is about the capability-gated tools, not the mesh",
);
{
  // A remote space's record names this machine's human (`paw mesh add … --as` / `paw mesh set`): the brief must say so.
  const { writeRemoteMesh, removeRemoteMesh } = await import("../src/remote-mesh.ts");
  writeRemoteMesh({ space: "demoremote", server: "tls://127.0.0.1:1", root: work, human: "aleks-mac-mini", ts: new Date().toISOString() });
  const ra = pawConnector.buildLaunch({ space: "demoremote", workspaceRoot: work, name: "rt" }).args;
  const rb = ra[ra.indexOf("--append-system-prompt") + 1] ?? "";
  assert(rb.includes('cotal_dm("aleks-mac-mini", …) when "aleks-mac-mini" wrote') && !rb.includes('cotal_dm("you"'), "brief: a remote space's `human` is this machine's human peer in the reply example");
  assert(/You run on \S+\./.test(rb) && rb.includes("a human on another machine has its own name") && !/operator is the peer/.test(rb), "brief: says where the agent runs; other machines' humans have their own names; no single 'operator' peer");
  removeRemoteMesh("demoremote");
}
assert(spec.env?.COTAL_CHANNEL === "1", "COTAL_CHANNEL=1 inherited from cotal connector");
assert(spec.env?.COTAL_NAME === "tester", "COTAL_NAME passed through");

// cotal ≥0.48 passes an agent-file persona as `--append-system-prompt-file <tmp>`; claude refuses that
// flag alongside `--append-system-prompt`, so paw's brief must ride INSIDE the file, not a second flag
// (every seat exited 1 at launch when it did — 2026-09-08).
{
  const persona = join(work, "persona.md");
  writeFileSync(persona, "---\nname: filed\nsubscribe: [general]\nallowSubscribe: [\">\"]\nallowPublish: [\">\"]\n---\nI am the persona body.\n");
  const withFile = pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "filed", configPath: persona }).args;
  const fileIdx = withFile.indexOf("--append-system-prompt-file");
  assert(fileIdx !== -1, "persona launch: cotal emits --append-system-prompt-file");
  assert(withFile.indexOf("--append-system-prompt") === -1, "persona launch: paw adds NO inline --append-system-prompt beside the file flag");
  const merged = readFileSync(withFile[fileIdx + 1], "utf8");
  assert(/I am the persona body/.test(merged) && /paw agent/.test(merged) && /cotal_dm/.test(merged), "persona launch: the file carries the persona AND paw's brief");
}

// PAW_PERMISSION overrides (connector reads it from env; no cwd involved).
process.env.PAW_PERMISSION = "lol";
assert(throws(() => pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "bad" })), "PAW_PERMISSION with an unknown mode throws");
process.env.PAW_PERMISSION = "plan";
const spec2 = pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "t2" });
const modes = (a: string[]) => a.flatMap((x, i) => (x === "--permission-mode" ? [a[i + 1]] : []));
assert(modes(spec2.args).join() === "plan", "PAW_PERMISSION overrides the permission mode (cotal's own bypass pair is dropped)");
process.env.PAW_PERMISSION = "default";
const spec3 = pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "t3" });
assert(modes(spec3.args).join() === "default", "PAW_PERMISSION=default is passed explicitly (cotal >=0.80 would otherwise bypass)");
delete process.env.PAW_PERMISSION;
const spec4 = pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "t4" });
assert(modes(spec4.args).join() === "bypassPermissions", "default posture: exactly one --permission-mode bypassPermissions");

// ---- cwd safety: confineAndTrustCwd (folder pre-trust + PAW_ROOT confinement) ----
const canon = confineAndTrustCwd(work);
assert(canon === realpathSync(work), "confineAndTrustCwd returns the canonical cwd");
const config = JSON.parse(readFileSync(liveUserJson(), "utf8"));
const workKey = realpathSync(work); // pre-trust canonicalises symlinks; tmpdir is symlinked
assert(config.projects?.[workKey]?.hasTrustDialogAccepted === true, "target folder pre-trusted (under canonical realpath) in ~/.claude.json");
assert(config.projects?.[workKey]?.hasCompletedProjectOnboarding === true, "project onboarding marked complete");

// Pre-trust must create ~/.claude.json when Claude has never run (fresh machine).
rmSync(liveUserJson(), { force: true });
const fresh = mkdtempSync(join(tmpdir(), "paw-fresh-"));
confineAndTrustCwd(fresh);
const created = JSON.parse(readFileSync(liveUserJson(), "utf8"));
assert(created.projects?.[realpathSync(fresh)]?.hasTrustDialogAccepted === true, "pre-trust creates ~/.claude.json when absent");

// Fail-loud: invalid cwd inputs must throw, not silently misbehave.
assert(throws(() => confineAndTrustCwd(join(tmpdir(), "paw-does-not-exist-zzz"))), "confineAndTrustCwd throws on a nonexistent cwd (no phantom trust)");
assert(throws(() => confineAndTrustCwd("some/relative/dir")), "confineAndTrustCwd throws on a relative cwd");

// PAW_ROOT confinement: a sibling cwd outside the root must be refused.
const root = realpathSync(mkdtempSync(join(tmpdir(), "paw-root-")));
const outside = realpathSync(mkdtempSync(join(tmpdir(), "paw-outside-")));
const inside = mkdtempSync(join(root, "agent-"));
process.env.PAW_ROOT = root;
assert(!throws(() => confineAndTrustCwd(inside)), "in-root cwd allowed under PAW_ROOT");
assert(throws(() => confineAndTrustCwd(outside)), "out-of-root cwd throws (cwd confinement)");

process.env.PAW_ALLOW_ANY_CWD = "1";
assert(!throws(() => confineAndTrustCwd(outside)), "PAW_ALLOW_ANY_CWD=1 permits an out-of-root cwd");
const outsideCfg = JSON.parse(readFileSync(liveUserJson(), "utf8"));
assert(outsideCfg.projects?.[realpathSync(outside)] === undefined, "allowed out-of-root cwd is not pre-trusted (override grants access, not silent trust)");
delete process.env.PAW_ALLOW_ANY_CWD;

// Confinement is opt-in: with PAW_ROOT unset, any cwd is allowed.
delete process.env.PAW_ROOT;
assert(!throws(() => confineAndTrustCwd(outside)), "PAW_ROOT unset disables confinement (any cwd allowed)");
// Fail-loud: a PAW_ROOT that is set-but-empty or relative throws rather than silently defaulting.
process.env.PAW_ROOT = "   ";
assert(throws(() => confineAndTrustCwd(inside)), "empty PAW_ROOT throws (fail-loud)");
process.env.PAW_ROOT = "relative/root";
assert(throws(() => confineAndTrustCwd(inside)), "relative PAW_ROOT throws (fail-loud)");
process.env.PAW_ROOT = realpathSync(tmpdir());

// ---- readResumeId: robust frontmatter parsing. ----
const agentFile = join(work, "agent.md");
writeFileSync(agentFile, "---\nname: x\nresume: sess-123 # adopted 2026-06-18\n---\nbody\n");
assert(readResumeId(agentFile) === "sess-123", "readResumeId strips inline YAML comment");
writeFileSync(agentFile, '---\nresume: "sess-456"\n---\n');
assert(readResumeId(agentFile) === "sess-456", "readResumeId strips surrounding quotes");
writeFileSync(agentFile, "---\nname: x\n---\nno resume key\n");
assert(readResumeId(agentFile) === undefined, "readResumeId returns undefined when key absent");
assert(readResumeId(undefined) === undefined, "readResumeId returns undefined for no config path");
writeFileSync(agentFile, "---\nresume: |\n---\n");
assert(throws(() => readResumeId(agentFile)), "readResumeId throws on a YAML block-scalar resume value");

// ---- durable session pinning: a persona's resume id becomes --session-id on FIRST boot (no
// transcript yet) and --resume once the transcript exists. Guards the paw-reset bug (2026-06-26):
// a pinless agent cold-starts a fresh, amnesiac session on every restart. (HOME is the isolated temp
// dir, so transcriptExists scans an empty projects tree until we plant one.) ----
const pinId = "11111111-2222-3333-4444-555555555555";
writeFileSync(agentFile, `---\nname: pin\nresume: ${pinId}\n---\nbody\n`);
const firstBoot = pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "pin", configPath: agentFile }).args;
assert(
  firstBoot.indexOf("--session-id") !== -1 && firstBoot[firstBoot.indexOf("--session-id") + 1] === pinId,
  "first boot creates the session AT the pinned id (--session-id) so it can be resumed later",
);
assert(firstBoot.indexOf("--resume") === -1, "first boot does not --resume (no transcript exists yet)");

const projDir = join(home, ".claude", "projects", "-planted-cwd");
mkdirSync(projDir, { recursive: true });
writeFileSync(join(projDir, `${pinId}.jsonl`), "");
const restart = pawConnector.buildLaunch({ space: "demo", workspaceRoot: work, name: "pin", configPath: agentFile }).args;
assert(
  restart.indexOf("--resume") !== -1 && restart[restart.indexOf("--resume") + 1] === pinId,
  "restart RESUMES the pinned id once its transcript exists (--resume) — no amnesia across a bounce",
);
assert(restart.indexOf("--session-id") === -1, "restart does not re-create the session (--session-id absent)");

if (failures > 0) {
  console.error(`\n${failures} paw connector check(s) failed`);
  process.exit(1);
}
console.log("\nall paw connector checks passed 🐾");
