/**
 * Smoke check for paw's folder→agent addressing (src/addressing.ts): name sanitisation, the
 * persisted folder→name registry, and collision-qualification — the part that must NEVER silently
 * map two different folders to one agent. Runs against an isolated PAW_HOME so real paw state is
 * untouched, and uses real temp directories (folderToName canonicalises via realpath). Run:
 * pnpm check:addressing
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.PAW_HOME = mkdtempSync(join(tmpdir(), "paw-home-"));

const {
  sanitizeAgentName,
  folderToName,
  setFolderName,
  folderForName,
  canonicalDir,
  resolveModel,
  assertUnambiguousTarget,
  psRowAlive,
  psRowRunning,
  spawnAction,
  STARTING_GRACE_MS,
  registerInstance,
  agentNamesForFolder,
  resolveFolderAgent,
  lookupFolderName,
  agentRecord,
  setPersonaKeys,
  listAgents,
  ensurePersonaFile,
  withChannelGrants,
  personaFilePath: personaPath,
} = await import("../src/addressing.ts");

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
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

const NAME_RE = /^[A-Za-z0-9_-]+$/;

// sanitizeAgentName always yields a valid bare manager token.
assert(sanitizeAgentName("/a/b/web") === "web", "basename used as the name");
assert(sanitizeAgentName("/a/b/my.cool repo!") === "my-cool-repo", "unsafe chars collapse to single dashes");
assert(sanitizeAgentName("/a/b/--edge--") === "edge", "leading/trailing dashes trimmed");
assert(sanitizeAgentName("/") === "root", "filesystem root falls back to 'root'");
assert(NAME_RE.test(sanitizeAgentName("/a/b/π≈3 spaces")), "sanitised name matches the manager name charset");

// folderToName: deterministic, idempotent, and collision-safe across DIFFERENT folders.
const space = "test";
const root = realpathSync(mkdtempSync(join(tmpdir(), "paw-fld-")));
const a = mkdtempSync(join(root, "alpha-"));
const aWeb = canonicalDir(mkdir(a, "web"));
const b = mkdtempSync(join(root, "beta-"));
const bWeb = canonicalDir(mkdir(b, "web"));

const n1 = folderToName(space, aWeb);
assert(n1 === "web", "first 'web' folder gets the clean basename");
assert(folderToName(space, aWeb) === "web", "same folder always resolves to the same name (idempotent)");

const n2 = folderToName(space, bWeb);
assert(n2 !== n1, "a second different folder named 'web' does NOT collide onto the first");
assert(n2.startsWith("web-") && NAME_RE.test(n2), "the collision is qualified with a hash suffix, still a valid name");
assert(folderToName(space, bWeb) === n2, "the qualified name is stable for that folder too");

// setFolderName: force a session-derived name (cleaned), rename in place, qualify cross-folder collisions.
const cSess = canonicalDir(mkdir(mkdtempSync(join(root, "gamma-")), "svc"));
const set1 = setFolderName(space, cSess, "my research!");
assert(set1.name === "my-research" && set1.previous === undefined, "setFolderName seeds a new mapping, cleaned to charset");
const set2 = setFolderName(space, cSess, "renamed");
assert(set2.name === "renamed" && set2.previous === "my-research", "setFolderName renames in place, returning the previous name");
assert(folderForName(space, "renamed") === cSess, "folderForName reverse-resolves name → folder");
// A name already held by a DIFFERENT folder is qualified, not collided onto.
const dSess = canonicalDir(mkdir(mkdtempSync(join(root, "delta-")), "svc2"));
assert(setFolderName(space, dSess, "renamed").name.startsWith("renamed-"), "setFolderName qualifies a name taken by another folder");
// Empty-after-clean falls back to the basename.
const eSess = canonicalDir(mkdir(mkdtempSync(join(root, "eps-")), "svc3"));
assert(setFolderName(space, eSess, "!!!").name === "svc3", "setFolderName falls back to basename when the desired cleans to empty");

// ── EXTRA instances (a persona with paw-extra: true): >1 agent per folder, opt-in via registerInstance.
const multi = canonicalDir(mkdir(mkdtempSync(join(root, "multi-")), "api"));
assert(folderToName(space, multi) === "api", "folderToName seeds the folder's DEFAULT agent");
assert(registerInstance(space, multi, "api-worker") === "api-worker", "registerInstance mints an EXTRA agent at the same folder");
assert(folderToName(space, multi) === "api", "registerInstance does NOT move the folder's default");
assert(folderForName(space, "api-worker") === multi, "folderForName resolves an EXTRA → its folder");
assert(folderForName(space, "api") === multi, "folderForName still resolves the DEFAULT");
assert(agentRecord(space, "api-worker")?.extra === true && agentRecord(space, "api")?.extra === false, "the extra is marked in ITS persona (paw-extra); the default is not");
// Idempotent + name-cleaning + fail-loud on empty-after-clean.
assert(registerInstance(space, multi, "api-worker") === "api-worker", "registerInstance is idempotent for the same name→folder");
assert(registerInstance(space, multi, "api worker#2") === "api-worker-2", "registerInstance cleans the name to the safe charset");
assert(throws(() => registerInstance(space, multi, "!!!")), "registerInstance fails loud when the name cleans to empty");
// Global uniqueness: an extra can't equal a DEFAULT, another EXTRA, or this folder's OWN default.
assert(throws(() => registerInstance(space, multi, "web")), "registerInstance rejects a name equal to another folder's default");
assert(throws(() => registerInstance(space, multi, "api")), "registerInstance rejects this folder's own default name");
const multi2 = canonicalDir(mkdir(mkdtempSync(join(root, "multi2-")), "api2"));
assert(throws(() => registerInstance(space, multi2, "api-worker")), "registerInstance rejects a name already held by another extra");
// Reverse guard: folderToName / setFolderName won't MINT/SET a default that collides with an existing extra.
const clash = canonicalDir(mkdir(mkdtempSync(join(root, "clash-")), "api-worker"));
const clashName = folderToName(space, clash);
assert(clashName !== "api-worker" && clashName.startsWith("api-worker-"), "folderToName qualifies a default that would collide with an extra");
const clash2 = canonicalDir(mkdir(mkdtempSync(join(root, "clash2-")), "svcX"));
assert(setFolderName(space, clash2, "api-worker").name.startsWith("api-worker-"), "setFolderName qualifies a default that would collide with an extra");
// agentNamesForFolder: the default + every extra for a folder.
const multiNames = agentNamesForFolder(space, multi);
assert(
  multiNames.length === 3 && multiNames.includes("api") && multiNames.includes("api-worker") && multiNames.includes("api-worker-2"),
  "agentNamesForFolder returns the default plus all extras",
);
assert(
  agentNamesForFolder(space, aWeb).length === 1 && agentNamesForFolder(space, aWeb)[0] === "web",
  "agentNamesForFolder returns just the default when a folder has no extras",
);
assert(resolveFolderAgent(space, multi) === "api", "resolveFolderAgent prefers the default when extras also exist");
assert(resolveFolderAgent(space, aWeb) === "web", "resolveFolderAgent is the default on a one-agent folder");
{
  const oc = canonicalDir(mkdir(mkdtempSync(join(root, "oc-")), "paw-opencode"));
  assert(registerInstance(space, oc, "opencode1") === "opencode1", "extra-only folder (no default) — opencode1");
  assert(lookupFolderName(space, oc) === undefined, "extra-only folder has no default");
  assert(resolveFolderAgent(space, oc) === "opencode1", "chat/attach . uses the sole extra, does not mint a claude default");
  assert(lookupFolderName(space, oc) === undefined, "resolveFolderAgent does not write a default beside the extra");
  assert(registerInstance(space, oc, "opencode2") === "opencode2", "second extra at the extra-only folder");
  assert(throws(() => resolveFolderAgent(space, oc)), "several extras and no default → fail loud (never invent which, never mint claude)");
}
// listAgents: union of defaults and extras.
const listed = listAgents(space);
assert(listed.some((r) => r.name === "api" && r.folder === multi), "listAgents includes the default");
assert(listed.some((r) => r.name === "api-worker" && r.folder === multi), "listAgents includes the extra");
// Forgetting an extra is deleting its persona — the folder's default is a separate file and stays.
rmSync(personaPath(space, "api-worker-2"));
assert(folderForName(space, "api-worker-2") === undefined, "the removed extra no longer resolves");
assert(folderToName(space, multi) === "api", "removing an extra leaves the folder's default intact");
assert(!listAgents(space).some((r) => r.name === "api-worker-2"), "the removed extra is gone from listAgents");
// setFolderName replacing a default leaves the old persona as an ORPHAN (no folder), never deleted.
assert(folderForName(space, "my-research") === undefined, "a replaced default no longer resolves to the folder");
assert(readFileSync(personaPath(space, "my-research"), "utf8").includes("name: my-research"), "…but its persona file survives as an orphan");
// A path-shaped token is never read as a persona filename (no traversal via a name lookup).
assert(folderForName(space, "../test/personas/api") === undefined, "folderForName rejects a path-shaped name");

// Registration writes an UNBORN persona (folder, no body); the first spawn gives it a pin + body, and
// keeps a pin adopt already wrote.
{
  const unborn = readFileSync(personaPath(space, "api-worker"), "utf8");
  assert(!/resume:/.test(unborn) && unborn.includes(`pawCwd: ${multi}`), "registration writes cwd, no pin yet");
  const born = readFileSync(ensurePersonaFile(space, "api-worker"), "utf8");
  assert(/resume: \S+/.test(born) && /paw agent for the "api-worker"/.test(born) && born.includes(`pawCwd: ${multi}`), "first spawn mints pin + body, keeps cwd");
  assert(readFileSync(ensurePersonaFile(space, "api-worker"), "utf8") === born, "a born persona is never re-minted");
  setPersonaKeys(space, "api", { resume: "adopted-1" });
  assert(/resume: adopted-1\n/.test(readFileSync(ensurePersonaFile(space, "api"), "utf8")), "an adopted pin on an unborn persona survives birth");
  const custom = personaPath(space, "custom");
  writeFileSync(custom, "---\r\nname: custom\r\n---\r\nmy own words\r\n");
  setPersonaKeys(space, "custom", { pawCwd: multi, "paw-extra": "true" });
  assert(readFileSync(custom, "utf8").endsWith("my own words\n") && agentRecord(space, "custom")?.extra === true, "setPersonaKeys keeps a CRLF body");
  rmSync(custom);
  // A hand-written claude persona (body, no pin) is pinned on its next spawn; a non-claude one is not.
  const handmade = personaPath(space, "handmade");
  writeFileSync(handmade, `---\nname: handmade\npawCwd: ${multi}\n---\nmy own words\n`);
  const pinned = readFileSync(ensurePersonaFile(space, "handmade"), "utf8");
  assert(/resume: \S+/.test(pinned) && pinned.endsWith("my own words\n"), "a pinless hand-written claude persona gets a pin, body kept");
  assert(readFileSync(ensurePersonaFile(space, "handmade"), "utf8") === pinned, "…and is never re-pinned");
  writeFileSync(handmade, `---\nname: handmade\nagent: codex\npawCwd: ${multi}\n---\nmy own words\n`);
  assert(!/resume:/.test(readFileSync(ensurePersonaFile(space, "handmade"), "utf8")), "a pinless codex persona is left alone");
  rmSync(handmade);
}

// MIGRATION: a pre-persona install (folders.json + agents.json) folds into its personas exactly once.
{
  const mig = "migrate";
  const dir = join(process.env.PAW_HOME!, "spaces", mig);
  mkdirSync(join(dir, "personas"), { recursive: true });
  writeFileSync(join(dir, "folders.json"), JSON.stringify({ [aWeb]: "old-web", [multi]: "old-api" }));
  writeFileSync(join(dir, "agents.json"), JSON.stringify({ "old-extra": multi }));
  writeFileSync(join(dir, "personas", "old-web.md"), "---\nname: old-web\nresume: keep-me\n---\nhand-written\n");
  assert(folderForName(mig, "old-web") === aWeb && lookupFolderName(mig, multi) === "old-api", "migration: defaults resolve from their personas");
  assert(agentRecord(mig, "old-extra")?.extra === true && folderForName(mig, "old-extra") === multi, "migration: the extra stays an extra");
  assert(/resume: keep-me/.test(readFileSync(join(dir, "personas", "old-web.md"), "utf8")), "migration: an existing persona keeps its pin + body");
  assert(existsSync(join(dir, "folders.json")) && existsSync(join(dir, "registry.v2")), "migration: legacy file kept for old releases, marker written");
  writeFileSync(join(dir, "folders.json"), JSON.stringify({ [bWeb]: "late-entry" })); // an old release writing after migration
  assert(folderForName(mig, "late-entry") === undefined, "migration: runs once — the side-tables are never read again");
  assert(listAgents(mig).length === 3, "migration: every legacy agent is listed, none vanish");
}

// assertUnambiguousTarget: a BARE token that's BOTH a registered agent name AND a folder basename in
// the cwd must fail loud; everything with a single valid interpretation (or an explicit sigil) resolves.
// `aWeb` is registered as "web"; chdir into `b`, whose child folder `web` (bWeb) is a DIFFERENT path —
// so `web` is genuinely ambiguous there.
const cwd0 = process.cwd();
process.chdir(b);
assert(throws(() => assertUnambiguousTarget(space, "web")), "bare 'web' (a known name AND a folder here) fails loud");
assert(!throws(() => assertUnambiguousTarget(space, "./web")), "'./web' (explicit path sigil) is exempt — no throw");
assert(!throws(() => assertUnambiguousTarget(space, ".")), "'.' (the cwd) is exempt — no throw");
assert(!throws(() => assertUnambiguousTarget(space, "github:o/web")), "a github: handle is exempt — no throw");
assert(!throws(() => assertUnambiguousTarget(space, "web@feature")), "a <repo>@<branch> ref is exempt — no throw");
assert(!throws(() => assertUnambiguousTarget(space, "renamed")), "a known name with no matching folder here resolves (no throw)");
mkdir(b, "solo"); // a folder here that is NOT a registered agent name → unambiguous folder
assert(!throws(() => assertUnambiguousTarget(space, "solo")), "a folder here that isn't a known name resolves (no throw)");
assert(!throws(() => assertUnambiguousTarget(space, undefined)), "no target is exempt — no throw");
process.chdir(cwd0);

// canonicalDir fails loud on a non-directory / missing path.
assert(throws(() => canonicalDir(join(root, "does-not-exist-zzz"))), "canonicalDir throws on a missing path");
// ...and on a blank target (regression: resolve("") returns cwd → would silently address it).
assert(throws(() => canonicalDir("")), "canonicalDir throws on an empty target (no silent cwd default)");
assert(throws(() => canonicalDir("   ")), "canonicalDir throws on a whitespace-only target");

// A registry that is valid JSON but NOT an object must fail loud — including a JSON array, which a
// bare typeof check would miss (regression: array slipped past → data loss + silent collisions).
const arraySpace = "arr";
const arrDir = join(process.env.PAW_HOME!, "spaces", arraySpace);
mkdirSync(arrDir, { recursive: true });
writeFileSync(join(arrDir, "folders.json"), '["a","b"]');
assert(throws(() => folderToName(arraySpace, aWeb)), "folderToName throws on a JSON-array registry (not a plain object)");

// resolveModel: explicit --model wins, else PAW_MODEL env, else undefined; blank counts as unset.
delete process.env.PAW_MODEL;
assert(resolveModel(undefined) === undefined, "resolveModel: no flag + no env => undefined");
assert(resolveModel("opus") === "opus", "resolveModel: explicit flag used when no env");
process.env.PAW_MODEL = "sonnet";
assert(resolveModel(undefined) === "sonnet", "resolveModel: PAW_MODEL env used when no flag");
assert(resolveModel("opus") === "opus", "resolveModel: explicit flag overrides PAW_MODEL env");
process.env.PAW_MODEL = "   ";
assert(resolveModel(undefined) === undefined, "resolveModel: blank PAW_MODEL is treated as unset (no fabricated default)");
delete process.env.PAW_MODEL;

// spawnAction / psRowAlive: the wake gate. A listed-but-dead agent (crash/bounce zombie) must RESTART,
// not be reused — the bug where `paw dm`/`paw chat` couldn't wake an offline-but-listed agent.
assert(spawnAction([], "paw") === "start", "spawnAction: unmanaged name => start");
assert(spawnAction([{ name: "paw", status: "running", mesh: "idle" }], "paw") === "reuse", "spawnAction: running+idle => reuse");
assert(spawnAction([{ name: "paw", status: "running", mesh: "working" }], "paw") === "reuse", "spawnAction: running+working => reuse");
assert(spawnAction([{ name: "paw", status: "running", mesh: "absent" }], "paw") === "reuse", "spawnAction: mid-start (absent) => reuse (don't kill a legit boot)");
assert(spawnAction([{ name: "paw", status: "running", mesh: "offline" }], "paw") === "restart", "spawnAction: listed but mesh offline => restart (the wake bug)");
assert(spawnAction([{ name: "paw", status: "exited", mesh: "offline" }], "paw") === "restart", "spawnAction: exited => restart");
assert(spawnAction([{ name: "other", status: "running", mesh: "idle" }], "paw") === "start", "spawnAction: only a DIFFERENT name is live => start ours");
assert(psRowAlive({ name: "x", status: "running", mesh: "idle" }), "psRowAlive: running+idle is alive");
assert(!psRowAlive({ name: "x", status: "running", mesh: "offline" }), "psRowAlive: mesh offline is dead");
assert(!psRowAlive({ name: "x", status: "exited", mesh: "offline" }), "psRowAlive: exited AND offline is dead");
// 2026-09-23: a second tmux server took the socket; the manager marked 20 heartbeating agents `exited`
// and `paw attach evals` tried to restart a live one. The agent's own presence outranks the runtime's view.
assert(psRowAlive({ name: "x", status: "exited", mesh: "idle" }), "psRowAlive: exited but heartbeating `idle` is ALIVE — the terminal is lost, not the agent");
assert(psRowAlive({ name: "x", status: "exited", mesh: "working" }), "psRowAlive: exited but `working` is alive");
assert(spawnAction([{ name: "evals", status: "exited", mesh: "idle" }], "evals") === "reuse", "spawnAction: the split-tmux case REUSES (was: restart a live agent)");
assert(!psRowAlive({ name: "x", status: "exited", mesh: "absent" }), "psRowAlive: exited and never reached the mesh is dead");
assert(psRowRunning({ status: "running", mesh: "offline" }), "psRowRunning: a running seat off the mesh is still running (restart revives it)");
assert(psRowRunning({ status: "exited", mesh: "idle" }) && psRowRunning({ status: "running", mesh: "absent" }), "psRowRunning: heartbeating or mid-start is running");
assert(!psRowRunning({ status: "exited", mesh: "offline" }), "psRowRunning: exited AND offline is down");
{
  const { tmuxSplitAdvice } = await import("../src/native-attach.ts");
  const adv = tmuxSplitAdvice("evals", { agentServer: 30256, socketServer: 57464, socketPath: "/private/tmp/tmux-501/default" });
  assert(adv.includes("mv /private/tmp/tmux-501/default /private/tmp/tmux-501/default-57464 && kill -USR1 30256"), "split advice: moves the NEWER server's socket aside, then SIGUSR1s the one that lost its own");
  assert(adv.includes("tmux -S /private/tmp/tmux-501/default-57464 attach"), "split advice: says how to still reach the newer server's agents");
}
// 2026-10-20: Homebrew upgraded tmux 3.5a → 3.8 under a live 3.5a server; a 3.8 client can't attach
// to it ("open terminal failed: not a terminal"). attachTmux must name the cause and both ways out.
{
  const { tmuxVersionMismatch, matchingTmuxClient } = await import("../src/native-attach.ts");
  const base = { space: "paw", name: "firegoat-cli", matchingClient: "/h/.local/opt/tmux-3.5a/bin/tmux" };
  assert(tmuxVersionMismatch({ ...base, serverVersion: "3.8\n", clientVersion: "tmux 3.8\n", matchingClientExists: false }) === undefined, "tmux versions: same server + client (with `tmux -V`'s prefix and newlines) is no mismatch");
  const have = tmuxVersionMismatch({ ...base, serverVersion: "3.5a", clientVersion: "tmux 3.8", matchingClientExists: true }) ?? "";
  assert(/server is 3\.5a but this tmux client is 3\.8/.test(have) && /predates a tmux upgrade/.test(have), "tmux versions: a mismatch names both versions and the cause");
  assert(have.includes(`/h/.local/opt/tmux-3.5a/bin/tmux attach-session -t '=cotal-paw' \\; select-window -t 'cotal-paw:firegoat-cli'`), "tmux versions: names the exact attach command with the matching client");
  assert(/restart the tmux server/.test(have) && /whole fleet/.test(have) && /operator's go/.test(have), "tmux versions: the restart way out says it takes the whole fleet and needs the operator's go");
  const none = tmuxVersionMismatch({ ...base, serverVersion: "3.5a", clientVersion: "tmux 3.8", matchingClientExists: false }) ?? "";
  assert(/there is none at \/h\/\.local\/opt\/tmux-3\.5a\/bin\/tmux; build tmux 3\.5a there/.test(none) && none.includes("--prefix=/h/.local/opt/tmux-3.5a)"), "tmux versions: with no matching client, says to build that version at that prefix");
  assert(matchingTmuxClient("3.5a").endsWith("/.local/opt/tmux-3.5a/bin/tmux"), "tmux versions: the matching client lives at ~/.local/opt/tmux-<server version>/bin/tmux");
}
// `absent` = mid-start, which the PURE gate still calls alive so a legitimate boot is never killed.
// The BOUND lives in ensureAgentSpawned: an agent that never leaves `starting…` is a failed boot, not
// a slow one, and reusing it forever is what made `paw chat research` unreachable for 13 hours with no
// way to clear it. Asserted here so the two halves can't drift: the gate stays permissive, the grace
// exists, and it is long enough that a real boot wins the race.
assert(psRowAlive({ name: "x", status: "running", mesh: "absent" }), "psRowAlive: mid-start is still alive to the pure gate");
assert(STARTING_GRACE_MS >= 10_000, "starting grace is generous — killing a live boot costs a resume, the alternative cost 13h");

// --- channel grants ---------------------------------------------------------
// paw agents were locked to reading #general and could post nowhere: cotal defaults an omitted
// allowSubscribe to "read what you subscribe to" and an omitted allowPublish to DENY, and paw
// declared neither. These assert the grant is minted, is real YAML, and never widens a persona that
// already states its own scope.
{
  const { loadAgentFile } = await import("@cotal-ai/core");

  const fresh = ensurePersonaFile("grantspace", "granted");
  const def = loadAgentFile(fresh);
  assert(def.allowSubscribe?.includes(">") === true, "persona: minted with allowSubscribe [>]");
  assert(def.allowPublish?.includes(">") === true, "persona: minted with allowPublish [>]");
  // The quoting is the point: a bare `>` is YAML's folded-block indicator, so an unquoted grant
  // would parse as a string rather than a one-entry list (or fail outright).
  assert(readFileSync(fresh, "utf8").includes('allowSubscribe: [">"]'), "persona: grant is QUOTED (bare > is a YAML block scalar)");
  assert(def.name === "granted" && /resume:/.test(readFileSync(fresh, "utf8")), "persona: still carries name + resume pin");

  // An existing pre-grant persona self-heals on the next spawn, keeping its resume pin and body.
  const legacy = personaPath("grantspace", "legacy");
  writeFileSync(legacy, "---\nname: legacy\nresume: 1234\n---\nI am a legacy persona.\n");
  const healed = readFileSync(ensurePersonaFile("grantspace", "legacy"), "utf8");
  assert(healed.includes('allowPublish: [">"]'), "persona: legacy file gains the grant");
  assert(healed.includes("resume: 1234") && healed.includes("I am a legacy persona."), "persona: upgrade keeps pin + body");
  assert(loadAgentFile(personaPath("grantspace", "legacy")).allowSubscribe?.includes(">") === true, "persona: upgraded file still loads");

  // Write-if-absent per KEY — an operator who narrowed one agent is never widened by a later spawn.
  const narrow = "---\nname: narrow\nallowSubscribe: [general]\n---\nbody\n";
  const widened = withChannelGrants(narrow);
  assert(widened?.includes("allowSubscribe: [general]") === true, "grants: an explicit narrow scope is KEPT verbatim");
  assert(widened?.includes('allowPublish: [">"]') === true, "grants: the missing key is still added");
  assert(withChannelGrants('---\nname: x\nsubscribe: [general]\nallowSubscribe: [">"]\nallowPublish: [">"]\n---\nb\n') === undefined, "grants: fully-granted file is a no-op (no rewrite)");
  // cotal ≥0.33: an omitted `subscribe` means NO channel, not `[general]` — the read set must be stated.
  assert(withChannelGrants('---\nname: x\nallowSubscribe: [">"]\nallowPublish: [">"]\n---\nb\n')?.includes("subscribe: [general]") === true, "grants: a pre-0.33 persona gains an explicit subscribe: [general]");
  assert(withChannelGrants("---\nname: x\nsubscribe: [ops]\n---\nb\n")?.includes("subscribe: [ops]") === true, "grants: an explicit subscribe is kept, never overwritten with general");
  assert(healed.includes("subscribe: [general]"), "persona: legacy file gains the explicit read set");
  assert(loadAgentFile(personaPath("grantspace", "legacy")).subscribe?.includes("general") === true, "persona: the upgraded file reads #general");
  assert(withChannelGrants("no frontmatter here") === undefined, "grants: a file with no frontmatter is left alone, not thrown on");
  assert(withChannelGrants("---\r\nname: x\r\n---\r\nbody\r\n")?.includes('\r\nallowPublish: [">"]\r\n') === true, "grants: CRLF file keeps CRLF");
}

// `paw claude --name <n>`: the name is bound to the folder it runs in BEFORE the spawn (eas-relay, 2026-10-27).
{
  const { bindNameToFolder, elsewhereHint, spacesHoldingAgent } = await import("../src/addressing.ts");
  const sp = "claude-name";
  const base = realpathSync(mkdtempSync(join(tmpdir(), "paw-claude-name-")));
  const relay = mkdir(base, "eas-relay");
  const other = mkdir(base, "elsewhere");
  bindNameToFolder(sp, relay, "eas-relay");
  assert(agentRecord(sp, "eas-relay")?.folder === relay && agentRecord(sp, "eas-relay")?.extra === false, "claude --name <folder's own name>: cwd recorded, it IS the folder default (no paw-extra)");
  bindNameToFolder(sp, relay, "relay-2");
  assert(agentRecord(sp, "relay-2")?.folder === relay && agentRecord(sp, "relay-2")?.extra === true, "claude --name <other>: cwd + paw-extra: true");
  bindNameToFolder(sp, relay, "relay-2");
  assert(agentNamesForFolder(sp, relay).join() === "eas-relay,relay-2", "idempotent for the same folder");
  bindNameToFolder(sp, other, "solo");
  assert(agentRecord(sp, "solo")?.extra === true, "a name unlike the folder's basename, no default there → an extra (the default stays the basename)");
  assert(throws(() => bindNameToFolder(sp, other, "relay-2")), "a name bound to ANOTHER folder fails loud");
  let msg = "";
  try { bindNameToFolder(sp, other, "relay-2"); } catch (e) { msg = (e as Error).message; }
  assert(msg.includes(`already bound to ${relay}`) && agentRecord(sp, "relay-2")?.folder === relay, "…naming the folder it's bound to, and never rebinding");
  setPersonaKeys(sp, "orphan", { resume: "abc" });
  bindNameToFolder(sp, other, "orphan");
  assert(agentRecord(sp, "orphan")?.folder === other && readFileSync(personaPath(sp, "orphan"), "utf8").includes("resume: abc"), "an orphan persona (no cwd:) gains this folder, keeping its pin");
  assert(throws(() => bindNameToFolder(sp, relay, "bad name")), "an unsafe --name fails loud, never cleaned silently");

  // `paw start <name>` in the wrong space names the space that holds it.
  const { notRegisteredSkip } = await import("../src/start.ts");
  const { resolveStopName } = await import("../src/commands/stop.ts");
  setPersonaKeys("team2027-x", "evals-intern", { pawCwd: relay });
  assert(spacesHoldingAgent("evals-intern", sp).join() === "team2027-x", "spacesHoldingAgent finds the other local space's persona");
  assert(notRegisteredSkip(sp, "evals-intern") === `evals-intern (not registered in "${sp}" — it's in "team2027-x": add --space team2027-x)`, "start: skip line points at the right space");
  assert(notRegisteredSkip(sp, "nobody") === "nobody (not registered)", "start: a name no space holds keeps the plain line");
  assert(elsewhereHint("team2027-x", "evals-intern") === "", "no hint for the space it IS in");
  assert(resolveStopName(sp, "@evals-intern") === "evals-intern", "stop/restart: a leading @ is the agent sigil, not part of the name");
  let stopMsg = "";
  try { resolveStopName(sp, "evals-intern.x"); } catch (e) { stopMsg = (e as Error).message; }
  assert(/not an agent name or a folder/.test(stopMsg), `stop/restart: an unsafe token still fails loud (${stopMsg})`);
  rmSync(base, { recursive: true, force: true });
}

rmSync(process.env.PAW_HOME!, { recursive: true, force: true });

// wake gate busy-guard: an offline row with a recently-written transcript is BUSY, not a zombie.
{
  const { restartDespiteOffline, BUSY_GUARD_MS } = await import("../src/addressing.ts");
  const now = 1_000_000_000;
  assert(restartDespiteOffline(undefined, now) === true, "busy-guard: no mtime → no evidence → restart proceeds");
  assert(restartDespiteOffline(now - 30_000, now) === false, "busy-guard: written 30s ago → busy → do NOT restart");
  assert(restartDespiteOffline(now - BUSY_GUARD_MS - 1, now) === true, "busy-guard: older than the window → restart");
  assert(restartDespiteOffline(now + 60_000, now) === true, "busy-guard: an mtime in the FUTURE (clock skew) is not evidence");
}

// An agent a previous manager spared (cotal >=0.49) is LIVE on the roster but absent from ps. The
// roster witness: live status + fresh heartbeat, and never a `paw sleep` stand-in.
{
  const { presenceLive, pickRoster, isStandIn, ROSTER_FRESH_MS } = await import("../src/roster.ts");
  const { standInActor } = await import("../src/sleep-state.ts");
  const now = 2_000_000_000;
  assert(presenceLive({ status: "idle", ts: now - 2000 }, now), "roster: idle + 2s-old heartbeat → live");
  assert(presenceLive({ status: "working", ts: now - 1000 }, now), "roster: working → live");
  assert(!presenceLive({ status: "offline", ts: now }, now), "roster: offline is never live");
  assert(!presenceLive({ status: "idle", ts: now - ROSTER_FRESH_MS - 1 }, now), "roster: a stale heartbeat (process died without saying offline) → not live");
  const sp = "test-roster";
  const p = (name: string, id: string, status: string, ts: number) => ({ card: { name, id, kind: "agent" }, status, ts }) as never;
  const standIn = `local.${standInActor(sp, "evals")}`;
  assert(isStandIn(sp, "evals", standIn) && !isStandIn(sp, "evals", "local.abc"), "roster: a sleep stand-in is recognised by its actor");
  const picked = pickRoster(sp, [p("evals", standIn, "idle", now), p("evals", "local.old", "offline", now - 99_000), p("evals", "local.real", "idle", now - 1000), p("other", "local.x", "idle", now)], new Set(["evals"]), now);
  assert(picked.get("evals")?.id === "local.real", "roster: picks the live incarnation over an offline one, ignores the stand-in and unwanted names");
  assert(!picked.has("other"), "roster: only wanted names are returned");
  const onlyStandIn = pickRoster(sp, [p("evals", standIn, "idle", now)], new Set(["evals"]), now);
  assert(!onlyStandIn.has("evals"), "roster: a sleeping agent's stand-in alone does NOT read as the agent running");
}

// Which process holds a session: cotal stamps COTAL_NAME/COTAL_SPACE into every agent it launches.
{
  const { parseCotalIdentity } = await import("../src/named.ts");
  const id = parseCotalIdentity("claude --dangerously-load-development-channels server:cotal TERM=xterm COTAL_NAME=evals COTAL_SPACE=paw HOME=/x");
  assert(id.name === "evals" && id.space === "paw", "identity: COTAL_NAME/COTAL_SPACE parsed from ps -E");
  assert(parseCotalIdentity("claude --resume abc").name === undefined, "identity: a standalone claude has no cotal identity");
  assert(parseCotalIdentity("x MY_COTAL_NAME=nope COTAL_NAME=evals_2").name === "evals_2", "identity: a suffix-alike variable is not mistaken for COTAL_NAME");
}

// The refusal, when paw still must refuse: plain words, the right fix, no invented duplicate.
{
  const { twoWriterRefusal, unmanagedNote } = await import("../src/addressing.ts");
  const base = { space: "paw", name: "evals", pin: "1234abcd-0000", cwd: "/w/evals", psNames: [] as string[] };
  const standalone = twoWriterRefusal({ ...base, holders: [{ pid: 14067, mesh: false }] });
  assert(/standalone claude \(pid 14067\), not a mesh agent/.test(standalone), "refusal: names a standalone claude and its pid");
  assert(/fix: paw adopt "\/w\/evals" --resume 1234abcd-0000 --force/.test(standalone), "refusal: standalone → the one adopt --force command that takes it over");
  assert(!/_2/.test(standalone), "refusal: no `_2-style duplicate` hint when no duplicate exists");
  const dup = twoWriterRefusal({ ...base, psNames: ["evals_2"], holders: [{ pid: 9, mesh: true, identity: { name: "evals_2", space: "paw" } }] });
  assert(/another mesh agent, "evals_2" \(pid 9\)/.test(dup) && /fix: paw stop evals_2/.test(dup), "refusal: a REAL duplicate is named, and stopped by name");
  const unknownMesh = twoWriterRefusal({ ...base, holders: [{ pid: 9, mesh: true, identity: {} }] });
  assert(/another mesh agent \(pid 9\)/.test(unknownMesh) && /fix: kill 9/.test(unknownMesh) && !/_2/.test(unknownMesh), "refusal: an unidentifiable mesh holder → kill <pid>, no invented duplicate name");
  const exiting = twoWriterRefusal({ ...base, justStopped: true, holders: [{ pid: 9, mesh: true, identity: { name: "evals", space: "paw" } }] });
  assert(/the copy paw just stopped \(pid 9\) still holds/.test(exiting), "refusal: our own just-stopped copy that won't exit is called exactly that");
  assert(unmanagedNote("evals") === "evals is running but not managed by the current manager — talking to it directly; `paw restart evals` re-adopts it", "note: the unmanaged-agent line");
}

// ── <owner>/<repo>@<branch> = the /tree/<branch> URL: the paw clone's STANDARD worktree (#88) ──────
// Hermetic: a LOCAL bare repo is "origin", and the paw clone at $PAW_HOME/repos/acme/widget is a plain
// `git clone` of it — resolveGithubTarget reuses an existing checkout, so gh/GitHub are never hit.
{
  const { execFileSync } = await import("node:child_process");
  const { parseGithubBranchRef, repoDir } = await import("../src/github.ts");
  const { branchWorktreeDir } = await import("../src/repo-layout.ts");
  const { resolveAddress, resolveExistingFolderArg, isAddressHandle } = await import("../src/address.ts");
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-C", cwd, "-c", "user.email=t@paw", "-c", "user.name=paw", "-c", "init.defaultBranch=main", ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const msgOf = (fn: () => unknown): string => {
    try {
      fn();
      return "";
    } catch (e) {
      return (e as Error).message;
    }
  };
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

  const base = realpathSync(mkdtempSync(join(tmpdir(), "paw-ghbranch-")));
  const origin = join(base, "origin.git");
  const seed = join(base, "seed");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["clone", "-q", origin, seed], { stdio: "ignore" });
  git(seed, "commit", "-q", "--allow-empty", "-m", "init");
  git(seed, "push", "-q", "origin", "HEAD:main");
  git(seed, "push", "-q", "origin", "HEAD:feat/x");
  const clone = repoDir("acme", "widget");
  mkdirSync(join(clone, ".."), { recursive: true });
  execFileSync("git", ["clone", "-q", origin, clone], { stdio: "ignore" });
  git(seed, "push", "-q", "origin", "HEAD:late/branch"); // pushed AFTER the clone: its remote-tracking refs are stale
  git(clone, "branch", "local-only"); // in the paw clone, never on origin

  const empty = realpathSync(mkdtempSync(join(tmpdir(), "paw-ghbranch-cwd-"))); // no local acme/widget here
  const local = realpathSync(mkdtempSync(join(tmpdir(), "paw-ghbranch-local-"))); // HAS a local acme/widget repo
  const localRepo = join(local, "acme", "widget");
  mkdirSync(localRepo, { recursive: true });
  git(localRepo, "init", "-q");
  git(localRepo, "commit", "-q", "--allow-empty", "-m", "init");
  const localWt = join(local, "widget-side");
  git(localRepo, "worktree", "add", "-q", "-b", "side", localWt);

  // Parse table: which strings are the GitHub branch form.
  const ref = { owner: "acme", repo: "widget", branch: "feat/x" };
  for (const t of ["acme/widget@feat/x", "gh:acme/widget@feat/x", "github:acme/widget@feat/x", "github:https://github.com/acme/widget@feat/x", "acme/widget.git@feat/x"]) {
    assert(same(parseGithubBranchRef(t, empty), ref), `#88 parse: ${t} → acme/widget branch feat/x`);
  }
  for (const t of ["acme/widget", "gh:acme/widget", "github:acme/widget#feat/x", "gh:acme/widget#feat/x", "widget@feat/x", "./acme/widget@feat/x", "~/acme/widget@x", "/abs/acme@x", "a/b/c@x", "@acme", "github:git@github.com:acme/widget.git"]) {
    assert(parseGithubBranchRef(t, empty) === undefined, `#88 parse: ${t} is not the GitHub branch form`);
  }
  assert(parseGithubBranchRef("acme/widget@side", local) === undefined, "#88 parse: a LOCAL acme/widget folder keeps <folder>@<branch> = its existing worktree");
  assert(msgOf(() => parseGithubBranchRef("acme/widget@", empty)).includes('missing a branch after "@"'), "#88 parse: a trailing @ fails loud");
  assert(msgOf(() => parseGithubBranchRef("gh:acme/widget@../evil", empty)).includes("unsafe branch"), "#88 parse: an unsafe branch fails loud");
  assert(msgOf(() => parseGithubBranchRef("acme/wid!get@x", empty)).includes("invalid repo"), "#88 parse: a bad repo name fails loud");

  // Resolution: every form lands on the SAME standard worktree as the /tree/ URL.
  const cwd0 = process.cwd();
  process.chdir(empty);
  try {
    const want = branchWorktreeDir(clone, "widget", "feat/x");
    const byAt = resolveAddress("acme/widget@feat/x", space);
    assert(byAt.kind === "worktree" && byAt.cwd === realpathSync(want), `#88 acme/widget@feat/x → the standard worktree ${want}`);
    assert(git(byAt.cwd, "rev-parse", "--abbrev-ref", "HEAD") === "feat/x", "#88 the worktree has feat/x checked out");
    for (const t of ["https://github.com/acme/widget/tree/feat/x", "gh:acme/widget@feat/x", "github:acme/widget@feat/x"]) {
      assert(resolveAddress(t, space).cwd === byAt.cwd, `#88 ${t} → the same worktree (reused)`);
    }
    assert(isAddressHandle("acme/widget@feat/x"), "#88 acme/widget@feat/x is an address handle (open/chat/dm route it)");
    assert(resolveExistingFolderArg("acme/widget@feat/x") === byAt.cwd, "#88 adopt/rename/sessions find the worktree paw made, without cloning");

    const late = resolveAddress("acme/widget@late/branch", space);
    assert(late.cwd === realpathSync(branchWorktreeDir(clone, "widget", "late/branch")), "#88 a branch pushed after the clone is fetched, then gets its worktree");
    const viaUrl = resolveAddress("https://github.com/acme/widget/tree/late/branch", space);
    assert(viaUrl.cwd === late.cwd, "#88 @ first, then the URL: still one worktree");
    const main = resolveAddress("acme/widget@main", space);
    assert(main.cwd === realpathSync(clone) && resolveAddress("https://github.com/acme/widget/tree/main", space).cwd === main.cwd, "#88 the clone's own checked-out branch (main) resolves to the clone, never a second checkout");
    assert(main.kind === "repo" && resolveExistingFolderArg("acme/widget@main") === main.cwd, "#88 …as the repo agent's folder, for non-minting verbs too");

    const missing = msgOf(() => resolveAddress("acme/widget@nope", space));
    assert(missing.includes('no branch "nope" on origin') && !existsSync(branchWorktreeDir(clone, "widget", "nope")), "#88 a branch missing on origin fails loud naming it, no worktree made");
    assert(msgOf(() => resolveAddress("acme/widget@local-only", space)).includes('no branch "local-only" on origin'), "#88 a branch only in the local clone is refused too");
    assert(msgOf(() => resolveExistingFolderArg("acme/widget@late/x")).includes("paw open acme/widget@late/x"), "#88 non-minting verbs name the open that makes the worktree");
    const notGit = msgOf(() => resolveAddress("nosuchfolder@main", space));
    assert(notGit.includes("<owner>/<repo>@<branch>") && notGit.includes("/tree/<branch>"), "#88 <folder>@<branch> on a non-repo names the GitHub forms that work");
  } finally {
    process.chdir(cwd0);
  }

  process.chdir(local);
  try {
    assert(resolveAddress("acme/widget@side", space).cwd === realpathSync(localWt), "#88 local acme/widget@side → that local repo's existing worktree");
    assert(msgOf(() => resolveAddress("acme/widget@feat/x", space)).includes(`no branch "feat/x" in`), "#88 a local folder wins: acme/widget@feat/x here never touches the paw clone");
  } finally {
    process.chdir(cwd0);
  }
  rmSync(base, { recursive: true, force: true });
  rmSync(empty, { recursive: true, force: true });
  rmSync(local, { recursive: true, force: true });
}

if (failures > 0) {
  console.error(`\n${failures} paw addressing check(s) failed`);
  process.exit(1);
}
console.log("\nall paw addressing checks passed 🐾");

// helper: make a child dir with an exact name (mkdtemp only takes a prefix) and return its path.
function mkdir(parent: string, name: string): string {
  const p = join(parent, name);
  mkdirSync(p, { recursive: true });
  return p;
}

{
  const { isNameHeldRefusal } = await import("../src/addressing.ts");
  const refusal = 'the name "queue-ea" is hard-pinned (--name/identity override) but is already held by a live incarnation (managed here, an unmanaged foreground/connector session, or another manager\'s agent); a pinned same-name collision refuses at accept - pick another name or despawn the existing one';
  if (!isNameHeldRefusal(refusal)) throw new Error("isNameHeldRefusal: the manager's pinned-name collision must be recognised (retry, never `_2`)");
  if (isNameHeldRefusal("unknown connector \"x\"") || isNameHeldRefusal(undefined)) throw new Error("isNameHeldRefusal: other refusals must not be retried");
  console.log("  ok  a hard-pinned name collision is recognised for retry; other refusals are not");
}

// ── registeredAgentFor: a dotted word you already have an agent for is THAT agent (2026-09-24) ─────
{
  const { registeredAgentFor, setFolderName: sfn, ensurePersonaFile: epf } = await import("../src/addressing.ts");
  const sp = "dotted";
  const base = mkdtempSync(join(tmpdir(), "paw-dotted-"));
  const site = join(base, "caffeinum", "getslash.co");
  mkdirSync(site, { recursive: true });
  const { name } = sfn(sp, site, "getslash-co");
  epf(sp, name);
  const byFolder = registeredAgentFor(sp, "getslash.co");
  if (byFolder?.name !== "getslash-co" || byFolder.folder !== site) throw new Error(`registeredAgentFor: \`getslash.co\` must find the agent whose folder is CALLED that (got ${JSON.stringify(byFolder)})`);
  if (registeredAgentFor(sp, "getslash-co")?.name !== "getslash-co") throw new Error("registeredAgentFor: the exact name resolves");
  if (registeredAgentFor(sp, "unknown.example") !== undefined) throw new Error("registeredAgentFor: an unregistered dotted word is undefined — the caller may still treat it as a website");
  // Two folders called `site.dev`, neither agent NAMED `site-dev` → the folder name alone is ambiguous.
  const a = join(base, "a", "site.dev");
  const b = join(base, "b", "site.dev");
  mkdirSync(a, { recursive: true });
  mkdirSync(b, { recursive: true });
  epf(sp, sfn(sp, a, "site-alpha").name);
  epf(sp, sfn(sp, b, "site-beta").name);
  let threw = "";
  try { registeredAgentFor(sp, "site.dev"); } catch (e) { threw = (e as Error).message; }
  if (!threw.includes("say which")) throw new Error("registeredAgentFor: two folders by that basename (no name match) must fail loud, never pick one");
  // A NAME match is specific and wins: the sanitized `getslash-co` is what paw names that folder's agent.
  const twin = join(base, "other", "getslash.co");
  mkdirSync(twin, { recursive: true });
  epf(sp, sfn(sp, twin, "getslash-co-2").name);
  if (registeredAgentFor(sp, "getslash.co")?.folder !== site) throw new Error("registeredAgentFor: the sanitized-name match beats a basename twin");
  // resolveAddress looks the dotted word up in the NAMED space, never PAW_SPACE's (2026-12-01 sweep): under
  // PAW_SPACE=<another space> with no such agent, `paw chat getslash.co --space dotted` is still the agent.
  const { resolveAddress } = await import("../src/address.ts");
  const savedSpace = process.env.PAW_SPACE;
  process.env.PAW_SPACE = "dotted-elsewhere";
  const cwd0 = process.cwd();
  process.chdir(base); // no local `getslash.co` folder here, so the registry decides
  const named = resolveAddress("getslash.co", sp);
  process.chdir(cwd0);
  if (savedSpace === undefined) delete process.env.PAW_SPACE;
  else process.env.PAW_SPACE = savedSpace;
  if (named.cwd !== site || named.kind !== "folder") throw new Error(`resolveAddress: a dotted word must resolve in the named space, not PAW_SPACE (got ${JSON.stringify(named)})`);
  console.log("  ok  registeredAgentFor: a dotted word finds the agent by folder name / sanitized name; ambiguity fails loud; unknown stays undefined; resolveAddress reads the named space");
}
