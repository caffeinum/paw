/**
 * Folder → agent addressing for paw. The manager's ps row carries a LIVE agent's cwd, but the manager
 * is not durable (empty after a restart) and never knew the session id, so paw keeps the durable part
 * itself — in the persona files cotal already loads at spawn (see {@link agentRecord}). Spawning +
 * presence still go through cotal (the manager control plane and the endpoint roster).
 *
 * Built on cotal, never forking it: spawns invoke the manager's own `spawn` command on its v0.4
 * service endpoint (`src/control.ts`) exactly as cotal's own `spawn` does, and the human peer is a
 * plain CotalEndpoint.
 */
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  CotalEndpoint,
  DEV_OWNER,
  loadCotalConfig,
  spaceConfigPath,
  mintCreds,
  mintLifecycleUid,
  newIdentity,
  parseShareSelection,
  principalKey,
  type Identity,
} from "@cotal-ai/core";
// auth-path helpers moved to @cotal-ai/workspace in cotal v0.8 (#120).
import { authDir, isTrustedProject, loadSpaceAuth } from "@cotal-ai/workspace";
import { pawCotalRoot } from "./cotal-root.ts";
import { claudeDirs } from "./claude-dirs.ts";
import { confineAndTrustCwd, confineCwdOnly, isFolderTrusted, pawTrustedFolder, pretrustFolder } from "./cwd.ts";
import { readForeground } from "./foreground.ts";
import { awaitStandInYield, clearSleep, prepareWake, sleepLog, sleepState, standInHolder } from "./sleep-state.ts";
import { clearRestartHistory, markStuck, readRestartHistory, recordRestart, restartVerdict } from "./restart-history.ts";
import { presenceLive, readMeshRoster } from "./roster.ts";
import { probeRefusedLine, PRESENCE_PROBE_MS, presenceLatchRefusal, probePresenceWrites, type PresenceHealth } from "./presence-health.ts";
import { pawServer } from "./server.ts";
import { readRemoteMesh } from "./remote-mesh.ts";
import { presenceProbeCreds } from "./remote-creds.ts";
import { withFileLock, withFileLockAsync, type LockOpts } from "./lock.ts";
import { liveSessionProcs, meshAgentSession, meshIdentity, type LiveSessionProc } from "./named.ts";
import { ORIGIN, readTeleported, startThereCommand, teleportedRefusal } from "./teleport-plan.ts";
import { elsewhereClause, localNameFor, ownedHere, resolve as resolveNamespace, stateWords } from "./namespace.ts";
import { spaceChoice } from "./space.ts";
import type { Elsewhere } from "./hosted.ts";
import { checkKitArgs, ensureKitBinary, isKitProvider, KIT_AGENT, preflightKitArgs, readKitPersona } from "./kit.ts";
import { HERMES_AGENT } from "./hermes-profile.ts";
import { ACP_AGENT, NODECODE_AGENT, isAcpHarness } from "./acp-agent.ts";
import { nodecodeBin, resolveAcpHost } from "./acp-host.ts";
import { isClaudeHarness, personaTranscriptRoots, personaValue, readAgentType, readClaudeArgs, readCwd, readKitArgs, readResumeId, readSandbox, readSeatRuntime, readShareTools, transcriptMtime, unlessRefused } from "./session.ts";
import { PERSONA_CWD_KEY, personaLockPath } from "./persona-cwd.ts";
import { assertNotHeld } from "./persona-cwd-gate.ts";
import { pawHome } from "./chat-lookup.ts";
import { assertSandboxable, assertSandboxHostReady } from "./sandbox.ts";
import { assertSandboxKitReady } from "./sandbox-kit.ts";
import { defaultTmuxEnv, managerLogPath, readRuntimeMarker } from "./lifecycle.ts";
import { logOffset, seatDiagnostic, seatExit, seatReaped, seatRetirement } from "./manager-log.ts";
import { pidAlive, seatPids } from "./seat-witness.ts";
import { assertManagerFeature, codeRootFeatures, describeCodeRoot, KIT_ARGS_FEATURE, KIT_DEFAULTS_FEATURE, runningManagerRoot, SANDBOX_KIT_FEATURE, SEAT_RUNTIME_FEATURE, SLEEP_YIELD_ACK_FEATURE } from "./manager-features.ts";
import { ensureBypassConsent, managedLaunchesBypass } from "./bypass-consent.ts";
import { readStartupPrompt, tmuxSplit, tmuxSplitAdvice, type StartupScreen } from "./native-attach.ts";
import { HOST_RE } from "./url.ts";
import { personalityFor, readPersonality } from "./personality.ts";
import { GRANT_KEY, readOptIn, shareSelection } from "./mcp-select.ts";
import type { ManagerControl, ManagerReply } from "./control.ts";
import { resolveSpace } from "./space.ts";
import { seatCapRefusal } from "./seat-cap.ts";
import { presenceIsLive } from "./ux.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** How an agent's folder was addressed — stored in persona frontmatter (absent ⇒ "folder"). Defined
 *  here (not in address.ts) so ensurePersonaFile can consume it without an import cycle; re-exported
 *  from address.ts as the public surface. */
export type Kind = "folder" | "worktree" | "repo" | "pr" | "web";

/** paw's per-space state dir under ~/.paw (mirrors lifecycle.ts so chat/open and the daemon
 *  lifecycle agree on where paw keeps its bookkeeping). PAW_HOME overrides the root. */
export function spaceDir(space: string): string {
  const root = process.env.PAW_HOME?.trim() || join(homedir(), ".paw");
  const dir = join(root, "spaces", space);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/** The per-(space,name) spawn lock path. Exported so `paw claude` (a foreground spawn) serializes on the
 *  SAME lock `ensureAgentSpawned` uses — a concurrent `paw dm <folder>` and `paw claude` for one folder
 *  can't both create an agent under the same mesh name. */
export function spawnLockPath(space: string, name: string): string {
  return join(spaceDir(space), `spawn.${name}.lock`);
}

/** Canonicalise a user-supplied target into an absolute, symlink-resolved directory path.
 *  Throws (fail loud) if it doesn't exist or isn't a directory — paw chat addresses folders. */
export function canonicalDir(target: string): string {
  // Reject a blank target up front: resolve("") returns the cwd, which would silently address the
  // current directory instead of failing loud on a missing/empty argument (e.g. `paw chat "$DIR"`
  // with $DIR unset). The no-arg default of "." is applied by the caller, not via an empty string.
  if (target.trim() === "") {
    throw new Error(`paw: empty target — pass a folder path or an agent name`);
  }
  const real = realpathSync(resolve(target)); // throws ENOENT for a missing path
  if (!statSync(real).isDirectory()) {
    throw new Error(`paw: "${target}" is not a directory — paw chat addresses a folder`);
  }
  return real;
}

/** A folder's basename reduced to the manager's safe name charset (`[A-Za-z0-9_-]`). Anything else
 *  collapses to a single dash; leading/trailing dashes are trimmed. Empty (e.g. filesystem root)
 *  falls back to "root" so the name is always a valid bare token. */
export function sanitizeAgentName(canonical: string): string {
  const cleaned = basename(canonical)
    .replace(/[^A-Za-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return cleaned.length > 0 ? cleaned : "root";
}

function shortHash(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 6);
}

/** A desired agent name reduced to the manager's safe charset (may be empty — callers fail loud). */
export function cleanAgentName(desired: string): string {
  return desired.replace(/[^A-Za-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "");
}

/** One registered agent: its name, the folder it runs in, and whether it is an EXTRA (a 2nd+ agent at
 *  that folder, minted via `--name`) rather than the folder's DEFAULT. */
export type AgentRecord = { name: string; folder: string; extra: boolean };

/**
 * THE REGISTRY IS THE PERSONA FILES. Every paw agent already has `personas/<name>.md` — the agent file
 * cotal's manager loads at spawn (`config`), carrying its name, `resume:` pin, `agent:` harness and
 * flags. It used to live beside two side-tables (folders.json: folder → default name, agents.json:
 * extra name → folder), and three stores for one fact is three places for it to disagree. The folder
 * now rides IN the persona as `pawCwd:` (cotal keeps unmodelled scalar keys in `AgentDef.meta`; it refuses `cwd:`), an extra
 * carries `paw-extra: true`, and the filename is the name — so global name-uniqueness is the
 * filesystem's, and forgetting an agent is deleting one file. A persona without `pawCwd:` is an ORPHAN
 * (`paw rm` can still remove it by name, nothing addresses it). The manager itself cannot be the store:
 * it comes up empty after a restart and never knew the session id.
 */
export function agentRecord(space: string, name: string): AgentRecord | undefined {
  migrateRegistry(space);
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return undefined; // a path-ish token is never a persona filename
  const file = personaFilePath(space, name);
  const folder = readCwd(file);
  return folder ? { name, folder, extra: personaValue(file, "paw-extra") === "true" } : undefined;
}

/** Read-only: every registered agent in the space. Backs `paw status`, `paw start`, completion. */
export function listAgents(space: string): AgentRecord[] {
  migrateRegistry(space);
  return readdirSync(dirname(personaFilePath(space, "_")))
    .filter((f) => f.endsWith(".md"))
    .flatMap((f) => unlessRefused(() => agentRecord(space, f.slice(0, -".md".length))) ?? []);
}

/** Does `name`'s persona carry the `teleported:` marker — this machine's FROZEN copy of an agent that
 *  runs elsewhere (src/namespace.ts)? */
export function isTeleportedHere(space: string, name: string): boolean {
  return readTeleported(personaFilePath(space, name)) !== undefined;
}

/** Read-only: the folder's DEFAULT agent name, or undefined if it has none (never registers). This
 *  machine's own default wins over a teleported frozen copy that still names the folder; beside a frozen
 *  default, this machine's ONE extra for the folder stands in for it (adopt registers a local agent as an
 *  extra there — the frozen copy keeps its default slot for `teleport --back`); the frozen copy is returned
 *  only when it is all there is (talk verbs message it over the mesh). */
export function lookupFolderName(space: string, canonical: string): string | undefined {
  const here = listAgents(space).filter((a) => a.folder === canonical);
  const defaults = here.filter((a) => !a.extra);
  const owned = defaults.find((a) => !isTeleportedHere(space, a.name));
  if (owned || !defaults.length) return owned?.name;
  const localExtras = here.filter((a) => a.extra && !isTeleportedHere(space, a.name));
  return (localExtras.length === 1 ? localExtras[0]! : defaults[0]!).name;
}

/** Read-only: the TELEPORTED default persona that still names `canonical`, or undefined. */
export function teleportedDefaultAt(space: string, canonical: string): string | undefined {
  return listAgents(space).find((a) => a.folder === canonical && !a.extra && isTeleportedHere(space, a.name))?.name;
}

/** Read-only: the folder's default agent ON THIS MACHINE — a teleported persona never owns a folder here
 *  (it runs elsewhere; adopting or registering "the folder's agent" must not touch it — 2026-11-11). */
export function lookupOwnedFolderName(space: string, canonical: string): string | undefined {
  return listAgents(space).find((a) => a.folder === canonical && !a.extra && !isTeleportedHere(space, a.name))?.name;
}

/** Reverse lookup: the folder of agent `name` (default or extra), or undefined if unregistered. */
export function folderForName(space: string, name: string): string | undefined {
  return agentRecord(space, name)?.folder;
}

/**
 * The registered agent a bare word NAMES, if any — checked BEFORE a dotted word is taken for a website.
 *
 * `paw chat @getslash.co` created a brand-new agent `getslash-co-a1d2ac` in a scratch folder
 * `~/.paw/web/getslash.co`, because any dotted word that isn't a local path routes to "website" —
 * while the operator's agent `getslash-co` sat at `~/Github/caffeinum/getslash.co`, a folder CALLED
 * exactly what was typed (2026-09-24). The registry is consulted first now, three ways, most specific
 * first: the name itself; the name it sanitizes to (`getslash.co` → `getslash-co`, since names can't
 * hold dots); an agent whose FOLDER has that basename. Several folders by that basename → fail loud
 * naming them, never a guess. Nothing matching → undefined, and the caller carries on as before.
 */
export function registeredAgentFor(space: string, token: string): { name: string; folder: string } | undefined {
  for (const candidate of [token, sanitizeAgentName(token)]) {
    const folder = folderForName(space, candidate);
    if (folder) return { name: candidate, folder };
  }
  const folders = [...new Set(listAgents(space).map((a) => a.folder).filter((f) => basename(f) === token))];
  if (folders.length > 1) {
    throw new Error(`paw: "${token}" is the folder name of ${folders.length} registered agents' folders — say which: ${folders.join(", ")}`);
  }
  if (!folders.length) return undefined;
  const name = lookupFolderName(space, folders[0]) ?? agentNamesForFolder(space, folders[0])[0];
  return name ? { name, folder: folders[0] } : undefined;
}

/** Every agent NAME at `canonical`: its default (if any) first, then its extras. Named
 *  `agentNamesForFolder` (NOT `namesForFolder`, which named.ts already uses for SESSIONS). */
export function agentNamesForFolder(space: string, canonical: string): string[] {
  // this machine's default, then its extras, then a teleported frozen copy (it runs elsewhere)
  const rank = (a: AgentRecord): number => (isTeleportedHere(space, a.name) ? 2 : Number(a.extra));
  return listAgents(space)
    .filter((a) => a.folder === canonical)
    .sort((a, b) => rank(a) - rank(b))
    .map((a) => a.name);
}

/** Write (or remove, with undefined) frontmatter keys in `name`'s persona, keeping the rest of the file.
 *  A missing persona is created with an EMPTY body — a registered-but-unborn agent; `ensurePersonaFile`
 *  gives it a pin and a body at its first spawn. */
export function setPersonaKeys(space: string, name: string, keys: Record<string, string | undefined>): void {
  if (keys[PERSONA_CWD_KEY] !== undefined) assertNotHeld(pawHome(), space);
  // Under the space's persona lock: the `cwd:` → `pawCwd:` pass (src/persona-cwd.ts) rewrites in place too.
  withFileLock(personaLockPath(spaceDir(space)), () => writePersonaKeys(space, name, keys));
}

function writePersonaKeys(space: string, name: string, keys: Record<string, string | undefined>): void {
  const file = personaFilePath(space, name);
  // Normalize CRLF so the LF-anchored frontmatter regex matches a Windows-authored persona — otherwise
  // it would fall through and silently discard the body.
  const existing = existsSync(file) ? readFileSync(file, "utf8").replace(/\r\n/g, "\n") : "---\n---\n";
  const fm = existing.match(/^---\n(?:([\s\S]*?)\n)?---\n?([\s\S]*)$/);
  // Existing content with no parseable frontmatter is never clobbered: it becomes the body.
  const [head, body] = fm ? [fm[1] ?? "", fm[2]] : ["", `${existing.trim()}\n`];
  const lines = head.split("\n").filter((l) => l && !Object.keys(keys).some((k) => l.trimStart().startsWith(`${k}:`)));
  if (!lines.some((l) => l.trimStart().startsWith("name:"))) lines.unshift(`name: ${name}`);
  for (const [k, v] of Object.entries(keys)) if (v !== undefined) lines.push(`${k}: ${v}`);
  writeFileSync(file, `---\n${lines.join("\n")}\n---\n${body}`);
}

/** The `shareTools` list a claude-harness agent spawns with, resolved against the SAME merged cotal
 *  config the manager reads at this spawn (operator file + the space root's), so an opt-in server is
 *  left out of an absent selection and added for an agent its `mcpOptIn:` names. */
function claudeShareSelection(space: string, name: string, config: string): string[] | undefined {
  const root = pawCotalRoot(space);
  const connector = loadCotalConfig(root, isTrustedProject).connectors?.claude;
  return shareSelection({
    declared: Object.keys(connector?.mcpServers ?? {}),
    optIn: readOptIn(connector, `cotal config (${spaceConfigPath(root)} over the operator file) connectors.claude.`),
    share: readShareTools(config),
    grants: personaValue(config, GRANT_KEY)?.replace(/^["']|["']$/g, "") || undefined,
    agent: name,
  });
}
/** Is `name` free to give to (folder, extra)? Free = no persona, an orphan persona (no folder), or
 *  already exactly this registration. */
function nameFree(space: string, name: string, folder: string, extra: boolean): boolean {
  if (isTeleportedHere(space, name)) return false; // a frozen copy of an agent running elsewhere is never reused
  const rec = agentRecord(space, name);
  return !rec || (rec.folder === folder && rec.extra === extra);
}

/** Serialize a registry read-modify-write across paw processes (two claims of one name must not both win). */
export function withRegistryLock<T>(space: string, fn: () => T): T {
  return withFileLock(join(spaceDir(space), "registry.lock"), fn);
}

/**
 * Resolve a canonical folder to its stable DEFAULT agent name, registering it if new. The common case
 * is the folder's basename ("web"); if another agent already holds that name, it's qualified with a
 * short path hash ("web-1a2b3c") so two folders never silently share one agent. Idempotent. Locked so
 * two concurrent paw processes can't both pick the same name for different folders.
 */
export function folderToName(space: string, canonical: string): string {
  return withRegistryLock(space, () => {
    const owned = lookupOwnedFolderName(space, canonical);
    if (owned) return owned;
    // A teleported frozen copy keeps the folder's default slot (`teleport --back` restores it): this
    // machine's agent for the folder is an EXTRA beside it, named after this machine (src/namespace.ts).
    const away = teleportedDefaultAt(space, canonical);
    if (!away) return claimName(space, canonical, sanitizeAgentName(canonical), false);
    const stand = lookupFolderName(space, canonical);
    if (stand && stand !== away) return stand;
    return claimLocalTwin(space, canonical, away);
  });
}

/** Register `<away>-<machine>` as an EXTRA for `canonical` beside the teleported default `away`. Taken by
 *  anything else → fail loud naming --name (never a hash suffix nobody asked for). Caller holds the lock. */
function claimLocalTwin(space: string, canonical: string, away: string): string {
  const twin = localNameFor(space, away);
  if (!nameFree(space, twin, canonical, true)) {
    throw new Error(`paw: "${away}" in space ${space} is a frozen copy and "${twin}" (this machine's name for the folder's agent) is already taken — pick a name with --name`);
  }
  setPersonaKeys(space, twin, { [PERSONA_CWD_KEY]: canonical, "paw-extra": "true" });
  return twin;
}

/** Register `base` (or its hash-qualified form) for (folder, extra). Caller holds the registry lock. */
function claimName(space: string, canonical: string, base: string, extra: boolean): string {
  // A name held by a TELEPORTED persona of THIS folder is that agent's, running elsewhere: never
  // hash-suffix around it silently — fail loud, naming it. Another folder's frozen copy is just a taken
  // name: hash-suffixed like any other (tracepaper-e2c5a7), as before.
  if (isTeleportedHere(space, base) && agentRecord(space, base)?.folder === canonical) {
    const id = resolveNamespace({ name: base }, spaceChoice(space)).inChosen[0];
    throw new Error(`paw: the name "${base}" in space ${space} belongs to an agent that ${id ? stateWords(id) : "was teleported"} — pick another name with --name`);
  }
  const name = nameFree(space, base, canonical, extra) ? base : `${base}-${shortHash(canonical)}`;
  if (!nameFree(space, name, canonical, extra)) {
    throw new Error(`paw: could not derive a unique agent name for ${canonical} ("${name}" already in use)`);
  }
  setPersonaKeys(space, name, { [PERSONA_CWD_KEY]: canonical, "paw-extra": extra ? "true" : undefined });
  return name;
}

/** Force this folder's DEFAULT agent name to `desired` (cleaned to the safe charset), creating it or
 *  replacing the previous default (whose persona is left as an orphan, as before); hash-qualified if
 *  another agent holds the name. Returns `{ name, previous }` so the caller can retire the old name. */
export function setFolderName(space: string, canonical: string, desired: string): { name: string; previous?: string } {
  return withRegistryLock(space, () => {
    const previous = lookupOwnedFolderName(space, canonical);
    const cleaned = cleanAgentName(desired) || sanitizeAgentName(canonical);
    if (previous === cleaned) return { name: cleaned, previous };
    // Beside a teleported default the new agent is an EXTRA: two non-extra defaults would be left once
    // `teleport --back` clears the marker, and lookups would pick between them alphabetically.
    const extra = previous === undefined && teleportedDefaultAt(space, canonical) !== undefined;
    const name = claimName(space, canonical, cleaned, extra);
    if (previous && previous !== name) setPersonaKeys(space, previous, { [PERSONA_CWD_KEY]: undefined });
    return { name, previous };
  });
}

/**
 * Register an EXTRA agent instance `name` at `canonical` (opt-in via `--name`); the folder's default is
 * untouched. Idempotent for the same (name, folder). Fails loud if the cleaned name is empty or held by
 * any other agent — naming the holder — and never fabricates a fallback name.
 */
export function registerInstance(space: string, canonical: string, name: string): string {
  const cleaned = cleanAgentName(name);
  if (!cleaned) {
    throw new Error(`paw: --name "${name}" is empty after cleaning to the safe charset; pick a name with letters/digits`);
  }
  return withRegistryLock(space, () => {
    const holder = agentRecord(space, cleaned);
    if (holder && !(holder.folder === canonical && holder.extra)) {
      const what = holder.extra ? "an extra agent" : "the default agent";
      const self = holder.folder === canonical ? " (this folder's own default agent)" : "";
      throw new Error(`paw: agent name "${cleaned}" is already ${what} for ${holder.folder}${self}; pick a different --name`);
    }
    setPersonaKeys(space, cleaned, { [PERSONA_CWD_KEY]: canonical, "paw-extra": "true" });
    return cleaned;
  });
}

/**
 * Bind an EXPLICIT name (`paw claude --name <n>`) to the folder it is launched from, before the spawn:
 * `pawCwd:` in its persona, plus `paw-extra: true` unless the name is the one the folder's default would
 * get. Without it the agent ran in the folder but chat/log/status said "no registered folder" (eas-relay,
 * 2026-10-27). Idempotent for the same folder; a name already bound to ANOTHER folder fails loud — never
 * a silent rebind. An orphan persona (no `pawCwd:`) is simply given this one.
 */
export function bindNameToFolder(space: string, canonical: string, name: string): void {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error(`paw: --name "${name}" is not an agent name (allowed: letters, digits, _ and -)`);
  withRegistryLock(space, () => {
    const rec = agentRecord(space, name);
    if (rec) {
      if (rec.folder !== canonical)
        throw new Error(`paw: agent name "${name}" is already bound to ${rec.folder}, not ${canonical} — run it from there, or pick a different --name`);
      return;
    }
    const extra = name !== (lookupOwnedFolderName(space, canonical) ?? sanitizeAgentName(canonical));
    setPersonaKeys(space, name, { [PERSONA_CWD_KEY]: canonical, "paw-extra": extra ? "true" : undefined });
  });
}

/** The OTHER local spaces holding a persona for `name` (`$PAW_HOME/spaces/<s>/personas/<name>.md`). */
export function spacesHoldingAgent(name: string, except: string): string[] {
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return [];
  const spaces = join(process.env.PAW_HOME?.trim() || join(homedir(), ".paw"), "spaces");
  if (!existsSync(spaces)) return [];
  return readdirSync(spaces, { withFileTypes: true })
    .filter((d) => d.isDirectory() && d.name !== except && existsSync(join(spaces, d.name, "personas", `${name}.md`)))
    .map((d) => d.name)
    .sort();
}

/**
 * The space a name-taking verb acts on. A space the operator CHOSE (`#space`, `--space`, PAW_SPACE) is kept
 * as is. A DEFAULTED one that doesn't hold `name` gives way to the one local space that does (with a note);
 * several → fail loud with each exact command (`retry(space)`) to copy. Nowhere → the default stays and the
 * verb says "no agent named …" itself.
 */
export function defaultedSpace(name: string, space: string, chosen: boolean, retry: (space: string) => string): { space: string; note?: string } {
  if (existsSync(personaFilePath(space, name))) return { space };
  const others = spacesHoldingAgent(name, space);
  if (!others.length) return { space };
  if (others.length === 1 && !chosen) return { space: others[0], note: `paw: no "${name}" in space "${space}" — using ${name}#${others[0]}, the only space that has it` };
  throw new Error(`paw: no agent named "${name}" in space "${space}" — it's in ${others.map((o) => `"${o}"`).join(", ")}; run one of:\n` + others.map((o) => `  ${retry(o)}`).join("\n"));
}

/** ` — it's in "team2027": add --space team2027` when `name` is registered in another local space, else "".
 *  When that record is NOT this machine's to act on (teleported away, another machine's on a shared mesh)
 *  the hint says so instead — "add --space" would have led `paw rename` into splitting a teleported
 *  identity (2026-11-11). Every state wording comes from src/namespace.ts. */
export function elsewhereHint(space: string, name: string): string {
  const others = spacesHoldingAgent(name, space);
  if (!others.length) return "";
  const res = resolveNamespace({ name }, spaceChoice(space));
  const away = res.elsewhere.filter((id) => others.includes(id.space) && !ownedHere(id));
  const local = others.filter((s) => !away.some((id) => id.space === s));
  if (!local.length) return elsewhereClause(name, res.chosen, away, "act on");
  // A local record is the actionable one: lead with it, mention a frozen copy second.
  const env = res.chosen.how === "env" ? ` (${space} is from PAW_SPACE)` : "";
  const frozen = away.length ? `; ${away.map((id) => `"${id.space}" holds a copy that ${stateWords(id)}`).join("; ")}` : "";
  return `${env} — it's in ${local.map((s) => `"${s}"`).join(", ")}: add --space ${local[0]}${frozen}`;
}

/**
 * The agent `paw chat .` / `paw attach .` / `paw dm .` talks to when `--name` is absent: the folder's
 * default; with no default, its sole extra (`cd ~/paw-opencode && paw chat .` reaches `opencode1`
 * rather than minting a sibling claude); several extras and no default → fail loud; nothing
 * registered → mint the default via {@link folderToName}.
 */
export function resolveFolderAgent(space: string, canonical: string): string {
  const known = lookupFolderName(space, canonical);
  if (known) return known;
  const [first, ...rest] = agentNamesForFolder(space, canonical);
  if (first !== undefined && (!agentRecord(space, first)?.extra || rest.length === 0)) return first;
  if (first !== undefined) {
    const extras = [first, ...rest];
    throw new Error(
      `paw: ${canonical} has extra agents ${extras.map((n) => `"${n}"`).join(", ")} and no default — ` +
        `pick one with --name (e.g. \`paw chat . --name ${extras[0]}\`)`,
    );
  }
  return folderToName(space, canonical);
}

/**
 * Register a LIVE agent paw never spawned — a `cotal_spawn`/`paw cotal spawn` peer — from what the
 * manager's ps row carries (cwd, harness, model) plus the one thing it doesn't: the claude session the
 * live process holds (via claude's session index). After this it is an ordinary paw agent: `paw
 * restart` revives it on the same session, `paw start`/`log`/`rm` address it. Returns its folder, or
 * undefined when the row has no cwd (nothing honest to register).
 */
export function registerLivePeer(space: string, row: PsRow): string | undefined {
  if (agentRecord(space, row.name)) return agentRecord(space, row.name)!.folder;
  if (!row.cwd || !/^[A-Za-z0-9_-]+$/.test(row.name)) return undefined;
  const claude = isClaudeHarness(row.agent);
  const session = claude ? meshAgentSession(space, row.name) : undefined;
  const persona = personaFilePath(space, row.name);
  // Keep the peer's own prompt: cotal launched it from COTAL_AGENT_FILE, and without its body the
  // registered agent would come back from its next restart as paw's generic folder agent.
  const own = session?.agentFile && existsSync(session.agentFile) ? readFileSync(session.agentFile, "utf8").replace(/\r\n/g, "\n").match(/^---\n[\s\S]*?\n---\n?([\s\S]*)$/)?.[1] : undefined;
  if (own?.trim() && !existsSync(persona)) writeFileSync(persona, `---\n---\n${own}`);
  if (existsSync(persona) && readResumeId(persona)) {
    setPersonaKeys(space, row.name, { [PERSONA_CWD_KEY]: row.cwd }); // an orphaned paw persona: keep its own pin
  } else {
    setPersonaKeys(space, row.name, { [PERSONA_CWD_KEY]: row.cwd, resume: session?.sessionId, agent: claude ? undefined : row.agent, model: row.model });
  }
  return row.cwd;
}

/** The folder of agent `name`: its registration, else — for a live peer the manager lists but paw never
 *  spawned — registered on the spot from its ps row ({@link registerLivePeer}). Undefined = unknown. */
export async function resolveAgentFolder(ctl: ManagerControl, space: string, name: string): Promise<string | undefined> {
  const known = folderForName(space, name);
  if (known) return known;
  const ps = await ctl.ps();
  const row = ps.ok ? ((ps.data as PsRow[]) ?? []).find((r) => r.name === name) : undefined;
  return row ? registerLivePeer(space, row) : undefined;
}

/**
 * One-time migration from the pre-persona registry: fold every folders.json / agents.json entry into its
 * persona as `pawCwd:` (+ `paw-extra`), creating an unborn persona where none existed, then drop a
 * `registry.v2` marker so the side-tables are never read again. The legacy files are LEFT in place on
 * purpose: daemons run from an immutable release (`paw web`) that still reads them until the next
 * `paw release`, and deleting them under it would empty its roster. Idempotent — only fills a persona
 * that has no folder — so two processes migrating at once converge on the same result.
 */
function migrateRegistry(space: string): void {
  const dir = spaceDir(space);
  if (existsSync(join(dir, "registry.v2"))) return;
  for (const [file, extra] of [["folders.json", false], ["agents.json", true]] as const) {
    const path = join(dir, file);
    if (!existsSync(path)) continue;
    let map: unknown;
    try {
      map = JSON.parse(readFileSync(path, "utf8"));
    } catch (e) {
      throw new Error(`paw: legacy registry ${path} is corrupt (${(e as Error).message}); fix or delete it`);
    }
    if (typeof map !== "object" || map === null || Array.isArray(map)) {
      throw new Error(`paw: legacy registry ${path} is not a JSON object; fix or delete it`);
    }
    for (const [key, value] of Object.entries(map as Record<string, string>)) {
      const [folder, name] = extra ? [value, key] : [key, value];
      if (!readCwd(personaFilePath(space, name))) setPersonaKeys(space, name, { [PERSONA_CWD_KEY]: folder, "paw-extra": extra ? "true" : undefined });
    }
  }
  writeFileSync(join(dir, "registry.v2"), `personas are the registry (migrated ${new Date().toISOString()})\n`);
}


/**
 * Fail loud when a BARE positional is genuinely ambiguous: it's BOTH a registered agent NAME and the
 * basename of a DIFFERENT existing folder in the cwd. Without this, the folder-then-name (or
 * name-then-folder) resolution in chat/dm/open/log/rm/rename/adopt/sessions silently picks one — the
 * `paw log .`/`paw log <name>` wrong-session class of bug. Targets that already carry an effective sigil
 * are unambiguous and exempt: an explicit path (`.`, `./x`, `/x`, `~…`), a `github:` handle, or a
 * `<repo>@<branch>` worktree. No-op when only one interpretation is valid (the common case).
 */
export function assertUnambiguousTarget(space: string, target: string | undefined): void {
  if (target === undefined || target === ".") return;
  if (
    target.startsWith("./") ||
    target.startsWith("/") ||
    target.startsWith("~") ||
    target.startsWith("github:") ||
    target.startsWith("gh:") ||
    target.startsWith("web:") ||
    /^https?:\/\//.test(target) ||
    target.includes("@")
  ) {
    return; // an explicit path / URL / scheme handle is never ambiguous
  }
  // A bare HOST (has a dot: react.dev) is website-shaped. It's ambiguous only if it's ALSO a local
  // folder here or a registered agent name — then fail loud toward the explicit forms; otherwise it's a
  // clean website route. (This catches a local ./react.dev folder that the name clause below wouldn't,
  // since that clause only fires for a REGISTERED name.)
  if (HOST_RE.test(target)) {
    const asFolder = resolve(process.cwd(), target);
    let isFolder = false;
    try {
      isFolder = statSync(asFolder).isDirectory();
    } catch {
      /* not a path */
    }
    if (isFolder || folderForName(space, target)) {
      throw new Error(
        `paw: "${target}" is ambiguous — it looks like a website host, but is also a local folder / ` +
          `registered agent here. Use \`web:${target}\` for the website, or \`./${target}\` for the folder.`,
      );
    }
    return; // host-shaped, neither a folder nor a known name → clean website route
  }
  const namedFolder = folderForName(space, target); // a registered agent NAME → its folder
  if (!namedFolder) return; // not a known name → only one interpretation
  const asFolder = resolve(process.cwd(), target);
  if (asFolder === namedFolder) return; // the folder here IS that agent's folder — same thing, no clash
  let asFolderStat;
  try {
    asFolderStat = statSync(asFolder);
  } catch {
    return; // doesn't exist → not also a folder → unambiguous
  }
  if (!asFolderStat.isDirectory()) return; // exists but not a dir → unambiguous
  throw new Error(
    `paw: "${target}" is ambiguous — it's both a registered agent (its folder is ${namedFolder}) and a ` +
      `folder here (${asFolder}). Use \`./${target}\` to mean the folder; the agent "${target}" is ` +
      `addressable by name from any other directory.`,
  );
}

/**
 * Ensure an ephemeral persona file exists for `name` and return its absolute path. cotal's manager
 * now REQUIRES a persona file to spawn (a bare name → `.cotal/agents/<name>.md` that must exist —
 * "no silent default-ACL fallback"), so paw, which addresses by folder, auto-generates a minimal one
 * under ~/.paw and spawns via `--config <abs>`. The persona's `name:` IS the agent's mesh identity,
 * so it's set to paw's folder-derived name (keeping reuse-by-name + folder addressing intact).
 * Write-if-absent so a hand-customized persona is never clobbered.
 */
export function personaFilePath(space: string, name: string): string {
  const dir = join(spaceDir(space), "personas");
  mkdirSync(dir, { recursive: true });
  return join(dir, `${name}.md`);
}

/**
 * The channel grants every paw agent is minted with.
 *
 * cotal's defaults are deliberately tight: an omitted `allowSubscribe` means "read exactly what you
 * subscribe to" (which itself defaults to `[general]`), and an omitted `allowPublish` is a hard DENY
 * — publishing is the dangerous capability, so it must be declared. paw never declared either, so
 * EVERY paw agent was locked to reading #general and could post to no channel at all: a `cotal_join`
 * of any other channel failed with "not within this agent's read ACL", which is exactly what an agent
 * reported when asked to join #team2027 (2026-08-06).
 *
 * `>` (one-or-more trailing tokens — a bare `>` matches every channel) is the honest grant for paw
 * specifically, because a channel ACL is not a boundary here: paw agents already run with
 * `bypassPermissions` and full machine access, and can read any channel's history through the `paw`
 * CLI regardless of what their mesh cred allows. A narrower list is also not knowable — channels are
 * created at runtime, so paw would have to predict names that don't exist yet.
 *
 * Quoting is load-bearing: the frontmatter is parsed as real YAML, where a bare `>` opens a folded
 * block scalar. `[">"]` is a flow sequence of one string; `[>]` is a parse error.
 *
 * `subscribe: [general]` is the ACTIVE read set, stated explicitly since cotal 0.33: an omitted
 * `subscribe` used to mean `[general]` and now means NO channel (and `saveAgentFile` refuses a
 * persona without one). #general is where `paw chat`'s plain lines and the fleet's broadcasts land,
 * so an agent on no channel would silently stop hearing the operator. Still ONLY general — the ACL
 * says what an agent MAY read; joining another channel stays its own runtime act (`cotal_join`).
 * That split is what makes an invite meaningful rather than automatic.
 */
const GRANT_LINES = ['subscribe: [general]', 'allowSubscribe: [">"]', 'allowPublish: [">"]'] as const;

/**
 * Add paw's channel grants to an existing persona's frontmatter, or undefined when there is nothing
 * to do. Write-if-absent per key: a persona that already declares a scope keeps it verbatim, so an
 * operator who deliberately narrowed one agent is never widened by a later spawn.
 *
 * Returns undefined (rather than throwing) for a file with no frontmatter block: that persona is
 * already unloadable by cotal, and failing here would turn a missing-grant upgrade into a spawn
 * failure with an unrelated error.
 */
export function withChannelGrants(raw: string): string | undefined {
  const m = /^---\r?\n([\s\S]*?)\r?\n---/.exec(raw);
  if (!m) return undefined;
  const frontmatter = m[1];
  const missing = GRANT_LINES.filter((line) => {
    const key = line.slice(0, line.indexOf(":"));
    return !new RegExp(`^\\s*${key}\\s*:`, "m").test(frontmatter);
  });
  if (missing.length === 0) return undefined;
  const eol = raw.includes("\r\n") ? "\r\n" : "\n";
  return raw.replace(
    /^(---\r?\n[\s\S]*?\r?\n)(---)/,
    (_all, head: string, close: string) => `${head}${missing.join(eol)}${eol}${close}`,
  );
}

export function ensurePersonaFile(space: string, name: string, opts?: { brief?: string; kind?: Kind }): string {
  const file = personaFilePath(space, name);
  // BIRTH: a persona that doesn't exist, or one registration created with an empty body (an unborn
  // agent — see setPersonaKeys). Mint a stable `resume:` id so the agent is DURABLE from its first boot:
  // the connector creates the session at this id (--session-id), then resumes it (--resume) on every
  // restart. A pinless persona makes claude cold-start a fresh, amnesiac session each launch — the agent
  // silently loses all history on any mesh bounce / reboot (the paw-reset bug of 2026-06-26). An adopted
  // pin already written is kept; a born persona is never rewritten (a hand-customized body survives).
  // A URL-sourced agent (web/pr/…) carries a `paw-kind:` marker (absent ⇒ folder) and a per-kind
  // brief. NOT `kind:` — cotal's own AgentDef reserves that key and hard-validates it to
  // "agent"/"endpoint" (agent-file.js), so paw's unrelated folder/worktree/repo/pr/web marker needs
  // its own namespaced key or a URL-sourced spawn fails loud on load ("kind" must be "agent" or
  // "endpoint" — the eve.md incident, 2026-07-22). An unmodelled key is kept verbatim in AgentDef.meta.
  const existing = existsSync(file) ? readFileSync(file, "utf8").match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/) : null;
  if (!existsSync(file) || (existing && !existing[1].trim())) {
    const kind = opts?.kind && opts.kind !== "folder" ? opts.kind : undefined;
    setPersonaKeys(space, name, { resume: (existing && readResumeId(file)) || randomUUID(), "paw-kind": kind });
    // A personality is drawn at BIRTH only (docs/notes/personalities.md) — seeded by the name, tilted by
    // the repo. One set beforehand (`paw chat --fresh --personality …`, or `personality: none`) is kept;
    // an operator's own emoji/hue survive the draw. A born persona is never re-drawn here (backfill is
    // `paw persona --backfill`, explicit).
    const before = readPersonality(file);
    if (before.kind === "unset") {
      const keys = personalityFor(undefined, name, readCwd(file));
      setPersonaKeys(space, name, { ...keys, emoji: before.emoji ?? keys.emoji, hue: before.hue !== undefined ? String(before.hue) : keys.hue });
    }
    const body = opts?.brief ?? `You are the paw agent for the "${name}" folder — a peer on the cotal mesh, acting unattended on this repository.`;
    writeFileSync(file, `${readFileSync(file, "utf8")}${body}\n`);
  } else if (isClaudeHarness(readAgentType(file)) && !readResumeId(file)) {
    // A hand-written claude persona (a body, no pin) skipped the birth mint above, so EVERY boot was a
    // fresh, amnesiac session — team2027 evals and kamilla-bd lost their conversations on the 2026-10-30
    // reboot. Pin it now: this launch still starts fresh, every later one resumes it.
    const resume = randomUUID();
    setPersonaKeys(space, name, { resume });
    console.error(`paw: ${name} had no resume: pin (each restart was a fresh session) — pinned ${resume}; later restarts resume it`);
  }
  // Self-heal a persona minted before paw granted channel scope (see GRANT_LINES). Every spawn passes
  // through here, so the fleet upgrades as its agents restart rather than needing a migration pass —
  // and a persona that already declares its scope is left untouched.
  const upgraded = withChannelGrants(readFileSync(file, "utf8"));
  if (upgraded !== undefined) writeFileSync(file, upgraded);
  return file;
}

/** The harnesses `--agent` can name: paw's claude, cotal's codex/opencode connectors, kit, hermes and the ACP seats. */
export const AGENT_TYPES = ["claude", "codex", "opencode", KIT_AGENT, HERMES_AGENT, ACP_AGENT, NODECODE_AGENT] as const;

/** The harnesses paw spawns with `events: false` — no AG-UI event plane. kit and acp publish none (a spawn that armed
 *  one was refused before cotal 0.192 made an absent choice mean "only where supported"). hermes is paw's CHOICE:
 *  cotal's connector-hermes gained an event plane by 0.192 (`eventChannel`), which the manager arms by default, but paw
 *  reads a hermes agent by its presence alone, and the hermes harness was proven (e2e-hermes) with the plane off — arming
 *  it is a change of its own, with a live run. */
export function spawnsWithoutEvents(agentType: string | undefined): boolean {
  return agentType === KIT_AGENT || agentType === HERMES_AGENT || isAcpHarness(agentType);
}
export type AgentTypeSpec = { agent: string; provider?: string; model?: string };

/** Validate an `--agent`/`--provider` pair before anything is registered; returns the harness and the
 *  provider it implies — kit's (codex unless given) or hermes' (required: Hermes' provider id, e.g.
 *  xai-oauth). Unknown harness, or a provider on a harness without one, throws. */
export function checkAgentSpec(spec: AgentTypeSpec): { agent: string; provider?: string } {
  const agent = spec.agent.trim();
  if (!(AGENT_TYPES as readonly string[]).includes(agent)) {
    throw new Error(`paw: --agent "${spec.agent}" — unknown harness; pick one of ${AGENT_TYPES.join(", ")}`);
  }
  const kit = agent === KIT_AGENT;
  if (agent === HERMES_AGENT) {
    const provider = spec.provider?.trim();
    if (!provider) throw new Error("paw: --agent hermes needs --provider <Hermes provider id> (e.g. xai-oauth) and --model");
    return { agent, provider };
  }
  if (agent === NODECODE_AGENT && spec.model !== undefined)
    throw new Error("paw: --agent nodecode takes no --model — configure the model in nodecode");
  if (agent === ACP_AGENT && spec.model !== undefined)
    throw new Error(`paw: --agent acp takes no --model — put the model in the persona's acpCommand (e.g. '["fx","acp","--model","grok-4.7"]')`);
  if (spec.provider !== undefined && !kit) throw new Error(`paw: --provider is kit's (codex|grok) or hermes' — it can't apply to --agent ${agent}`);
  const provider = kit ? spec.provider?.trim() || "codex" : undefined;
  if (provider !== undefined && !isKitProvider(provider)) throw new Error(`paw: --provider "${provider}" — kit drives codex or grok`);
  return { agent, provider };
}

/** Check the selected manager and local prerequisites before reserving a name. */
export function preflightAgentType(space: string, spec: AgentTypeSpec): void {
  const { agent } = checkAgentSpec(spec);
  if (agent === NODECODE_AGENT) {
    assertManagerFeature(space, agent, "--agent nodecode");
    nodecodeBin();
  }
}

/** A born persona: it exists with a body (registration alone writes only frontmatter). */
function personaBorn(file: string): boolean {
  if (!existsSync(file)) return false;
  const m = readFileSync(file, "utf8").match(/^---\r?\n[\s\S]*?\r?\n---\r?\n?([\s\S]*)$/);
  return !m || m[1].trim().length > 0;
}

/**
 * `--agent <type>` (paw chat): give the registered-but-unborn agent `name` its harness and birth it —
 * `agent:` (absent for claude, paw's default), `provider:` (kit only, default codex), `model:` (non-claude
 * harnesses; a claude `--model` stays a per-spawn flag as it always was), `shareTools: none` for kit (it
 * has no MCP client), and a fresh `resume:` uuid + body via {@link ensurePersonaFile}. An agent that
 * already exists is only TARGETED: asking for a different harness than its persona's `agent:` (or a
 * different kit provider) fails loud — switching an agent's harness is a persona edit, never a side
 * effect of how it was addressed.
 */
export function applyAgentType(space: string, name: string, spec: AgentTypeSpec, persona?: { brief?: string; kind?: Kind }): string {
  const { agent, provider } = checkAgentSpec(spec);
  const kit = agent === KIT_AGENT;
  const file = personaFilePath(space, name);
  if (personaBorn(file)) {
    const current = readAgentType(file);
    const currentNorm = isClaudeHarness(current) ? "claude" : current!;
    if (currentNorm !== agent) {
      throw new Error(
        `paw: "${name}" already exists and runs on ${currentNorm}, not ${agent} — \`paw chat ${name}\` talks to it as it is; ` +
          `for a ${agent} agent beside it use \`--name <new-name>\`, or \`paw rm ${name}\` first to replace it.`,
      );
    }
    const hasProvider = kit || agent === HERMES_AGENT;
    const currentProvider = hasProvider ? personaValue(file, "provider") : undefined;
    if (hasProvider && spec.provider !== undefined && currentProvider !== provider) {
      throw new Error(`paw: "${name}" is a ${agent} agent on provider ${currentProvider ?? "(none)"}, not ${provider} — edit its persona (${file}) to switch`);
    }
    return file;
  }
  // An acp agent is nothing without its command, and a born persona missing it fails on every spawn.
  if (agent === ACP_AGENT && (!existsSync(file) || personaValue(file, "acpCommand") === undefined))
    throw new Error(
      `paw: an acp agent needs its command first — write ${file} with \`agent: acp\` and ` +
        `\`acpCommand: '["/abs/path/fx","acp"]'\` (quoted JSON), then \`paw dm ${name} …\``,
    );
  const model = agent === "claude" || isAcpHarness(agent) ? undefined : spec.model?.trim() || undefined;
  // kit has no MCP client; Hermes' tools come from its own cotal plugin, not shared MCP servers.
  // acp: the plugin serves the cotal tools itself and refuses shared servers (v1).
  const noMcp = kit || agent === HERMES_AGENT || isAcpHarness(agent);
  setPersonaKeys(space, name, { agent: agent === "claude" ? undefined : agent, provider, model, shareTools: noMcp ? "none" : undefined });
  return ensurePersonaFile(space, name, persona);
}

/**
 * Resolve the model override for a spawn: an explicit `--model` wins, else the PAW_MODEL env default,
 * else undefined (the agent file's `model:` / the harness default). A set-but-blank value counts as
 * unset (not a fabricated default) — mirrors resolveSpace's empty-handling.
 */
export function resolveModel(explicit?: string): string | undefined {
  return explicit?.trim() || process.env.PAW_MODEL?.trim() || undefined;
}

/** A one-shot "control-caller-privileged" cred from the space's trust material, or undefined on an
 *  open mesh (which connects bare). `space` is required as of cotal 0.14 — auth material is scoped
 *  per-space (`loadSpaceAuth(dir, space)`), not just per-dir.
 *
 *  This is NO LONGER the control rail's credential: manager control moved to the v0.4 service
 *  endpoint and mints its own per-TIER instrument in `src/control.ts` (which is what finally retired
 *  the under-privileged-stop caveat this comment used to carry — a cross-agent stop now mints the
 *  admin tier because the command says so). What is left here is `paw status`'s own short-lived
 *  JetStream connection for the per-agent inbox-lag read, which needs a cred and no ep rows. */
export async function controlCreds(space: string): Promise<string | undefined> {
  const auth = loadSpaceAuth(authDir(pawCotalRoot(space)), space);
  // Lifecycle-keyed since 0.25 — see the note in lifecycle.ts's probeCreds. Minting without it throws.
  return auth ? await mintCreds(auth, newIdentity(), "control-caller-privileged", { lifecycleUid: mintLifecycleUid() }) : undefined;
}

/** A one-shot "channel-writer" cred (cotal's own profile for a channel-registry write, as `cotal channel` and
 *  `cotal team` mint it), or undefined on an open mesh. A control instrument holds no `$JS.API` row, so a registry
 *  seed riding one is refused on every authed space ("Permissions Violation for Publish to $JS.API.INFO"). */
export async function channelWriterCreds(space: string): Promise<string | undefined> {
  const auth = loadSpaceAuth(authDir(pawCotalRoot(space)), space);
  return auth ? await mintCreds(auth, newIdentity(), "channel-writer") : undefined;
}

/** A persona's pin OWNS its session on this machine — unless the persona is a teleported frozen copy:
 *  that agent's live session runs on the other machine (teleport moved it there), every wake path here
 *  refuses the copy, so the session file left on THIS machine is nobody's. Its stale `resume:` must not
 *  block adopting that local session (2026-11-11: team2027's frozen tracepaper pinned the mac's own
 *  2ac38184 — the incident's damage — and every adopt of it was refused). `teleport --back` brings back
 *  the OTHER side's persona, pin and session chain, not this stale pin. */
export function pinOwnsSession(personaFile: string, sessionId: string): boolean {
  return readResumeId(personaFile) === sessionId && readTeleported(personaFile) === undefined;
}

/** Agents in OTHER spaces (under this PAW_HOME) whose persona pins `sessionId` (frozen copies excluded). */
export function sessionPinnedInOtherSpaces(space: string, sessionId: string): Array<{ space: string; name: string }> {
  const spaces = dirname(spaceDir(space));
  const out: Array<{ space: string; name: string }> = [];
  for (const other of readdirSync(spaces)) {
    if (other === space) continue;
    const dir = join(spaces, other, "personas");
    if (!existsSync(dir)) continue;
    for (const f of readdirSync(dir)) {
      if (f.endsWith(".md") && pinOwnsSession(join(dir, f), sessionId)) out.push({ space: other, name: f.slice(0, -".md".length) });
    }
  }
  return out;
}

/**
 * An agent belongs to ONE space. A claude session pinned by agents in two spaces would get two
 * managers — on two brokers, when one is remote — each resuming it: two writers on one transcript.
 * Checked only when either side is a REMOTE space, so local-only installs behave as before.
 */
export function assertOneSpace(space: string, sessionId: string | undefined): void {
  if (!sessionId) return;
  const clash = sessionPinnedInOtherSpaces(space, sessionId).filter((o) => readRemoteMesh(space) || readRemoteMesh(o.space));
  if (!clash.length) return;
  const { space: s, name: n } = clash[0]!;
  throw new Error(
    `paw: session ${sessionId} already belongs to "${n}" in space "${s}" — an agent lives in one space (two would resume one transcript from two managers).\n` +
      `  use it there:  paw chat ${n} --space ${s}\n` +
      `  or forget it:  paw rm ${n} --space ${s}`,
  );
}

/** Which broker rows a "you" endpoint on a REMOTE (authed) space is minted with — cotal's own split:
 *  `operator` sends and watches presence (what `cotal send` mints), `admin` reads every DM/channel
 *  stream (what `cotal console` mints), `agent` holds a presence ("you" reachable for replies). */
export type HumanRole = "agent" | "operator" | "admin";

/** The persisted nkey "you" is on a remote space, 0600 under the space's paw state. Under auth an
 *  endpoint's id IS its cred's nkey, so a fresh identity per command would make every `paw dm` a
 *  different sender and every reply land for somebody `paw inbox` never reads. A bearer secret: it
 *  is read, never printed. */
export function remoteHumanIdentity(space: string): Identity {
  return persistedIdentity(join(spaceDir(space), "human.nkey.json"));
}

/** A non-human sender paw speaks as (`paw cron` fires as "cron"): its own persisted nkey on a remote
 *  space (`<name>.nkey.json`, minted `operator` — send-only, the rows `cotal send` gets), so it is never
 *  "you"; on a local space the same creds every "you" endpoint uses. */
export async function senderEndpointAuth(space: string, name: string): Promise<{ creds?: string; tls?: true }> {
  if (!readRemoteMesh(space)) return { creds: await controlCreds(space) };
  const auth = loadSpaceAuth(authDir(pawCotalRoot(space)), space);
  if (!auth) throw new Error(`paw: space "${space}" is remote but no signer loads under ${authDir(pawCotalRoot(space))} — see \`paw mesh add\``);
  return { creds: await mintCreds(auth, persistedIdentity(join(spaceDir(space), `${name}.nkey.json`)), "operator"), tls: true };
}

/** A stable open-mesh principal id for the non-human sender `name` (`<name>.id` under the space). */
export function stableSenderId(space: string, name: string): string {
  const file = join(spaceDir(space), `${name}.id`);
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8").trim();
    if (!raw) throw new Error(`paw: ${file} is empty — delete it to mint a new "${name}" id`);
    return raw;
  }
  const id = humanIdToken(randomUUID());
  writeFileSync(file, id);
  return id;
}

function persistedIdentity(file: string): Identity {
  if (existsSync(file)) {
    const v = JSON.parse(readFileSync(file, "utf8")) as Partial<Identity>;
    if (typeof v.id !== "string" || typeof v.seed !== "string") throw new Error(`paw: ${file} is not a {id, seed} identity — delete it to mint a new identity`);
    return { id: v.id, seed: v.seed };
  }
  const id = newIdentity();
  writeFileSync(file, JSON.stringify(id), { mode: 0o600, flag: "wx" });
  return id;
}

/**
 * Connect options for a "you" endpoint (mailbox, dm, inbox, chat, who, …).
 *
 * LOCAL space: `{ creds }` from {@link controlCreds} — exactly what every caller passed before remote
 * spaces existed. REMOTE space: the ONE persisted human identity, minted for `role`, TLS required;
 * an `agent` mint also carries the fresh lifecycle uid an authed presence-registering endpoint needs.
 */
export async function humanEndpointAuth(space: string, role: HumanRole): Promise<{ creds?: string; tls?: true; lifecycleUid?: string }> {
  if (!readRemoteMesh(space)) return { creds: await controlCreds(space) };
  const auth = loadSpaceAuth(authDir(pawCotalRoot(space)), space);
  if (!auth) throw new Error(`paw: space "${space}" is remote but no signer loads under ${authDir(pawCotalRoot(space))} — see \`paw mesh add\``);
  const identity = remoteHumanIdentity(space);
  if (role === "agent") {
    const lifecycleUid = mintLifecycleUid();
    return { creds: await mintCreds(auth, identity, "agent", { lifecycleUid }), tls: true, lifecycleUid };
  }
  return { creds: await mintCreds(auth, identity, role), tls: true };
}

/**
 * A stable identity for the human peer on an OPEN mesh, persisted per space so replies an agent
 * sends while you're briefly away queue to the same DM inbox and redeliver when you reconnect.
 * (Under auth the id comes from the minted creds instead, so this is only used on the open mesh.)
 */
export function stableHumanId(space: string): string {
  const file = join(spaceDir(space), "human.id");
  if (existsSync(file)) {
    const raw = readFileSync(file, "utf8").trim();
    if (raw) {
      // cotal 0.11 forbids '-' in a principal owner/actor token; migrate a legacy dashed UUID in place
      // so the same human inbox carries over (stripping dashes is deterministic, keeps replies flowing).
      const safe = humanIdToken(raw);
      if (safe !== raw) writeFileSync(file, safe);
      return safe;
    }
  }
  const id = humanIdToken(randomUUID());
  writeFileSync(file, id);
  return id;
}

/** A NATS-safe principal token (cotal 0.11 grammar `[A-Za-z0-9_]`, no dashes) from any id. */
function humanIdToken(raw: string): string {
  return raw.replace(/-/g, "");
}

/**
 * The addressable WIRE principal for a manager-surfaced `id`. As of cotal 0.11 the manager's ps/start
 * reply `id` is the RAW nkey (open mesh — a durable/teardown key) or a full user principal (auth mesh),
 * while every wire op (unicast/DM) and `presence.card.id` use the `<owner>.<actor>` principal dot-form.
 * A raw nkey has no `.`, so derive it under the open-mesh owner (`DEV_OWNER` = "local"); an already-dotted
 * user principal passes through unchanged. Mirrors the manager's own `managedPrincipal` — the contract is
 * "never address a raw `a.id`". Idempotent, so wrapping a presence card.id (already dotted) is a no-op.
 */
export function wirePrincipal(id: string): string {
  return id.includes(".") ? id : principalKey(DEV_OWNER, id).key;
}

/** One row of the manager's `ps` reply: `status` is the process state ("running"/"exited"),
 *  `mesh` the mesh presence ("idle"/"working"/"waiting"/"offline"/"absent"=mid-start). `id` is the
 *  agent's mesh card.id — a `<owner>.<actor>` PRINCIPAL dot-form as of cotal 0.11 (was a bare nkey). Its
 *  durable DM consumer is `dm_<owner>-<actor>` (`dmDurable(owner, actor)`), which `paw status` re-derives
 *  by re-splitting the id with `parsePrincipalKey` to find each agent's inbox lag. */
/** `instanceId` = the manager instance that spawned the seat, `lifecycleUid` = its incarnation (both on
 *  every cotal ≥0.84 ps row; read by the remote-space "hosted here" check and the inbox-lag query). */
export type PsRow = { name: string; status?: string; mesh?: string; id?: string; agent?: string; cwd?: string; model?: string; instanceId?: string; lifecycleUid?: string; presenceIdentityVerified?: boolean };

/** Presence an agent publishes only while its process runs: it answers, it is alive. */
const LIVE_PRESENCE = new Set(["idle", "working", "waiting"]);

/**
 * The row as the SEAT's own presence reads. cotal's ps falls back to a NAME match when the seat has no record of
 * its own (`presenceIdentityVerified: false`), so a seat still booting after a stop reads the stopped
 * incarnation's `offline` — and the wake gate judged that boot "busy, not a zombie", gave the dm 8s and said NOT
 * sent (chaos 123 round 6r, B4's slow wake: `paw start` had launched s3 82s before, it joined 22s later). An
 * `offline` that isn't the seat's own is no reading of the seat: it is `absent` (mid-start), judged like any other
 * boot. A row without the field (older cotal) is taken as it reads. Pure; check:wake-gate.
 */
export function ownPresenceRow(row: PsRow): PsRow {
  return row.presenceIdentityVerified === false && row.mesh === "offline" ? { ...row, mesh: "absent" } : row;
}

/**
 * Is this ps row a REACHABLE agent (vs a zombie the manager still lists)? "absent" (mid-start) counts
 * as alive so a legitimate boot isn't killed.
 *
 * The agent's own mesh presence OUTRANKS the runtime's `status`. `status` is the manager's view of the
 * terminal it launched the agent in, and that view can be wrong while the agent is fine: on
 * 2026-09-23 the tmux socket file was replaced by a second tmux server, every `tmux` call reached the
 * wrong server, and the manager marked 20 running agents `exited` — while each still published `idle`
 * and wrote its transcript. Reading `exited` as dead made `paw attach evals` try to RESTART a live
 * agent (the two-writer guard was the only thing that stopped a second copy), and `paw dm` would have
 * done the same to any of the 20. A process that is heartbeating on the mesh is not dead.
 */
export function psRowAlive(row: PsRow): boolean {
  if (LIVE_PRESENCE.has(row.mesh ?? "")) return true;
  return row.status !== "exited" && (row.mesh === undefined || presenceIsLive(row.mesh));
}

/** Is this seat's PROCESS running — whatever its mesh presence says? Wider than {@link psRowAlive}: a
 *  `running` seat that lost its presence heartbeat (`mesh: "offline"` during a broker stall, or a
 *  sandboxed seat whose mesh link dropped) is still an agent the operator left up. `paw restart`
 *  despawns it, so it must revive it (team2027, 2026-10-28: 11 despawned, 8 brought back). Only a seat
 *  whose terminal exited AND that publishes no live presence is down. */
export function psRowRunning(row: { status?: string; mesh?: string }): boolean {
  return LIVE_PRESENCE.has(row.mesh ?? "") || row.status !== "exited";
}

/** The manager says the agent's terminal is gone, but the agent is heartbeating on the mesh — the
 *  terminal is unreachable, not the agent (see psRowAlive). Worth saying wherever an agent is shown. */
export function terminalLost(row: PsRow): boolean {
  return row.status === "exited" && LIVE_PRESENCE.has(row.mesh ?? "");
}

/** Decide how to bring `name` up given the manager's ps rows: "start" (unmanaged → spawn), "reuse"
 *  (managed + reachable → no-op), or "restart" (managed but DEAD → stop the zombie, then spawn). The old
 *  gate reused ANY listed name, so a listed-but-offline agent could never be woken by `paw dm`/`paw chat`
 *  after a crash/bounce — the bug this fixes. Pure → unit-tested in check:addressing. */
/** How long an agent may sit at `starting…` (`mesh: "absent"`) before it counts as a failed boot
 *  rather than a slow one. Generous on purpose: the cost of being wrong low is killing a live boot,
 *  which merely costs a resume; the cost of being wrong high is what happened — an agent unreachable
 *  for 13 hours with no way to clear it. */
export const STARTING_GRACE_MS = 15_000;

/** How long a JUST-ACCEPTED spawn may take to reach the mesh. Longer than {@link STARTING_GRACE_MS},
 *  which bounds an agent paw found ALREADY sitting at `starting…` (unknown age, quite possibly stuck):
 *  here paw watched the spawn happen, so the clock starts at zero and a cold claude on a loaded machine
 *  genuinely needs the room. 60s is what the old blocking `start` call was given for the same wait. */
export const SPAWN_READY_MS = 60_000;

/** The readiness budget for the FIRST spawn of a fresh session (no transcript yet), counted from the
 *  manager's acceptance, i.e. the launch, never from a clone or registration before it. A first boot
 *  builds a session from nothing, and on a loaded host that took over 60s (#96). The extra time is
 *  only spent while the launched pid is alive, so a dead launch still fails at {@link SPAWN_READY_MS}. */
export const FIRST_SPAWN_READY_MS = 180_000;

/** How often the readiness wait asks the OS and the manager log about the launched seat. */
const SEAT_WITNESS_EVERY_MS = 5_000;

/** A launched seat whose PROCESS IS ALIVE but that paw can't hand over as ready: not on the mesh in
 *  time, or dropped by the manager after it launched it. Nothing was sent to it; a sender says so. */
export class SeatAliveError extends Error {
  readonly agent: string;
  readonly space: string;
  readonly pids: number[];
  constructor(message: string, o: { name: string; space: string; pids: number[] }) {
    super(message);
    this.agent = o.name;
    this.space = o.space;
    this.pids = o.pids;
  }
}

/** What the readiness wait asks besides the manager's ps. Test seam; the defaults read the OS process
 *  table (cotal's COTAL_* stamps), the manager log, and the presence roster. */
export type SeatWitness = {
  pids: (uid: string | undefined) => number[];
  alive: (pid: number) => boolean;
  retired: (uid: string, logFrom: number) => string | undefined;
  /** The manager's `seat reaped` line for this uid (it ran as a managed seat), else undefined. */
  reaped: (uid: string, logFrom: number) => string | undefined;
  onMesh: (id: string) => Promise<boolean | undefined>;
};

/** How recently an agent's transcript must have been written for an "offline" ps row to be read as
 *  BUSY rather than dead. A claude mid-command (a deploy, a long test run) can lag its mesh presence —
 *  the same fact `paw status`'s `inferBusy` exists for — and the wake gate then saw a "zombie" and
 *  despawned a working agent mid-flight. Two agents reported deploys/watchers "killed externally
 *  right after an inbound DM" (research + queue-ea, 2026-08-27); this is the guard. */
export const BUSY_GUARD_MS = 180_000;

/** Should an offline-on-the-mesh but still-listed agent be restarted? Not if it has written its
 *  transcript recently — that is a live claude with a lagging presence, and restarting it kills
 *  whatever it is running. A missing mtime is no evidence either way, so the restart proceeds. Pure. */
export function restartDespiteOffline(activeMs: number | undefined, now: number, windowMs = BUSY_GUARD_MS): boolean {
  if (activeMs === undefined) return true;
  const age = now - activeMs;
  return !(age >= 0 && age < windowMs);
}

/** Is a seat that hasn't reached the mesh still BOOTING (leave it) rather than stuck (restart it)? Its
 *  process runs (the manager's row isn't `exited`) and it wrote its transcript within the busy window — a
 *  `--resume` boot appends to the transcript before it registers. The 13-hour stuck boot wrote nothing,
 *  so it still restarts. Pure; check:addressing. */
export function seatBooting(row: PsRow | undefined, activeMs: number | undefined, now: number): boolean {
  if (!row || row.status === "exited") return false;
  return activeMs !== undefined && !restartDespiteOffline(activeMs, now);
}

/**
 * Does an `offline` reading say more about the PRESENCE PLANE than about this agent? When most of the
 * other running seats read offline too, the heartbeats are what failed (a starved or latched broker), and
 * a restart can't help: the new seat can't register either. That was the `global` loop — the keeper
 * restarted it every ~3 min, 562 times, and every time it went offline 14–28 other agents went offline in
 * the same minute (manager.log). Needs at least two other running seats to judge. Pure; check:addressing.
 */
export function presencePlaneSuspect(rows: PsRow[], name: string): boolean {
  const others = rows.filter((r) => r.name !== name && r.status !== "exited");
  if (others.length < 2) return false;
  return others.filter((r) => r.mesh === "offline").length * 2 > others.length;
}

export function spawnAction(rows: PsRow[], name: string): "start" | "reuse" | "restart" {
  const row = rows.find((r) => r.name === name);
  if (!row) return "start";
  return psRowAlive(row) ? "reuse" : "restart";
}

/**
 * Ensure the agent for `name` is running under the manager, spawning it at `cwd` if absent. Returns
 * whether we spawned and, when we did, the agent's WIRE PRINCIPAL from the spawn reply (so the
 * caller can address it immediately, before its presence heartbeat lands).
 *
 * The ps-check-then-start is serialized per (space,name) under a lock: cotal's manager now AUTO-NUMBERS
 * a duplicate name instead of rejecting it, so two concurrent `paw chat`/`open <folder>` would each
 * pass the ps check and spawn a second, auto-numbered agent paw can neither find nor reuse. The lock
 * makes the second caller re-check ps after the first commits and return {spawned:false}.
 */
export async function ensureAgentSpawned(
  ctl: ManagerControl,
  opts: {
    space: string;
    name: string;
    cwd: string;
    model?: string;
    brief?: string;
    kind?: Kind;
    allowForeignWriter?: boolean;
    /** false right after the caller stopped this agent itself: its exiting process can still look live. */
    reuseUnmanaged?: boolean;
    /** Test seam for the presence-plane probe; defaults to a real put on the space's presence KV. */
    probePresence?: () => Promise<PresenceHealth>;
    /** Test seam: shorter starting-grace / readiness waits (check:wake-gate). */
    timing?: { graceMs?: number; readyMs?: number; firstSpawnMs?: number; retireMs?: number; retireStepMs?: number; yieldMs?: number };
    /** Test seam: the OS / manager-log / roster witnesses the readiness wait consults (src/seat-witness.ts). */
    witness?: Partial<SeatWitness>;
    /** Progress lines for an interactive caller (`paw restart <agent>`): what is being waited on, and for how long. */
    progress?: (line: string) => void;
    /** Who approves restarting a seat whose PROCESS IS ALIVE (the zombie restart). Absent = nobody: refuse. */
    restartLive?: RestartConsent;
    /** Where the gate's notes go (stderr by default; `paw chat` puts them in its transcript, above the prompt). */
    say?: (line: string) => void;
  },
): Promise<SpawnOutcome> {
  const say = opts.say ?? ((line: string) => console.error(line));
  const graceMs = opts.timing?.graceMs ?? STARTING_GRACE_MS;
  const readyMs = opts.timing?.readyMs ?? SPAWN_READY_MS;
  const firstSpawnMs = opts.timing?.firstSpawnMs ?? FIRST_SPAWN_READY_MS;
  // A FOREGROUND `paw claude` agent already owns this name in the operator's own terminal (its process
  // isn't in the manager's ps). Never spawn a manager duplicate: dm/chat/open/adopt/rename/revival all
  // funnel through here, so this ONE guard keeps them from racing a second agent onto the same name.
  // The caller addresses the live foreground agent through the roster instead (readyId/waitForPeerId).
  if (readForeground(opts.space, opts.name)) return { spawned: false };
  const ownPersona = personaFilePath(opts.space, opts.name);
  // A teleported agent runs on another box now (src/teleport.ts): no wake path here may start a second copy.
  // On the same mesh it's still reachable from here — talk to it like any peer; only a START is refused.
  const teleported = readTeleported(ownPersona);
  if (teleported) {
    const id = await presentPeerId(opts.space, opts.name);
    // NOT "already running here": the seat is another machine's. `elsewhere` lets every caller say so
    // (adopt printed "already live, left it running" for the mini's seat — 2026-11-11).
    if (id) return { spawned: false, id, elsewhere: { how: "teleported", where: teleported.to, ...(teleported.cwd ? { cwd: teleported.cwd } : {}) } };
    throw new AwayOfflineError(opts.name, opts.space, teleported);
  }
  if (existsSync(ownPersona)) assertOneSpace(opts.space, readResumeId(ownPersona));
  const lastWrite = (): number | undefined => {
    const file = personaFilePath(opts.space, opts.name);
    const pin = readResumeId(file);
    return pin ? transcriptMtime(pin, personaTranscriptRoots(file)) : undefined;
  };
  const watchStartup = () => startupWatch(opts.space, opts.name, opts.cwd, readAgentType(personaFilePath(opts.space, opts.name)));
  // Seen live: the automatic-restart history (backoff + "needs a human" cap) starts over.
  const live = (): { spawned: false } => {
    clearRestartHistory(opts.space, opts.name);
    return healSleep(opts.space, opts.name, say);
  };
  return withFileLockAsync(spawnLockPath(opts.space, opts.name), async () => {
    const ps = await ctl.ps();
    if (!ps.ok) throw new Error(`paw: manager isn't answering (${ps.error ?? "no reply"})`);
    const rows = ((ps.data as PsRow[]) ?? []).map(ownPresenceRow);
    let action = spawnAction(rows, opts.name);
    if (action === "reuse" && rows.find((r) => r.name === opts.name)?.mesh === "absent") {
      // "absent" means MID-START, and the gate calls that alive so a legitimate boot isn't killed. But
      // a boot that FAILED sits at `starting…` forever, and every wake path then reuses it and times
      // out: `paw chat research` said "isn't reachable on the mesh" against an agent the manager had
      // been listing as starting for THIRTEEN HOURS, and no amount of retrying could clear it (the
      // suggested `paw down` wouldn't either — the manager relists it on the way back up).
      //
      // So mid-start is now BOUNDED. Wait the window a real boot needs; if it still hasn't reached the
      // mesh, it isn't booting, it's stuck — treat it as the dead entry it is and restart. Restarting a
      // merely-slow boot is cheap (it resumes its pinned session); leaving an agent unreachable until a
      // human notices is not.
      if (await waitForMeshLive(ctl, opts.name, graceMs, watchStartup().poll)) return live();
      // A seat paw (or another caller) spawned a moment ago and that is still booting reads exactly like
      // this. Restarting it costs the boot it was halfway through — and the next one, on a loaded host.
      const row = rows.find((r) => r.name === opts.name);
      const activeMs = lastWrite();
      if (seatBooting(row, activeMs, Date.now())) {
        say(
          `paw: "${opts.name}" is still starting (process running, transcript written ${Math.round((Date.now() - (activeMs as number)) / 1000)}s ago) — NOT restarting; a message is sent once it joins the mesh`,
        );
        return { spawned: false, starting: true, ...(row?.id ? { id: wirePrincipal(row.id) } : {}) };
      }
      action = "restart";
    }
    // Set when THIS call stopped the agent (the zombie restart below): a spawn refused after it leaves the
    // agent offline by paw's own hand, and the failure must say so.
    let restartedFrom: RestartedFrom | undefined;
    const sleeping = sleepState(opts.space, opts.name);
    const offlineRow = rows.find((r) => r.name === opts.name);
    if (action === "restart" && sleeping && offlineRow?.status !== "exited" && offlineRow?.mesh === "offline") {
      // ps matches `mesh` BY NAME, and a sleeping/waking agent's name is held by the sleep host's stand-in,
      // which reads `offline` while it yields the name to a boot. So this "offline" is the stand-in's record,
      // not the seat's: the seat just hasn't reached the mesh yet. 2026-10-11 the sleep host's own wake read
      // exactly this and restarted the seat `paw chat @evals` had spawned seconds before. Judge it like
      // `starting…`: a bounded wait, then the restart below if it never comes up.
      say(
        `paw: "${opts.name}" is ${sleeping} — its ps row reads offline through the sleep stand-in, not its own presence; giving the seat ${Math.round(STARTING_GRACE_MS / 1000)}s to reach the mesh before judging it`,
      );
      if (await waitForMeshLive(ctl, opts.name, STARTING_GRACE_MS, watchStartup().poll)) return live();
    }
    if (action === "reuse") return live();
    const reuseUnmanaged = action === "start" && opts.reuseUnmanaged !== false;
    if (reuseUnmanaged) {
      const live = await findUnmanagedAgent(opts.space, opts.name);
      if (live) return reuseUnmanagedAgent(opts.space, opts.name, live, say);
    }
    // Every "offline" above is only as good as the presence plane. A latched presence store (disk-full
    // broker, cotal #1356) makes EVERY agent read offline, and a restart then kills a healthy agent into
    // a seat that can never register (evals, 2026-10-14). Prove presence accepts writes before acting.
    await refuseOnPresenceLatch(opts.space, opts.name, opts.probePresence, say);
    if (action === "restart") {
      // The manager still LISTS this agent but it's dead on the mesh (process exited, or mesh offline —
      // a zombie left by a crash/bounce). The old gate reused ANY listed name, so `paw dm`/`paw chat`
      // could neither wake it (skipped as "already running") nor reach it (it isn't consuming) → it just
      // timed out. Clear the stale entry so the spawn below starts a fresh, resumed process.
      //
      // BUT a merely BUSY agent also reads offline: presence lags while claude is deep in a command.
      // Restarting that one kills the command (the "my deploy got killed right after a DM" reports).
      // The transcript mtime is the local truth — written in the last few minutes ⇒ alive ⇒ leave it;
      // its DMs wait in the durable consumer and land when it next drains. And say WHY, either way:
      // this branch used to despawn silently, which is how the kills went unattributed for a week.
      const row = rows.find((r) => r.name === opts.name);
      const activeMs = lastWrite();
      if (row?.status !== "exited" && !restartDespiteOffline(activeMs, Date.now())) {
        say(
          `paw: "${opts.name}" reads ${row?.mesh ?? "?"} on the mesh but wrote its transcript ${Math.round((Date.now() - (activeMs as number)) / 1000)}s ago — busy, not a zombie; NOT restarting (the message waits in its inbox)`,
        );
        return { spawned: false, busy: true };
      }
      // A running process that merely reads offline is a stale-PRESENCE judgement. When most of the fleet
      // reads offline with it, the presence plane is what's sick, and the new seat couldn't register either.
      if (row && row.status !== "exited" && presencePlaneSuspect(rows, opts.name)) {
        const others = rows.filter((r) => r.name !== opts.name && r.status !== "exited");
        say(
          `paw: "${opts.name}" reads ${row.mesh ?? "?"} but its process runs, and so do ${others.filter((r) => r.mesh === "offline").length}/${others.length} other running agents — ` +
            `the presence plane is lagging (a loaded or latched broker), not this agent; NOT restarting (the message waits in its inbox)`,
        );
        return { spawned: false };
      }
      // A LONE seat whose process runs but never registers was restarted on every wake once its boot went
      // quiet (~every 3 min, forever), each restart killing its work. Back off, then give up loudly.
      if (row && row.status !== "exited") {
        const now = Date.now();
        const verdict = restartVerdict(readRestartHistory(opts.space, opts.name), now);
        if (verdict.kind === "wait") {
          say(
            `paw: "${opts.name}" reads ${row.mesh ?? "?"} with its process running, and was restarted ${verdict.restarts.length}× in the last ${Math.round((now - verdict.restarts[0]) / 60_000)}m without reaching the mesh — ` +
              `NOT restarting again for ${Math.ceil((verdict.nextAt - now) / 60_000)}m (backoff); a message is sent only once it joins the mesh`,
          );
          return { spawned: false, starting: true, ...(row.id ? { id: wirePrincipal(row.id) } : {}) };
        }
        if (verdict.kind === "stuck") {
          // Stuck: no more restarts. The caller sends only if it joins after all (readyId), else says NOT sent
          // with the loud warning; the evidence for the human goes to stderr here.
          markStuck(opts.space, opts.name, verdict.restarts, verdict.since);
          const watch = watchStartup();
          watch.poll();
          const stuck = `⚠ ${opts.name} is stuck — restarted ${verdict.restarts.length}× (first ${Math.round((now - verdict.restarts[0]) / 60_000)}m ago) without reaching the mesh, needs a human`;
          say(
            `paw: "${opts.name}" NOT restarted (stuck since ${Math.round((now - verdict.since) / 60_000)}m ago): ps status=${row.status ?? "?"} mesh=${row.mesh ?? "?"}, ` +
              `transcript last written ${activeMs ? Math.round((now - activeMs) / 1000) + "s ago" : "never/unknown"}${watch.cause()} — ` +
              `\`paw open ${opts.name}\` shows its screen (an MCP server or prompt it hangs on), \`paw log ${opts.name}\` its last turns, \`paw restart ${opts.name}\` retries and resets the count`,
          );
          return { spawned: false, starting: true, stuck, ...(row.id ? { id: wirePrincipal(row.id) } : {}) };
        }
        // A live process is never killed without the operator's go (the repo rule). Ask on a tty; refuse
        // anywhere else, and hand the caller the refusal like the stuck cap above.
        const reason = stuckReason(row, activeMs, now);
        const consent = opts.restartLive;
        const go = consent === "allow" || (typeof consent === "function" && (await consent(restartQuestion(opts.name, reason))));
        if (!go) return { spawned: false, starting: true, stuck: restartRefusal(opts.name, opts.space, reason), ...(row.id ? { id: wirePrincipal(row.id) } : {}) };
        recordRestart(opts.space, opts.name, now);
      }
      say(
        `paw: restarting "${opts.name}" — ps row status=${row?.status ?? "?"} mesh=${row?.mesh ?? "?"}, transcript last written ${activeMs ? Math.round((Date.now() - activeMs) / 1000) + "s ago" : "never/unknown"}; its in-flight command (if any) will die`,
      );
      restartedFrom = { status: row?.status, mesh: row?.mesh, quietMs: activeMs ? Date.now() - activeMs : undefined };
      await ctl.despawn(opts.name).catch(() => {});
    }

    // The manager requires a persona file; paw auto-generates one and spawns via --config. `model`
    // (cotal's per-agent model override) is forwarded when set. Confine the cwd to PAW_ROOT and
    // pre-trust the folder HERE (the connector no longer sees the cwd — the manager owns it as of
    // cotal #43), passing the canonical path so the dir claude runs in matches the trust key.
    // A HIBERNATED agent (`paw sleep`): flip it to waking; the sleep host keeps its stand-in up until this
    // seat is on the mesh, then hands it the DMs that arrived while it slept.
    if (prepareWake(opts.space, opts.name)) {
      say(`paw: waking "${opts.name}" from sleep`);
      // The sleep host's stand-in holds this very name. The manager refuses a hard-pinned spawn while a LIVE
      // presence holds it, so spawning before the host yields collides with paw's own stand-in ("already held
      // by a live incarnation" — team2027, 2026-11-05, after its host had wedged). Wait for the ack; no ack, no spawn.
      const yieldMs = opts.timing?.yieldMs ?? STAND_IN_YIELD_MS;
      const holder = standInHolder(opts.space, opts.name);
      const root = holder === undefined || holder === process.pid ? undefined : codeRootOfPid(holder);
      if (root && !codeRootFeatures(root).includes(SLEEP_YIELD_ACK_FEATURE)) {
        // A host from before the ack yields on its tick and says nothing; the spawn's held-name retries cover
        // that — unless its tick has wedged, which is exactly what can't be told from here. Say so.
        say(
          `paw: the sleep host holding "${opts.name}"'s stand-in (mailbox pid ${holder}, ${describeCodeRoot(root)}) predates the yield handshake — ` +
            `spawning on its tick's yield; if this fails "already held", \`paw restart --mailbox --space ${opts.space}\` (no agent is touched)`,
        );
      } else {
        const y = await awaitStandInYield(opts.space, opts.name, yieldMs);
        if (y.holder !== undefined && !y.yielded) throw new Error(standInYieldRefusal(opts.space, opts.name, y.holder, yieldMs));
      }
    }
    const config = ensurePersonaFile(opts.space, opts.name, { brief: opts.brief, kind: opts.kind });
    // Two-writer guard: if the agent's pinned session is open in a standalone claude (a hand-run
    // TUI, not a mesh agent), resuming it would put two writers on one transcript and can corrupt
    // it. Refuse loud. (A mesh agent running as this very name is reused, not refused — see
    // findUnmanagedAgent; a freshly-minted pin with no live writer passes through.) This is the guard `adopt` already has.
    const pin = readResumeId(config);
    if (pin && !opts.allowForeignWriter) {
      // allowForeignWriter: the caller (adopt's make-before-break takeover) will kill the holder right after we confirm this agent is live
      // Mesh holders count too. A restart despawns the old process but its window can take seconds to
      // exit, and a second agent on the same pin (the `evals_2` / `canary-env-52_2` incidents) writes the
      // same transcript. Give a despawned holder a bounded window to go, then refuse.
      if (liveSessionProcs(pin).length) opts.progress?.(`waiting up to ${SESSION_RELEASE_MS / 1000}s for the old process to release session ${pin}…`);
      await waitForSessionRelease(pin, SESSION_RELEASE_MS);
      const foreign = liveSessionProcs(pin).map((p) => ({ ...p, ...(p.mesh ? { identity: meshIdentity(p.pid) } : {}) }));
      if (foreign.length) {
        // A mesh agent running as THIS name on its own pin is not a second writer to refuse — it is the
        // agent, alive outside the current manager. Reach it instead of failing.
        const own = foreign.every((p) => p.mesh && p.identity?.name === opts.name && p.identity?.space === opts.space);
        if (own && reuseUnmanaged) return reuseUnmanagedAgent(opts.space, opts.name, { pids: foreign.map((p) => p.pid) }, say);
        // The usual reason a MESH agent holds this session without the manager knowing: it is this very
        // agent, running in a tmux server the socket no longer reaches (2026-09-23). Then no duplicate
        // exists to find — say what actually happened and how to get the terminal back.
        const split = foreign.some((p) => p.mesh) ? tmuxSplit(foreign.map((p) => p.pid)) : undefined;
        if (split) {
          throw new Error(`paw: "${opts.name}" is already running (pid ${foreign.map((p) => p.pid).join(", ")}) — not starting a second copy.\n${tmuxSplitAdvice(opts.name, split)}`);
        }
        throw new Error(
          twoWriterRefusal({
            space: opts.space,
            name: opts.name,
            pin,
            cwd: opts.cwd,
            holders: foreign,
            psNames: rows.map((r) => r.name),
            justStopped: action === "restart" || opts.reuseUnmanaged === false,
          }),
        );
      }
    }
    const agentType = readAgentType(config);
    // Only Claude Code reads its .claude.json folder trust; other harnesses get confinement alone.
    const cwd = isClaudeHarness(agentType) ? confineAndTrustCwd(opts.cwd) : confineCwdOnly(opts.cwd);
    // Claude's one-time bypass-permissions consent dialog is answered by nobody (cotal's startup watch
    // answers only the plugin channel's notice): pre-accept it like the folder trust (#1).
    if (isClaudeHarness(agentType) && managedLaunchesBypass(readClaudeArgs(config))) ensureBypassConsent();
    // `sandbox: container` (src/sandbox.ts): refuse HERE, at the prompt, what the manager's buildLaunch would
    // refuse anyway — a local space, a harness that can't run in the VM, no folder, no `container`, no image, no token.
    if (readSandbox(config)) {
      assertSandboxable(opts.space, opts.name, config);
      assertSandboxHostReady(config);
    }
    // `identity` HARD-PINS the name: on a collision the manager refuses instead of minting `<name>_2`.
    // Without it a restart whose old presence hadn't expired yet came back as `queue-ea_2` — alive,
    // resumed, and unreachable under its own name (2026-09-16: eight restarts, eight `_2` agents).
    const args: Record<string, unknown> = { name: opts.name, config, cwd, identity: opts.name };
    // No restart policy (`supervise`), sandboxed or not: cotal ≥0.192 refuses it on a pty runtime, which cannot prove the
    // previous incarnation's work ended — docs/notes/sandbox.md#the-supervise-refusal-cotal-0192-2026-12-04.
    const kit = agentType === KIT_AGENT;
    const hermes = agentType === HERMES_AGENT;
    const acp = isAcpHarness(agentType);
    // explicit --model wins, else PAW_MODEL env default — a CLAUDE model name, so never for a kit or hermes
    // agent (its persona's `model:` names a codex/grok model; an explicit --model still applies).
    const model = kit || hermes || acp ? opts.model?.trim() || undefined : resolveModel(opts.model);
    if (model) args.model = model;
    // Which of the operator's MCP servers this agent gets (`paw mcp share` / `paw mcp only`). With no
    // opt-in server declared and no grant, an absent selection is not sent ⇒ cotal shares every declared
    // server, which is what `paw mcp add` promises. Once a server is opt-in (src/mcp-select.ts) an absent
    // selection must become an explicit list that leaves it out — cotal itself knows no opt-in. The
    // persona keeps the flag grammar (`none` / `a,b`); since cotal 0.69 the spawn op takes the parsed LIST,
    // so it goes through cotal's own parser — no second grammar.
    const share = readShareTools(config);
    const selection = isClaudeHarness(agentType) ? claudeShareSelection(opts.space, opts.name, config) : parseShareSelection(share);
    if (selection !== undefined) args.shareTools = selection;
    // Which CONNECTOR runs this agent (`agent:` in the persona; absent = the default claude). Sent as
    // the spawn op's `agent` so a codex/opencode agent respawns as ITSELF on every wake/revival path.
    if (agentType) args.agent = agentType;
    // Which RUNTIME runs this seat (`runtime:` in the persona; absent = the manager's own). Durable in the
    // persona so every wake/revival path relaunches it there, and the manager's own supervise restart
    // reuses the runtime its launch recorded.
    const seatRuntime = readSeatRuntime(config);
    if (seatRuntime) {
      assertManagerFeature(opts.space, SEAT_RUNTIME_FEATURE, `"${opts.name}" (runtime: ${seatRuntime} in ${config})`);
      args.runtime = seatRuntime;
    }
    // No AG-UI event plane for kit, acp and hermes (spawnsWithoutEvents says why for each).
    if (spawnsWithoutEvents(agentType)) args.events = false;
    if (kit) {
      // The manager only resolves kit's binary — building it is the CLI's job, here.
      // kit has no MCP client. Without a selection cotal hands a connector every server its config
      // declares FOR it (`connectors.kit.mcpServers`), the kit connector refuses a non-empty set — and
      // it refused AFTER the manager had accepted the spawn, logging nothing, so paw only ever saw
      // "never reached the mesh within 60s" (the old "needs shareTools: none" gotcha). Kit spawns
      // always select none now, whatever the persona says.
      args.shareTools = [];
      if (share && parseShareSelection(share)?.length)
        say(`paw: "${opts.name}" runs on kit, which has no MCP client — its shareTools: ${share} is not shared to it`);
      // The rest of what the connector would refuse inside the manager (equally silent there) is
      // refused HERE, loud: the persona read the connector does, and kit's own parse of the kitArgs.
      const persona = readKitPersona(config);
      if (!persona.pin) throw new Error(`paw: kit agent "${opts.name}" has no \`resume:\` pin in ${config} — kit needs a durable session id`);
      // And what only the MANAGER's code can refuse: an older release's kit connector ignores kitArgs and
      // throws on a missing provider: after accepting the spawn — silently (src/manager-features.ts).
      if (persona.kitArgs.length || !persona.provider)
        assertManagerFeature(opts.space, KIT_ARGS_FEATURE, `kit agent "${opts.name}" (${persona.provider ? "kitArgs:" : "kitArgs: with no provider:"} in ${config})`);
      const named = checkKitArgs(persona.kitArgs, `kitArgs in ${config}`);
      if (!persona.provider && !named.model && !named.provider)
        assertManagerFeature(opts.space, KIT_DEFAULTS_FEATURE, `kit agent "${opts.name}" (no provider:/-m/-P — kit's own defaults, in ${config})`);
      preflightKitArgs(ensureKitBinary(), persona.kitArgs, `kitArgs in ${config}`);
      // In a sandbox: the linux kit and the ONE provider login mirrored into the VM (src/sandbox-kit.ts).
      if (readSandbox(config)) {
        // An older manager's kit connector ignores `sandbox:` — it would boot the agent on the host, unsandboxed.
        assertManagerFeature(opts.space, SANDBOX_KIT_FEATURE, `sandboxed kit agent "${opts.name}" (agent: kit + sandbox: in ${config})`);
        assertSandboxKitReady(opts.name, { provider: persona.provider, model: model ?? persona.model, kitArgs: persona.kitArgs });
      }
    }
    // acp's model lives in the persona's acpCommand. Its default seat host is paw's Rust binary: a missing one fails
    // here, with the install command.
    if (agentType === ACP_AGENT) resolveAcpHost(config);
    if (agentType === NODECODE_AGENT) {
      assertManagerFeature(opts.space, NODECODE_AGENT, `nodecode agent "${opts.name}"`);
      if (model || personaValue(config, "model") || personaValue(config, "provider"))
        throw new Error(`paw: "${opts.name}" uses nodecode — configure the model and provider in nodecode, not paw`);
      if (selection?.length) throw new Error(`paw: nodecode does not accept shared MCP servers — set shareTools: none in ${config}`);
      nodecodeBin();
      args.shareTools = [];
    }
    // One re-drive, bounded: a spawn the manager ACCEPTED and then rolled back — it retired the very uid it
    // accepted without ever taking the seat into its table (no `seat reaped` for that uid) — gets one more
    // spawn. cotal does that when a broker operation of the spawn throws after the acceptance: vercel
    // 2026-11-24 right behind a retirement refusal ("no credential-ledger row was ever released under uid …"),
    // team2027 2026-12-03 22:44 (six agents of a `restart --full`, the activation CAS after the launch) and
    // 2026-12-05 22:40 (release-manager, the provisioning) on a broker that stopped answering for a while.
    // The reason goes only to the spawn goal's terminal, which paw does not read. A second such outcome
    // fails loud below.
    for (let attempt = 1; ; attempt++) {
      const logFrom = logOffset(managerLogPath(opts.space));
      const freshSession = lastWrite() === undefined;
      opts.progress?.(`starting ${opts.name}${agentType ? ` on ${agentType}` : ""}…`);
      // The re-drive follows the manager's FINAL teardown of the uid it accepted (no process ever ran),
      // so the name is free: it gets a short retirement window and no held-name window. That keeps the
      // whole re-drive inside RETIREMENT_REDRIVE_MS, and the lock hold under the wake deadline.
      const retireMs = Math.min(opts.timing?.retireMs ?? RETIREMENT_RETRY_MS, attempt === 1 ? Infinity : REDRIVE_RETIRE_MS);
      const reply = await spawnPinned(ctl, args, opts.name, {
        retireMs,
        heldMs: attempt === 1 ? SESSION_RELEASE_MS : 0,
        retireStepMs: opts.timing?.retireStepMs,
        onRetiring: () => {
          (opts.progress ?? ((l: string) => console.error(`paw: ${l}`)))(`waiting for cotal to finish retiring the old ${opts.name} (up to ${Math.round(retireMs / 1000)}s)…`);
        },
      });
      if (isRetirementRefusal(reply)) {
        // Still reserved after the bounded re-drive. A caller that stopped it (the zombie restart here, or
        // restartAgent before calling us) has left it OFFLINE; say that first, then the one command.
        const stopped = restartedFrom ?? (opts.reuseUnmanaged === false ? {} : undefined);
        throw new Error(retirementRefusal({ space: opts.space, name: opts.name, stopped, waitedMs: retireMs, error: reply.error ?? "", opId: reply.blocked?.opId }));
      }
      if (!reply.ok && reply.seatCap) {
        // Refused before any effect (cotal states `not-executed`): no name, no creds, no process.
        throw new Error(seatCapRefusal({ space: opts.space, name: opts.name, facts: reply.seatCap, defaultSpace: opts.space === resolveSpace() }));
      }
      if (!reply.ok) {
        const err = reply.error ?? "no reply";
        // The cmux runtime reports "couldn't reach the app" not only when cmux is closed, but also when
        // cmux's `automation.socketControlMode` is the default `cmuxOnly` — that gate authorizes socket
        // control by cmux PROCESS LINEAGE, and paw's manager is a DETACHED daemon (setsid, reparented to
        // init) with no cmux-surface ancestry, so every spawn is rejected ("broken pipe"). No paw-side
        // env fix beats it. Point the operator at the real lever. (2026-07-08 debugging, hard-won.)
        const cmuxGate = /cmux/i.test(err) && /reach the app|socket|broken pipe/i.test(err)
          ? `\n  if cmux IS running, this is almost certainly cmux's automation gate: paw's manager is a\n` +
            `  detached daemon, but cmux's automation.socketControlMode defaults to "cmuxOnly" (only\n` +
            `  cmux-launched processes may drive the socket). Set it to "password" (+ automation.socketPassword)\n` +
            `  or "automation" in ~/.config/cmux/cmux.json, then \`cmux reload-config\`. Or use \`paw runtime tmux\`.`
          : "";
        const why = err === "timeout" ? "didn't answer the spawn request in time (it may still start it — `paw status`)" : `refused the spawn (${err})`;
        throw new Error(`paw: couldn't start agent "${opts.name}" — space ${opts.space}'s manager ${why}${cmuxGate}`);
      }

      // The v0.4 spawn reply STATES the allocated principal (`owner`+`actor`) instead of handing back a
      // raw nkey for paw to re-derive with `wirePrincipal`. Callers unicast this id straight away, before
      // presence lands, and the wire wants the `<owner>.<actor>` dot-form — so build it from the two
      // tokens the manager actually allocated rather than guessing an owner for a bare key. A reply
      // missing either yields NO id (the caller then waits for presence) — never a half-formed principal,
      // which would be a recipient that resolves to nobody.
      const allocated = reply.data as { name?: string; owner?: string; actor?: string } | undefined;
      if (allocated?.name && allocated.name !== opts.name) {
        // A manager that ignored the pin. Never leave a renamed sibling running on this agent's session.
        await ctl.despawn(allocated.name).catch(() => {});
        throw new Error(`paw: the manager started "${opts.name}" as "${allocated.name}" (name still held); despawned it — retry in a few seconds`);
      }
      const id = allocated?.owner && allocated.actor ? principalKey(allocated.owner, allocated.actor).key : undefined;

      // The reply is the ACCEPTANCE, not the outcome (see ManagerControl.spawn): the agent is allocated,
      // not yet alive. Under the old blocking `start` a claude that never came up surfaced HERE as a
      // failed reply; now it would surface as a caller timing out somewhere later with no idea why. So
      // paw does the readiness wait itself, re-writing an erased .claude.json trust entry while claude
      // boots and naming what the pane shows if it never comes up (readStartupPrompt).
      // kit has no TUI: no trust dialog, no channel notice, nothing on a pane to answer.
      // Nor does hermes: its gateway is a daemon, not a pane to read.
      const watch = kit || hermes || acp ? { poll: () => {}, cause: () => "", stuck: () => false } : startupWatch(opts.space, opts.name, cwd, agentType);
      const uid = typeof (reply.data as { uid?: unknown } | undefined)?.uid === "string" ? (reply.data as { uid: string }).uid : undefined;
      const witness = seatWitness(opts.space, opts.name, opts.witness);
      const logPath = managerLogPath(opts.space);
      // The clock starts at the manager's ACCEPTANCE — the launch. A clone, a registration or a held-name
      // retry before it never eats into the seat's own boot time (#96).
      const waitFrom = Date.now();
      const budgetMs = freshSession ? Math.max(readyMs, firstSpawnMs) : readyMs;
      let limit = readyMs;
      let ticked = 0;
      let row: PsRow | undefined;
      let after: ManagerReply = { ok: false, error: "never asked" };
      let pids: number[] = [];
      const everSeen = new Set<number>();
      let retired: string | undefined;
      let reaped: string | undefined;
      let nextWitness = Date.now() + 2_000; // first look soon: a manager that dropped the seat logs it within ~2s
      const secs = (ms: number) => Math.round(ms / 1000);
      const pidText = (p: number[]) => `pid ${p.join(", ")}`;
      const lookAtSeat = () => {
        pids = witness.pids(uid).filter((p) => witness.alive(p));
        for (const p of pids) everSeen.add(p);
        if (uid) retired = witness.retired(uid, logFrom);
        if (uid && retired) reaped = witness.reaped(uid, logFrom);
      };
      opts.progress?.(`the manager accepted it — waiting up to ${secs(readyMs)}s for ${opts.name} to reach the mesh…`);
      for (;;) {
        watch.poll();
        after = await ctl.ps().catch((e: Error) => ({ ok: false, error: e.message }) as ManagerReply);
        row = after.ok ? ((after.data as PsRow[]) ?? []).find((r) => r.name === opts.name) : undefined;
        if (row?.mesh !== undefined && LIVE_PRESENCE.has(row.mesh)) {
          clearRestartHistory(opts.space, opts.name);
          return { spawned: true, id };
        }
        const elapsed = Date.now() - waitFrom;
        const s = Math.floor(elapsed / 15_000) * 15;
        if (s > ticked) {
          ticked = s;
          opts.progress?.(`still waiting for ${opts.name} to reach the mesh (${s}s of ${secs(limit)}s)…`);
        }
        if (Date.now() >= nextWitness || elapsed >= limit) {
          nextWitness = Date.now() + SEAT_WITNESS_EVERY_MS;
          lookAtSeat();
          // The manager retired THIS incarnation and doesn't list it: it will never list it again. Waiting
          // out the budget can't change the verdict, so give it now.
          if (after.ok && !row && retired) break;
          // The pid the longer first-spawn budget was granted for has exited: nothing left to wait for.
          if (limit > readyMs && !pids.length) break;
        }
        if (elapsed >= limit) {
          // A launched process that is alive and not parked at a prompt is still booting: on a first spawn
          // it gets the longer budget, said out loud — never a verdict of "gone" while its pid runs.
          if (limit < budgetMs && pids.length && !watch.stuck()) {
            say(`paw: "${opts.name}" launched as ${pidText(pids)}, alive, not on the mesh yet after ${secs(elapsed)}s — first spawn of a fresh session, waiting up to ${secs(budgetMs)}s`);
            limit = budgetMs;
          } else break;
        }
        await sleep(500);
      }
      const waited = secs(Date.now() - waitFrom);
      lookAtSeat();
      const listed = after.ok && !!row && row.status !== "exited";
      // Rolled back: the manager retired THIS uid, never reaped it as a seat, doesn't list it, and no process of it
      // runs. Only inside the plain budget: a pid that ran past it was a seat booting, not a spawn the manager undid
      // (and the lock's bound, RETIREMENT_REDRIVE_MS, counts attempt 1 at SPAWN_READY_MS).
      const rolledBack = after.ok && !row && !pids.length && !!retired && !reaped && limit === readyMs;
      if (rolledBack && attempt === 1) {
        say(
          `paw: the manager accepted "${opts.name}" (uid ${uid}), then retired that incarnation without ever running it as a seat ` +
            `(manager.log: "${retired}"; no "seat reaped" for it — cotal rolls back a spawn that fails after accepting it, e.g. a broker timeout) — starting it once more`,
        );
        continue;
      }

      // ALIVE, but the manager doesn't list it: it launched the seat and then dropped it (team2027, #96:
      // pid 49934 ran on, on the mesh, while ps had no row). Not "gone", not a connector refusal — the
      // process table and the manager log say what happened, so paw says that.
      if (after.ok && !row && pids.length) {
        const onMesh = id ? await witness.onMesh(id) : undefined;
        const where = onMesh ? "it is on the mesh" : onMesh === false ? `it isn't on the mesh after ${waited}s` : "its presence couldn't be read";
        throw new SeatAliveError(
          `paw: "${opts.name}" was launched as ${pidText(pids)} and its process is alive (${where}), but the manager no longer lists it` +
            (retired
              ? ` — right after launching it the manager retired this incarnation (manager.log: "${retired}"), which tears down its credentials and DM inbox, so a message sent to it now is not delivered`
              : ` — the manager logged no reason`) +
            `. \`paw restart ${opts.name}#${opts.space}\` replaces it with a seat the manager runs; ${logPath} for the manager's side.`,
          { name: opts.name, space: opts.space, pids },
        );
      }
      // Listed, alive, not parked at a prompt: still starting. Its principal is allocated, but on an open
      // mesh its DM inbox is created only when it connects — a sender waits for its presence (readyId).
      if (listed && !watch.stuck()) {
        const activeMs = lastWrite();
        say(
          `paw: "${opts.name}" ${pids.length ? `launched as ${pidText(pids)}, alive,` : "is running but"} not on the mesh yet after ${waited}s` +
            (activeMs ? ` (transcript written ${secs(Date.now() - activeMs)}s ago)` : "") +
            ` — still starting; a message is sent once it joins the mesh`,
        );
        return { spawned: true, id, starting: true };
      }
      const gone = after.ok && !listed && !pids.length;
      const diagnostic = gone ? seatDiagnostic(logPath, opts.name, logFrom) : undefined;
      // kit writes its refusal (a model it can't resolve, -P contradicting -m, …) to its own stderr,
      // which the runtime doesn't keep — so name the exit and the flags it was given instead of nothing.
      const kitExit = gone && kit && !diagnostic ? seatExit(logPath, opts.name, logFrom) : undefined;
      // No row, no pid ever seen, nothing logged: the manager never launched a process. Only then is a
      // connector that refused after acceptance the suspect — and which manager code runs is the fact paw adds.
      const neverLaunched = gone && !row && !everSeen.size && !retired && !diagnostic && !kitExit;
      let managerCode = "";
      if (neverLaunched) {
        try {
          const root = runningManagerRoot(opts.space);
          managerCode = root ? ` (the manager runs ${describeCodeRoot(root)})` : "";
        } catch (e) {
          managerCode = ` (${(e as Error).message})`;
        }
      }
      throw new Error(
        `paw: the manager accepted "${opts.name}" but it never reached the mesh within ${waited}s` +
          (gone
            ? ` — its process is gone (ps row: ${row ? `status=${row.status}` : "missing"}${everSeen.size ? `; it ran as ${pidText([...everSeen])} and exited` : ""})`
            : "") +
          (gone && retired ? ` — the manager retired it (manager.log: "${retired}")` : "") +
          (rolledBack
            ? ` — the manager never ran the seat (no "seat reaped" for uid ${uid}): cotal rolled back a spawn that failed after accepting it, ` +
              `twice in a row now; its reason is in the spawn goal, not manager.log — look for broker timeouts around it`
            : "") +
          (diagnostic ? ` — the manager logged: ${diagnostic}` : "") +
          (kitExit
            ? ` — kit exited at launch (${kitExit}); it prints why on its own stderr, which the runtime doesn't keep — ` +
              `check the model/provider it was given (persona provider:/model:, kitArgs: ${JSON.stringify(readKitArgs(config))})`
            : "") +
          (neverLaunched
            ? ` — no process carrying this launch was ever seen and the manager logged nothing for it: its connector may have refused the launch after accepting it, ` +
              `which cotal logs nowhere${managerCode}; a manager older than this paw refuses persona keys it doesn't know — ` +
              `\`paw release\` + \`paw restart --space ${opts.space}\` runs this checkout's`
            : "") +
          (!after.ok ? ` — and the manager didn't answer ps to say whether it still runs (${after.error ?? "no reply"})` : "") +
          (watch.cause() || (gone || !after.ok ? "" : ` — it is stuck at a prompt`)) +
          `. \`paw status\` to see its row, \`paw log ${opts.name}\` for what it did, ${logPath} for the manager's side.`,
      );
    }
  }, SPAWN_LOCK_OPTS);
}

/** Throw (nothing stopped, nothing spawned) when the space's presence store refuses writes. A probe that
 *  can't tell (auth grants, unreachable) is said out loud and the gate proceeds as before. */
async function refuseOnPresenceLatch(space: string, name: string, probe?: () => Promise<PresenceHealth>, say: (line: string) => void = (l) => console.error(l)): Promise<void> {
  const h = probe ? await probe() : await probePresenceWrites(space, pawServer(space), (key) => presenceProbeCreds(space, key));
  if (h.kind === "latched") throw new Error(presenceLatchRefusal(name, h, pawServer(space)));
  if (h.kind === "unknown") say(`paw: couldn't probe the presence store before starting "${name}" (${h.message}) — proceeding`);
  if (h.kind === "not-permitted") say(probeRefusedLine(h.message, `starting "${name}" anyway`));
}

/** How long a waking spawn waits for the sleep host to yield the stand-in's name (its wake loop runs every second). */
export const STAND_IN_YIELD_MS = 20_000;

/** The paw tree a pid runs (`<root>/bin/paw.ts …` in its command line), or undefined when unreadable. */
function codeRootOfPid(pid: number): string | undefined {
  const r = spawnSync("ps", ["-o", "command=", "-p", String(pid)], { encoding: "utf8" });
  return r.status === 0 ? /(\/\S+)\/bin\/paw\.ts\b/.exec(r.stdout)?.[1] : undefined;
}

function codeOfPid(pid: number): string | undefined {
  const root = codeRootOfPid(pid);
  return root ? describeCodeRoot(root) : undefined;
}

/** Why a waking spawn was refused: the stand-in's holder never yielded the name. Exported for check:sleep. */
export function standInYieldRefusal(space: string, name: string, holder: number, waitedMs: number, code: string | undefined = codeOfPid(holder)): string {
  return (
    `paw: "${name}" is waking from sleep, but the sleep host holding its stand-in (mailbox pid ${holder}${code ? `, ${code}` : ""}) ` +
    `did not yield the name within ${waitedMs < 1000 ? `${waitedMs}ms` : `${Math.round(waitedMs / 1000)}s`} — spawning now would collide with paw's own stand-in ("already held by a live incarnation"), so nothing was spawned. ` +
    `The wake stays queued (sleep/${name}.waking) for the host to finish. A host that never yields is wedged or older than this paw: ` +
    `\`paw restart --mailbox --space ${space}\` restarts only the mailbox (no agent is touched), and its fresh host finishes the wake.`
  );
}

/**
 * The reuse branch found a LIVE seat. If paw still holds a sleep record for the name (a seat that came
 * up outside the wake path — a late boot, `paw claude`, `paw cotal spawn`), the stand-in would sit
 * beside it forever and its backlog would be overwritten by the next sleep. Flip the record to waking:
 * the sleep host then lowers the stand-in, forwards the backlog to this seat and clears the record.
 */
function healSleep(space: string, name: string, say: (line: string) => void = (l) => console.error(l)): { spawned: false } {
  if (prepareWake(space, name)) say(`paw: "${name}" is live but was recorded asleep — handing its backlog over`);
  return { spawned: false };
}

/** What {@link ensureAgentSpawned} did. `unmanaged`: the agent was already running outside the current
 *  manager (a manager restart spares its agents) and paw is talking to it as is. `starting`: its process
 *  runs but it isn't on the mesh yet — not a failure, but `id` is no proof its DM inbox exists yet (an
 *  open-mesh seat creates it on connect), so a sender waits for its presence first (readyId). */
/** `stuck`: the gate left a non-live seat as is and it needs a human — the restart cap gave up
 *  (src/restart-history.ts), or nobody approved restarting its live process (`restartLive`). The "⚠ …"
 *  headline; `starting` is set too, and a sender still waits for its presence before sending. `busy`: offline on the
 *  mesh but its transcript is fresh — left alone, it will drain its inbox when its turn ends. */
export type SpawnOutcome = { spawned: boolean; id?: string; unmanaged?: true; starting?: true; stuck?: string; busy?: true; elsewhere?: Elsewhere };

/**
 * The wake gate's refusal for a TELEPORTED agent that is not on the mesh: it runs on another machine, so
 * no start here may make a second copy. CLI verbs print the message (the teleport history + how to start
 * it there); `paw chat` reads the fields instead — there the teleport is not news, only "offline on X,
 * start it with Y" is (operator, 2026-11-11: "i know it was teleported, i am trying to chat with it").
 */
export class AwayOfflineError extends Error {
  override name = "AwayOfflineError";
  /** Where it runs (`ssh:mini`, `the machine it came from`). */
  readonly where: string;
  /** The exact command that starts it on its host, when the marker names a transport paw knows. */
  readonly start: string | undefined;
  readonly agent: string;
  constructor(agent: string, space: string, mark: { to: string; at?: string }) {
    const { where, start } = awayFromMark(agent, space, mark);
    super(`${teleportedRefusal(agent, mark)} — and it isn't on the mesh right now (start it there${start ? `: \`${start}\`` : ""})`);
    this.agent = agent;
    this.where = where;
    this.start = start;
  }
}

/** Where a teleported agent runs, and the exact command that starts it there (none for a transport paw can't name). */
export function awayFromMark(agent: string, space: string, mark: { to: string }): { where: string; start: string | undefined } {
  return { where: mark.to === ORIGIN ? "the machine it came from" : mark.to, start: startThereCommand(agent, space, mark.to) };
}

/** The words a caller prints for an outcome whose seat runs on another machine (never "already live"). */
export const elsewhereOutcome = (e: Elsewhere): string => `runs on ${e.where} — not started here; that seat is another machine's`;

/** Who may approve the wake gate restarting a seat whose process is alive: `allow` (an explicit operator
 *  verb or `--restart`), or a question asked on a tty. Absent ⇒ nobody (daemons, web, scripts) ⇒ refuse. */
export type RestartConsent = "allow" | ((question: string) => Promise<boolean>);

/** `3h22m`, `14m`, `40s`, `2d` — how long a seat has been quiet. */
export function quietFor(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 120) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 48) return `${h}h${m % 60 ? `${m % 60}m` : ""}`;
  return `${Math.floor(h / 24)}d`;
}

/** Why the gate judges a running seat stuck, in a few words: `off the mesh, silent 3h22m`. */
export function stuckReason(row: PsRow, activeMs: number | undefined, now: number): string {
  const where = row.mesh === "absent" ? "never reached the mesh" : "off the mesh";
  return `${where}, ${activeMs === undefined ? "no transcript" : `silent ${quietFor(now - activeMs)}`}`;
}

export const restartQuestion = (name: string, reason: string): string => `${name} looks stuck (${reason}). restart it? [y/N] `;

export const restartRefusal = (name: string, space: string, reason: string): string =>
  `⚠ ${name} looks stuck (${reason}) — NOT restarted without your go: \`paw restart ${name}#${space}\``;

/** One line for a wake that found the agent but couldn't reach it on the mesh. Never `paw down`: that
 *  tears down the whole space's mesh + manager for one agent. */
export function unreachableHint(name: string, space: string, busy: boolean | undefined): string {
  return busy
    ? `paw: "${name}" is busy and off the mesh — wait for its turn to end (messages wait in its inbox), or \`paw restart ${name}#${space}\``
    : `paw: "${name}" isn't reachable on the mesh — \`paw restart ${name}#${space}\``;
}

/** The consent a CLI wake path passes the gate: `--restart` ⇒ allow; stdin+stderr on a tty ⇒ ask; else none. */
export function cliRestartConsent(restartFlag: boolean): RestartConsent | undefined {
  if (restartFlag) return "allow";
  if (!process.stdin.isTTY || !process.stderr.isTTY) return undefined;
  return async (question) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr });
    try {
      return /^y(es)?$/i.test((await rl.question(question)).trim());
    } finally {
      rl.close();
    }
  };
}

/** The warning a wake caller prints for a stuck seat. */
export function stuckWarning(name: string, stuck: string): string {
  return `${stuck}: paw open/log/restart ${name}`;
}

/** Evidence that `name` is running even though the manager's ps doesn't list it. */
export type UnmanagedAgent = { id?: string; pids: number[] };

/** Mesh processes running as `name` in `space` (by the COTAL_NAME/COTAL_SPACE cotal stamps into them)
 *  that hold `pin`. Only these count as "the agent itself" — a different name on the pin is a duplicate. */
function ownMeshHolders(space: string, name: string, pin: string | undefined): LiveSessionProc[] {
  if (!pin) return [];
  return liveSessionProcs(pin).filter((p) => {
    if (!p.mesh) return false;
    const id = meshIdentity(p.pid);
    return id.name === name && id.space === space;
  });
}

/**
 * Is `name` alive on the mesh although the manager doesn't list it? Two witnesses, either suffices:
 * the presence roster (live status, fresh heartbeat — not a `paw sleep` stand-in), or a mesh process
 * running as this name on its pinned session. cotal >=0.49 spares a stopped manager's agents and the
 * next manager does not adopt them, so after a manager restart this is the normal state of a working
 * agent — and paw used to try to start a second copy of it (`paw chat @evals`, 2026-10-05).
 */
export async function findUnmanagedAgent(space: string, name: string): Promise<UnmanagedAgent | undefined> {
  const file = personaFilePath(space, name);
  const pids = ownMeshHolders(space, name, existsSync(file) ? readResumeId(file) : undefined).map((p) => p.pid);
  const id = await presentPeerId(space, name);
  return id || pids.length ? { id, pids } : undefined;
}

/** `name`'s principal when it is live on the space's mesh, whoever hosts it. */
async function presentPeerId(space: string, name: string): Promise<string | undefined> {
  const roster = (await readMeshRoster(space, pawServer(space), (await humanEndpointAuth(space, "operator")).creds, new Set([name]))).get(name);
  return roster && presenceLive(roster, Date.now()) ? roster.id : undefined;
}

/** The note shown when paw talks to an agent the current manager doesn't manage. */
export function unmanagedNote(name: string): string {
  return `${name} is running but not managed by the current manager — talking to it directly; \`paw restart ${name}\` re-adopts it`;
}

function reuseUnmanagedAgent(space: string, name: string, live: UnmanagedAgent, say: (line: string) => void = (l) => console.error(process.stderr.isTTY ? `\x1b[2m${l}\x1b[22m` : l)): SpawnOutcome {
  say(unmanagedNote(name));
  healSleep(space, name, say);
  return { spawned: false, unmanaged: true, ...(live.id ? { id: live.id } : {}) };
}

/**
 * The refusal when another process holds `name`'s pinned session and paw won't start a second copy.
 * Plain words: what is running, why paw refuses, the one command that fixes it. Pure; check:addressing.
 */
export function twoWriterRefusal(o: {
  space: string;
  name: string;
  pin: string;
  cwd: string;
  holders: Array<{ pid: number; mesh: boolean; identity?: { name?: string; space?: string } }>;
  psNames: string[];
  /** paw itself just stopped this agent, so a holder running as `name` is the old copy still exiting. */
  justStopped?: boolean;
}): string {
  const pids = o.holders.map((h) => h.pid).join(", ");
  const why = `two copies writing one transcript can corrupt it, so paw won't start a second one.`;
  const standalone = o.holders.filter((h) => !h.mesh);
  if (standalone.length) {
    const sp = standalone.map((h) => h.pid).join(", ");
    return (
      `paw: can't start "${o.name}" — its session ${o.pin} is open in a standalone claude (pid ${sp}), not a mesh agent.\n` +
      `  ${why}\n` +
      `  fix: paw adopt "${o.cwd}" --resume ${o.pin} --force   (brings "${o.name}" up on the mesh, then closes pid ${sp})`
    );
  }
  const own = o.holders.filter((h) => h.identity?.name === o.name && h.identity?.space === o.space);
  if (own.length === o.holders.length && o.justStopped) {
    return (
      `paw: can't start "${o.name}" — the copy paw just stopped (pid ${pids}) still holds its session ${o.pin} ${Math.round(SESSION_RELEASE_MS / 1000)}s on.\n` +
      `  ${why}\n` +
      `  fix: kill ${pids}   (then retry)`
    );
  }
  // A real duplicate: another NAME running on this agent's session.
  const others = [...new Set(o.holders.map((h) => h.identity?.name).filter((n): n is string => !!n && n !== o.name))];
  const listed = others.filter((n) => o.psNames.includes(n));
  const what = others.length ? `another mesh agent, ${others.map((n) => `"${n}"`).join(", ")}` : "another mesh agent";
  return (
    `paw: can't start "${o.name}" — its session ${o.pin} is already open in ${what} (pid ${pids}).\n` +
    `  ${why}\n` +
    `  fix: ${listed.length ? `paw stop ${listed[0]}` : `kill ${pids}`}   (then retry)`
  );
}

/** How long a just-despawned process gets to release its session / name before paw gives up. */
export const SESSION_RELEASE_MS = 30_000;

/** How long one manager `spawn` call may take to answer (a claude cold-start can take a while). */
export const SPAWN_ACCEPT_MS = 60_000;

/** How long paw re-drives a spawn the manager refuses because the name is still reserved by the
 *  previous copy's retirement. cotal says retrying re-drives that teardown, so the retry IS the nudge;
 *  past this bound the teardown is failing, not slow, and paw stops and says so. */
export const RETIREMENT_RETRY_MS = 45_000;

/** The first and the largest wait between two retirement re-drives (see spawnPinned). */
export const RETIREMENT_STEP_MS = 500;
export const RETIREMENT_STEP_MAX_MS = 1_000;
/** The retirement window of the one re-drive (below): it runs after the manager logged the accepted
 *  uid's final teardown, so the name is already free; this only absorbs a teardown still settling. */
export const REDRIVE_RETIRE_MS = 10_000;
/** How long a spawn the manager refused because it is still reconciling its accepted goals at boot is tried again. */
export const BOOT_RECONCILE_WAIT_MS = 20_000;

/**
 * What the one re-drive of an accepted-then-retired spawn adds to a lock holder's time. Attempt 1's
 * readiness wait: the re-drive runs only while its budget never grew past {@link SPAWN_READY_MS}, and the
 * manager's retirement line can land anywhere in it (~23s for vercel, 2026-11-24), plus the witness
 * interval that read it. Then attempt 2's spawnPinned: {@link REDRIVE_RETIRE_MS} of retirement re-drive,
 * no held-name window (nothing ever held the name), and its spawn call. Attempt 2's own readiness wait
 * is the FIRST_SPAWN_READY_MS already in {@link SPAWN_LOCK_HOLD_MS}.
 */
export const RETIREMENT_REDRIVE_MS = SPAWN_READY_MS + SEAT_WITNESS_EVERY_MS + REDRIVE_RETIRE_MS + SPAWN_ACCEPT_MS;

/**
 * The longest a LEGITIMATE {@link ensureAgentSpawned} can hold `spawn.<name>.lock`, summed from the waits
 * it actually makes: the starting grace, the session-release wait, spawnPinned's held-name retry window,
 * up to two spawn calls (the untrusted-cwd retry), the readiness wait and the presence probe, plus slack
 * for the ps/despawn round-trips between them. Waiters wait this long and a live holder's lock is never
 * aged out sooner: with the generic 30s wait a wake gave up on a holder that was simply mid-boot ("timed
 * out acquiring lock spawn.evals.lock", sleep.log 2026-10-14), and with the 60s stale age a second
 * spawner could break a live holder's lock mid-spawn. A DEAD holder is still broken at once (pid stamp).
 */
export const SPAWN_LOCK_HOLD_MS =
  STARTING_GRACE_MS + SESSION_RELEASE_MS + SESSION_RELEASE_MS + RETIREMENT_RETRY_MS + 2 * SPAWN_ACCEPT_MS + FIRST_SPAWN_READY_MS + PRESENCE_PROBE_MS + 20_000 +
  RETIREMENT_REDRIVE_MS + BOOT_RECONCILE_WAIT_MS;

/** Lock timeouts for every holder of {@link spawnLockPath}. */
export const SPAWN_LOCK_OPTS: LockOpts = { maxWaitMs: SPAWN_LOCK_HOLD_MS, staleMs: SPAWN_LOCK_HOLD_MS };

/** The manager's refusal while it reconciles its accepted goals at boot — cotal's `unavailable`, `not-executed`, "retry
 *  shortly" (SPEC 13.6): nothing ran, so trying again is safe. Matched on cotal's own wording. */
export function isBootReconcileRefusal(error: string | undefined): boolean {
  return !!error && /still reconciling accepted goals at boot/.test(error);
}

/** The manager's refusal for a hard-pinned name that a live incarnation still holds. */
export function isNameHeldRefusal(error: string | undefined): boolean {
  return !!error && /hard-pinned/.test(error) && /already held by a live incarnation/.test(error);
}

/** The manager's refusal for a name its previous copy's retirement still reserves, read off cotal's
 *  structured lifecycle-blocked detail (never the rendered string). Only `remedy=retry` is retryable. */
export function isRetirementRefusal(r: ManagerReply): boolean {
  return !r.ok && r.blocked?.blockedOp === "retirement" && r.blocked.remedy === "retry";
}

type RestartedFrom = { status?: string; mesh?: string; quietMs?: number };

function humanAge(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 90) return `${s}s`;
  const m = Math.round(s / 60);
  return m < 120 ? `${m}m` : `${Math.round(m / 60)}h`;
}

/** The retirement teardown's own last failure, from cotal's `(last attempt: …)` clause. */
function lastRetireAttempt(error: string): string | undefined {
  return /\(last attempt: (.*)\)\. NEXT:/s.exec(error)?.[1];
}

/**
 * The operator-facing failure once the retirement re-drive is exhausted: what happened, why, one command.
 * `stopped` = paw stopped the agent on this path (so it is OFFLINE by paw's hand); cotal's raw text goes on
 * one dim line. A timing-out teardown names the broker link — blind retries won't clear that. Pure.
 */
export function retirementRefusal(o: { space: string; name: string; stopped?: RestartedFrom; waitedMs: number; error: string; opId?: string; tty?: boolean }): string {
  const { space, name, stopped } = o;
  const why = stopped
    ? stopped.status || stopped.mesh
      ? ` (${stopped.status === "exited" ? "process exited" : "process up"}, but ${stopped.mesh ?? "?"} on the mesh${stopped.quietMs !== undefined ? ` and quiet for ${humanAge(stopped.quietMs)}` : ""})`
      : ""
    : "";
  const head = stopped
    ? `paw: ${name} is offline — paw stopped it to restart it${why}, and cotal is still retiring the old copy, so the new start was refused.`
    : `paw: couldn't start ${name} — cotal is still retiring its previous copy, so the start was refused.`;
  const last = lastRetireAttempt(o.error);
  const timedOut = /time[d ]?out/i.test(last ?? o.error);
  const log = managerLogPath(space).replace(homedir(), "~");
  const cause = timedOut
    ? `cotal couldn't finish retiring it: the ${space} broker is timing out. fix the broker/manager link first (${log}); retrying won't help until then.`
    : `still not retired after ${humanAge(o.waitedMs)} of retries.`;
  const flag = space === resolveSpace() ? "" : ` --space ${space}`;
  const raw = `cotal: retirement${o.opId ? ` opId=${o.opId}` : ""}${last ? ` · last attempt: ${last}` : ""}`;
  const dim = (o.tty ?? process.stderr.isTTY === true) ? (t: string) => `\x1b[2m${t}\x1b[22m` : (t: string) => t;
  return `${head}\n  ${cause}\n  its session is kept. retry: paw start ${name}${flag}\n  ${dim(raw)}`;
}

/** Spawn with a hard-pinned name, retrying while a just-retired incarnation's presence lingers, and
 *  re-driving (bounded, backing off) while its retirement still reserves the name. */
async function spawnPinned(
  ctl: ManagerControl,
  args: Record<string, unknown>,
  name: string,
  retire: { retireMs: number; heldMs: number; retireStepMs?: number; onRetiring: () => void },
) {
  const deadline = Date.now() + retire.heldMs;
  const retireDeadline = Date.now() + retire.retireMs;
  // A retirement normally completes ~1-2s after the despawn (manager.log: refused, verify-evict, retired),
  // so the re-drive polls at a short step that grows only to RETIREMENT_STEP_MAX_MS. The old 1→8s doubling
  // left the name free for up to 8s before the next try, turning a ~2s restart into ~10s, and a slow
  // teardown into the whole 45s bound. Each refused try is also cotal's nudge (it re-drives the teardown).
  let step = retire.retireStepMs ?? RETIREMENT_STEP_MS;
  let told = false;
  // A manager just (re)started refuses every spawn until it has reconciled the goals it accepted before: a `paw restart
  // --full` whose transient faults slowed that reconcile revived 0/14 and exited 1 (chaos 4242 round 3b, B5).
  const reconcileDeadline = Date.now() + BOOT_RECONCILE_WAIT_MS;
  for (;;) {
    const reply = await ctl.spawn(args, SPAWN_ACCEPT_MS); // a claude cold-start can take a while
    if (!reply.ok && isBootReconcileRefusal(reply.error) && Date.now() < reconcileDeadline) {
      await sleep(Math.min(2000, Math.max(0, reconcileDeadline - Date.now())));
      continue;
    }
    if (isRetirementRefusal(reply)) {
      const left = retireDeadline - Date.now();
      if (left <= 0) return reply;
      if (!told) retire.onRetiring();
      told = true;
      await sleep(Math.min(step, left));
      step = Math.min(Math.round(step * 1.5), RETIREMENT_STEP_MAX_MS);
      continue;
    }
    if (reply.ok || !isNameHeldRefusal(reply.error) || Date.now() >= deadline) {
      if (!reply.ok && isNameHeldRefusal(reply.error)) {
        return { ...reply, error: `"${name}" is still held on the mesh ${Math.round(retire.heldMs / 1000)}s after it should have stopped — \`paw status\` / \`paw cotal ps\` for who holds it (${reply.error})` };
      }
      return reply;
    }
    await sleep(2000);
  }
}

/** Wait (bounded) until no live process holds `pin`. Returns quietly on timeout — the caller decides. */
async function waitForSessionRelease(pin: string, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (liveSessionProcs(pin).length && Date.now() < deadline) await sleep(1000);
}

/**
 * (Re)start the agent for `name` so a freshly-written persona (e.g. an adopted `resume:`) takes
 * effect: if one is already live, stop it first (the manager keys uniqueName off its agents map, which
 * `opStop` clears synchronously, so the respawn keeps the same name — no auto-numbering), then spawn.
 * The stop is the manager's `despawn` (a targeted, cross-agent terminal).
 */
export async function restartAgent(
  ctl: ManagerControl,
  opts: { space: string; name: string; cwd: string; model?: string; allowForeignWriter?: boolean; progress?: (line: string) => void },
): Promise<SpawnOutcome & { restarted: boolean }> {
  // Check what the respawn needs BEFORE stopping anything: a restart into a deleted worktree stopped
  // the agent and then could not start it (paw optimize, 2026-09-16).
  if (!existsSync(opts.cwd)) throw new Error(`paw: won't restart "${opts.name}" — its folder ${opts.cwd} no longer exists, so it could not come back`);
  await refuseOnPresenceLatch(opts.space, opts.name);
  // An operator's restart is the human the "needs a human" cap asks for: the automatic budget starts over.
  clearRestartHistory(opts.space, opts.name);
  const ps = await ctl.ps();
  if (!ps.ok) throw new Error(`paw: manager isn't answering (${ps.error ?? "no reply"})`);
  const live = ((ps.data as Array<{ name: string }>) ?? []).some((a) => a.name === opts.name);
  if (live) {
    opts.progress?.(`stopping ${opts.name}…`);
    const stopped = await ctl.despawn(opts.name);
    if (!stopped.ok) throw new Error(`paw: couldn't stop the running "${opts.name}" to re-adopt it (${stopped.error ?? "no reply"})`);
  }
  // Running OUTSIDE this manager (spared by a previous manager's stop): the manager can't despawn what
  // it never spawned, so stop its process directly, then start it under this manager — the re-adopt.
  const file = personaFilePath(opts.space, opts.name);
  const stray = live ? [] : ownMeshHolders(opts.space, opts.name, existsSync(file) ? readResumeId(file) : undefined).map((p) => p.pid);
  if (stray.length) {
    console.error(`paw: "${opts.name}" is running outside the manager (pid ${stray.join(", ")}) — stopping it to re-adopt it`);
    for (const pid of stray) {
      try {
        process.kill(pid, "SIGTERM");
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== "ESRCH") throw new Error(`paw: couldn't stop "${opts.name}" (pid ${pid}): ${(e as Error).message}`);
      }
    }
  }
  const r = await ensureAgentSpawned(ctl, { ...opts, reuseUnmanaged: false, restartLive: "allow" });
  return { ...r, restarted: live || stray.length > 0 };
}

/** Stop the agent named `name` if it's live (the manager's `despawn`). No-op if it isn't running.
 *  Returns whether a live agent was stopped. Used to retire an agent under an old name when adopt
 *  renames it. */
export async function stopAgent(ctl: ManagerControl, name: string): Promise<boolean> {
  // stop / rm / rename all come through here. A sleeping agent must not be resurrected by a later DM
  // (a removed one would come back pinless, a renamed one under its old name), so its sleep state goes.
  if (clearSleep(ctl.space, name)) sleepLog(ctl.space, `cleared sleep state for ${name} (stopped/removed/renamed) — a DM no longer wakes it`);
  const ps = await ctl.ps();
  if (!ps.ok) return false;
  const live = ((ps.data as Array<{ name: string }>) ?? []).some((a) => a.name === name);
  if (!live) return false;
  return (await ctl.despawn(name)).ok;
}

/** Poll the endpoint's roster until a present peer named `name` appears, returning its mesh id, or
 *  undefined on timeout. Used to address an already-running agent (its id isn't in `ps`, only the
 *  roster). Case-insensitive, mirroring cotal's own name resolution. */
/** The id of a live-status presence of `name` — the NEWEST one: a seat killed a moment ago still reads live until cotal
 *  ages it out, beside its successor. */
export async function waitForPeerId(ep: Pick<CotalEndpoint, "getRoster">, name: string, timeoutMs: number, signal?: AbortSignal): Promise<string | undefined> {
  const want = name.toLowerCase();
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const peer = ep
      .getRoster()
      .filter((p) => p.card.name.toLowerCase() === want && presenceIsLive(p.status))
      .sort((a, b) => b.ts - a.ts)[0];
    if (peer) return peer.card.id;
    if (Date.now() >= deadline || signal?.aborted) return undefined;
    await sleep(200);
  }
}

/** Poll the MANAGER's ps until `name`'s row reports a CONNECTED mesh link (idle/working/waiting), or
 *  false on timeout. Unlike {@link waitForPeerId} (which reads the endpoint's presence roster), this
 *  asks the MANAGER instead of a roster, which is what makes it usable from a control-only caller (a
 *  {@link ManagerControl} has no roster at all). adopt's make-before-break takeover confirms the new
 *  agent is actually on the mesh THIS way before killing the old claude — "absent" (mid-start) does
 *  NOT count as connected. */
/** The readiness wait's witnesses, defaults filled in (see {@link SeatWitness}). The roster read is
 *  bounded: an unreadable roster is "unknown" (undefined), never "not on the mesh". */
export function seatWitness(space: string, name: string, over: Partial<SeatWitness> = {}): SeatWitness {
  return {
    pids: over.pids ?? ((uid) => seatPids({ space, name, uid })),
    alive: over.alive ?? pidAlive,
    retired: over.retired ?? ((uid, from) => seatRetirement(managerLogPath(space), name, uid, from)),
    reaped: over.reaped ?? ((uid, from) => seatReaped(managerLogPath(space), name, uid, from)),
    onMesh:
      over.onMesh ??
      (async (id) => {
        const read = (async () => {
          const m = await readMeshRoster(space, pawServer(space), (await humanEndpointAuth(space, "operator")).creds, new Set([name]));
          const e = m.get(name);
          return !!e && e.id === id && presenceLive(e, Date.now());
        })();
        return Promise.race([read, sleep(8000).then(() => undefined)]).catch(() => undefined);
      }),
  };
}

export async function waitForMeshLive(
  ctl: ManagerControl,
  name: string,
  timeoutMs: number,
  onPoll?: () => void,
): Promise<boolean> {
  const connected = new Set(["idle", "working", "waiting"]);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    onPoll?.();
    const ps: ManagerReply = await ctl.ps().catch(() => ({ ok: false }) as ManagerReply);
    if (ps.ok) {
      const row = ((ps.data as PsRow[]) ?? []).find((r) => r.name === name);
      if (row && row.mesh !== undefined && connected.has(row.mesh)) return true;
    }
    if (Date.now() >= deadline) return false;
    await sleep(500);
  }
}

/**
 * What paw does while a just-spawned claude boots, once per readiness poll — and what it can say if
 * the boot never completes.
 *
 * (a) TRUST, any runtime. paw pre-trusted the folder before the spawn, but claude rewrites
 *     its .claude.json without paw's lock, and a claude booting just before this one erased the fresh
 *     entry (3 of 5 isolated runs, 2026-10-03): the new claude then met its trust dialog. So the
 *     entry is re-checked every poll and re-written when it's gone — that saves every boot that
 *     hasn't READ the file yet, under pty too, where nothing can type into the terminal.
 * (b) PROMPTS, tmux only, READ and never typed at (readStartupPrompt): a plugin-channel launch carries no
 *     trust replies (they went with the dev channel), so a trust dialog on screen is a lost pre-trust race
 *     that ends at cotal's startup bound. (The original blind Enter picked its default "No, exit" and the
 *     agent quit.)
 * (c) `cause()` names what was seen, for the readiness timeout: an erased trust entry, a prompt
 *     cotal's runtime did not clear, or an unrecognised prompt (its last lines).
 *
 * `deps` exist for check:trust (a private tmux server, a fixed runtime, a captured log).
 */
export function startupWatch(
  space: string,
  name: string,
  cwd: string,
  agentType: string | undefined,
  deps: { runtime?: string; tmuxEnv?: NodeJS.ProcessEnv; log?: (line: string) => void } = {},
): { poll: () => void; cause: () => string; stuck: () => boolean } {
  const log = deps.log ?? ((line: string) => console.error(line));
  // Only Claude Code reads its .claude.json folder trust: codex/opencode seats get no entry written.
  const folder = isClaudeHarness(agentType) ? pawTrustedFolder(cwd) : undefined;
  let erased = 0;
  let last: StartupScreen | undefined;
  let lastText = "";
  const logged = new Set<string>();
  const once = (key: string, line: string) => {
    if (logged.has(key)) return;
    logged.add(key);
    log(line);
  };
  const tail = (t: string) => t.split("\n").map((l) => l.trim()).filter(Boolean).slice(-4).join(" ⏎ ").slice(0, 300);
  return {
    poll: () => {
      try {
        if (folder && !isFolderTrusted(folder)) {
          erased++;
          pretrustFolder(folder);
          once("erased", `paw: "${name}": ${claudeDirs().userJson} had lost the trust entry for ${folder} or its repo root (a concurrent claude rewrite) — re-wrote it`);
        }
        if ((deps.runtime ?? readSeatRuntime(personaFilePath(space, name)) ?? readRuntimeMarker(space)) !== "tmux") return;
        const seen = readStartupPrompt(space, name, deps.tmuxEnv ?? defaultTmuxEnv(process.env));
        if (!seen) return;
        last = seen.screen;
        lastText = seen.text;
        if (seen.screen.kind === "trust")
          once("trust", `paw: "${name}": claude showed its folder-trust dialog for ${cwd} — a concurrent claude rewrite erased paw's pre-trust; nothing answers it, the seat ends at cotal's startup bound`);
        else if (seen.screen.kind === "other" && seen.screen.prompt) once(`other:${tail(seen.text)}`, `paw: "${name}": unrecognised prompt, sent nothing — «${tail(seen.text)}»`);
      } catch (e) {
        once("err", `paw: "${name}": startup watch failed (${(e as Error).message}) — carrying on`);
      }
    },
    cause: () => {
      const bits: string[] = [];
      if (erased) bits.push(`its ${claudeDirs().userJson} trust entry was erased ${erased}× during the boot (a concurrent claude rewrite; paw re-wrote it)`);
      if (last?.kind === "trust") bits.push(`it was still at claude's folder-trust dialog (paw's pre-trust was erased by a concurrent claude rewrite; start it again)`);
      else if (last?.kind === "other" && last.prompt) bits.push(`it is waiting at an unrecognised prompt: «${tail(lastText)}»`);
      return bits.length ? ` — ${bits.join("; ")}` : "";
    },
    /** Parked at a prompt the last poll saw — a human (or cotal's runtime) has to act; waiting won't help. */
    stuck: () => last?.kind === "trust" || (last?.kind === "other" && !!last.prompt),
  };
}

/**
 * Retry `ep.start()` on a transient JetStream boot race — a fresh/just-reconnected space's DM
 * durable can briefly 404 between create and bind (a `consumers.get` racing the `consumers.add`
 * cotal's own open-mode self-create does under the hood), surfacing as `paw chat`/`paw bind` dying
 * right at startup with "consumer not found" on an otherwise-healthy mesh. Mirrors dm.ts's
 * `unicastResilient` (same transient-match + bounded-backoff shape). Retrying on the SAME endpoint
 * instance is safe: `connectAndBind()` (what `start()` calls) opens with `clearConnectionScoped()`,
 * so a re-call tears down and rebuilds cleanly — the identical mechanism `superviseConnection`'s
 * own auto-rebuild-on-drop already relies on. A non-transient failure (bad creds, unreachable
 * server) still throws immediately — never masked behind a retry loop.
 */
export async function startResilient(ep: CotalEndpoint): Promise<void> {
  const transient = (m: string) => /consumer not found|no stream|stream not found|jetstream is not enabled|no responders|timeout|503/i.test(m);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      await ep.start();
      return;
    } catch (e) {
      lastErr = e;
      if (!transient((e as Error).message)) throw e;
      await sleep(800);
    }
  }
  throw lastErr;
}
