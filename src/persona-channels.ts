/**
 * Persona `claudeArgs:` from before the plugin channel. An agent that once needed a second channel was given
 * `--dangerously-load-development-channels server:cotal <more refs>` in its claudeArgs; every launch now refuses
 * that flag (src/plugin-launch.ts assertPluginChannelOnly), so such an agent would stop starting at the release.
 *
 * - The flag naming only `server:cotal` is redundant with the plugin channel: paw drops it itself, idempotently,
 *   under the space's persona lock, from every persona file a space keeps (src/persona-cwd.ts spacePersonaFiles).
 * - A flag naming any other channel (team2027's 2027-intern: `server:artil-messages`) has no supported path —
 *   a dev channel needs a person at its prompt and the organization's allowedChannelPlugins admit no such plugin.
 *   paw never guesses its replacement: the file stays as it is and is named on every run, by `paw doctor`
 *   (`personas.channels`) and by the spawn refusal. artil's wake is the mailbox's artil relay (src/artil-relay.ts).
 *
 * Core-free: bin/paw.ts runs this before its fast path.
 */
import { readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { COTAL_PLUGIN_CHANNEL, LEGACY_DEV_CHANNELS_FLAG } from "./cotal-plugin.ts";
import { withFileLock } from "./lock.ts";
import { isKeyLine, personaLockPath, spaceDirs, spacePersonaFiles } from "./persona-cwd.ts";

const KEY = "claudeArgs";
const COTAL_DEV_REF = "server:cotal";
const isChannelRef = (a: string): boolean => /^(server|plugin):/.test(a);

/** What a persona's claudeArgs carry that no launch accepts any more. Empty = launchable. */
export interface ChannelFindings {
  /** the dev-channel flag naming only server:cotal: paw drops it */
  redundant: boolean;
  /** channel refs other than the plugin's, from the dev flag or `--channels`: refused, never guessed */
  foreign: string[];
  /** other flags that cut the seat off its plugin channel */
  flags: string[];
}

function claudeArgsLine(text: string): { lines: string[]; at: number; args: string[]; head: string } | undefined {
  const fm = text.match(/^(---\r?\n)([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fm) return undefined;
  const lines = fm[2]!.split("\n");
  const at = lines.findIndex((l) => isKeyLine(l, KEY));
  if (at === -1) return undefined;
  const parsed: unknown = JSON.parse(lines[at]!.slice(KEY.length + 1).trim());
  if (!Array.isArray(parsed) || parsed.some((a) => typeof a !== "string")) throw new Error(`${KEY} is not a JSON array of strings`);
  return { lines, at, args: parsed as string[], head: fm[1]! };
}

/** Each dev-flag run in args: its index and the channel refs that follow it. */
function devRuns(args: string[]): Array<{ at: number; refs: string[] }> {
  return args.flatMap((a, i) => {
    if (a !== LEGACY_DEV_CHANNELS_FLAG) return [];
    const refs: string[] = [];
    for (let j = i + 1; j < args.length && isChannelRef(args[j]!); j++) refs.push(args[j]!);
    return [{ at: i, refs }];
  });
}

/** The persona's claudeArgs findings. Throws on a claudeArgs line paw can't read. */
export function channelFindings(text: string, where: string): ChannelFindings {
  let line;
  try {
    line = claudeArgsLine(text);
  } catch (e) {
    throw new Error(`paw: ${where}: ${(e as Error).message}`);
  }
  const args = line?.args ?? [];
  const runs = devRuns(args);
  const channels = args.flatMap((a, i) => (a === "--channels" ? [args[i + 1] ?? "(none)"] : []));
  return {
    redundant: runs.some((r) => r.refs.length === 1 && r.refs[0] === COTAL_DEV_REF),
    foreign: [...runs.flatMap((r) => r.refs.filter((x) => x !== COTAL_DEV_REF)), ...channels.filter((c) => c !== COTAL_PLUGIN_CHANNEL)],
    flags: [...runs.filter((r) => r.refs.length === 0).map(() => LEGACY_DEV_CHANNELS_FLAG), ...(args.includes("--strict-mcp-config") ? ["--strict-mcp-config"] : [])],
  };
}

/** The refusal a persona with findings gets, at spawn and in doctor. */
export function channelRefusal(f: ChannelFindings, where: string): string | undefined {
  const parts = [
    ...(f.foreign.length ? [`channel ${f.foreign.join(", ")} — drop the whole \`${LEGACY_DEV_CHANNELS_FLAG} …\`/\`--channels …\` run (a seat's only channel is ${COTAL_PLUGIN_CHANNEL}: a dev channel needs a person at its prompt and the organization admits no such plugin — artil's wake is the mailbox's artil relay: \`artil link\` + \`artil listen on --client hermes\` in the agent's folder)`] : []),
    ...f.flags.map((x) => `${x} (it cuts the seat off its plugin channel)`),
  ];
  return parts.length ? `paw: ${where}'s claudeArgs carry ${parts.join("; ")} — edit claudeArgs (and drop any --mcp-config server only that channel used)` : undefined;
}

/** The persona text with every dev-channel flag naming only server:cotal removed; unchanged when there is none. */
export function dropRedundantDevChannel(text: string): string {
  const line = claudeArgsLine(text);
  if (!line) return text;
  const drop = new Set(devRuns(line.args).filter((r) => r.refs.length === 1 && r.refs[0] === COTAL_DEV_REF).flatMap((r) => [r.at, r.at + 1]));
  if (!drop.size) return text;
  const args = line.args.filter((_, i) => !drop.has(i));
  const lines = [...line.lines];
  const eol = lines[line.at]!.endsWith("\r") ? "\r" : "";
  if (args.length) lines[line.at] = `${KEY}: ${JSON.stringify(args)}${eol}`;
  else lines.splice(line.at, 1);
  return line.head + lines.join("\n") + text.slice(line.head.length + line.lines.join("\n").length);
}

function rewrite(path: string): boolean {
  const before = readFileSync(path, "utf8");
  const after = dropRedundantDevChannel(before);
  if (after === before) return false;
  const tmp = `${path}.pawchannels-${process.pid}.tmp`;
  writeFileSync(tmp, after, { mode: statSync(path).mode & 0o777 });
  if (readFileSync(path, "utf8") !== before) {
    unlinkSync(tmp);
    throw new Error(`paw: ${path} changed while its ${LEGACY_DEV_CHANNELS_FLAG} was being dropped — run paw again`);
  }
  renameSync(tmp, path);
  return true;
}

export interface ChannelPass {
  migrated: string[];
  /** one refusal per persona left as it is, naming the file */
  refused: string[];
}

/** Drop the redundant dev-channel flag from every space's personas (or just `only`), and name every one still refused. */
export function migratePersonaChannels(pawHome: string, opts: { only?: string } = {}): ChannelPass {
  const pass: ChannelPass = { migrated: [], refused: [] };
  for (const [space, dir] of spaceDirs(pawHome)) {
    if (opts.only !== undefined && space !== opts.only) continue;
    const files = spacePersonaFiles(dir).filter((f) => /"(--dangerously-load-development-channels|--channels|--strict-mcp-config)"/.test(readFileSync(f, "utf8")));
    if (!files.length) continue;
    withFileLock(personaLockPath(dir), () => {
      for (const f of files) {
        try {
          if (rewrite(f)) pass.migrated.push(f);
          const refusal = channelRefusal(channelFindings(readFileSync(f, "utf8"), f), f);
          if (refusal) pass.refused.push(refusal);
        } catch (e) {
          pass.refused.push((e as Error).message);
        }
      }
    });
  }
  return pass;
}

export function reportPersonaChannels(pass: ChannelPass, write: (line: string) => void): void {
  if (pass.migrated.length) write(`paw: dropped \`${LEGACY_DEV_CHANNELS_FLAG} ${COTAL_DEV_REF}\` from ${pass.migrated.length} persona(s)' claudeArgs (the plugin channel replaces it): ${pass.migrated.join(", ")}`);
  for (const r of pass.refused) write(`${r} (paw refuses this agent alone until then)`);
}
