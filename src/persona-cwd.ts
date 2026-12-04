/**
 * The persona key that holds an agent's folder: `pawCwd:`. It was `cwd:` until cotal 0.192, which refuses
 * `cwd:` (and `worktree:`) in an agent file — "the working directory comes from the spawn request" — but
 * still keeps any unmodelled flat scalar in `AgentDef.meta`, as it does `teleportedCwd:`.
 *
 * Existing personas are rewritten once, by paw itself, but only once no daemon from a pre-pawCwd paw
 * still reads that space (src/persona-cwd-gate.ts): idempotent, every other byte kept, one space at a
 * time under its persona lock. A file that carries both keys with different values is ambiguous and
 * refused, never guessed; it stays as it is, named on every run, and readCwd (src/session.ts) fails loud
 * on it — and on any `cwd:` an older paw writes later — for that one agent.
 */
import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { withFileLock } from "./lock.ts";

export const PERSONA_CWD_KEY = "pawCwd";
export const LEGACY_CWD_KEY = "cwd";

/** Does this frontmatter line set `key` at the top level? */
export const isKeyLine = (line: string, key: string): boolean => line.startsWith(`${key}:`);

const scalarOf = (line: string): string => line.slice(line.indexOf(":") + 1).trim().replace(/^["']|["']$/g, "");

/**
 * The persona text with its top-level `cwd:` line renamed to `pawCwd:` (or dropped, when `pawCwd:` already
 * holds the same folder). Returns the text unchanged when there is nothing to migrate. Only the key name
 * changes: the value, the line ending, every other line and the body stay byte-for-byte. Throws on an
 * ambiguous file (two `cwd:` lines, two `pawCwd:` lines, or both keys naming different folders).
 */
export function migratePersonaCwdText(text: string, where: string): string {
  if (/^---\r?\n---(?:\r?\n|$)/.test(text)) return text;
  const fm = text.match(/^(---\r?\n)([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fm) return text;
  const lines = fm[2].split("\n");
  const legacy = lines.flatMap((l, i) => (isKeyLine(l, LEGACY_CWD_KEY) ? [i] : []));
  if (!legacy.length) return text;
  const current = lines.filter((l) => isKeyLine(l, PERSONA_CWD_KEY));
  if (legacy.length > 1) throw new Error(`paw: ${where} has ${legacy.length} \`${LEGACY_CWD_KEY}:\` lines — keep the one folder it runs in and rename it to \`${PERSONA_CWD_KEY}:\``);
  if (current.length > 1) throw new Error(`paw: ${where} has ${current.length} \`${PERSONA_CWD_KEY}:\` lines — keep one`);
  const at = legacy[0]!;
  const was = scalarOf(lines[at]!);
  if (current.length) {
    const now = scalarOf(current[0]!);
    if (now !== was)
      throw new Error(`paw: ${where} has both \`${LEGACY_CWD_KEY}: ${was}\` and \`${PERSONA_CWD_KEY}: ${now}\` — two folders for one agent; delete the wrong line by hand`);
    lines.splice(at, 1);
  } else {
    lines[at] = PERSONA_CWD_KEY + lines[at]!.slice(LEGACY_CWD_KEY.length);
  }
  const head = lines.join("\n");
  return fm[1] + head + text.slice(fm[1].length + fm[2].length);
}

/** Does this persona's frontmatter still carry a top-level legacy `cwd:` line? */
export function hasLegacyCwd(text: string): boolean {
  const fm = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  return !!fm && fm[1].split("\n").some((l) => isKeyLine(l, LEGACY_CWD_KEY));
}

const MIGRATE_TRIES = 3;

/**
 * Migrate one persona file in place (atomically, mode kept). True when it was rewritten. A file that
 * changed under us is migrated again from its fresh text — a concurrent migrator's result is simply
 * done — and refused only after {@link MIGRATE_TRIES} rounds of writes racing this one.
 */
export function migratePersonaCwdFile(path: string): boolean {
  let before = readFileSync(path, "utf8");
  for (let tries = 1; ; tries++) {
    const after = migratePersonaCwdText(before, path);
    if (after === before) return false;
    const tmp = `${path}.pawcwd-${process.pid}.tmp`;
    writeFileSync(tmp, after, { mode: statSync(path).mode & 0o777 });
    const now = readFileSync(path, "utf8");
    if (now === before) {
      renameSync(tmp, path);
      return true;
    }
    unlinkSync(tmp);
    if (tries === MIGRATE_TRIES) throw new Error(`paw: ${path} kept changing while its \`${LEGACY_CWD_KEY}:\` was being migrated (${tries} tries) — run paw again`);
    before = now;
  }
}

const mdIn = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => join(dir, e.name)) : [];

const subdirs = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)) : [];

/** Directories under `spaces/<s>/moved-to-<t>/` that hold move backups' own data, never a persona. */
const MOVE_DATA_DIRS = new Set(["kit", "restarts", "unstick", "unstick-tool"]);

/** Every space dir under `<pawHome>/spaces`, by name. */
export function spaceDirs(pawHome: string): Map<string, string> {
  return new Map(subdirs(join(pawHome, "spaces")).map((d) => [basename(d), d]));
}

/**
 * Every persona file one space dir keeps: live ones (`personas/`), archived ones (`personas/archived/`),
 * ones a teleport --force set aside (`personas/replaced-by-teleport/`) and the source copies `paw move`
 * left (`moved-to-<t>/`, `moved-to-<t>/<stamp>/`). All of them come back through unarchive, restore or a
 * move back, so all of them are migrated.
 */
export function spacePersonaFiles(space: string): string[] {
  const personas = join(space, "personas");
  const moved = subdirs(space).filter((d) => basename(d).startsWith("moved-to-"));
  return [
    ...mdIn(personas),
    ...mdIn(join(personas, "archived")),
    ...mdIn(join(personas, "replaced-by-teleport")),
    ...moved.flatMap((d) => [...mdIn(d), ...subdirs(d).filter((s) => !MOVE_DATA_DIRS.has(basename(s))).flatMap(mdIn)]),
  ];
}

/** Every persona file under `<pawHome>/spaces/*`. */
export function personaFiles(pawHome: string): string[] {
  return [...spaceDirs(pawHome).values()].flatMap(spacePersonaFiles);
}

/** The space's persona-write lock: the migration pass and setPersonaKeys hold it, so neither overwrites the other. */
export function personaLockPath(space: string): string {
  return join(space, "personas.lock");
}

/** The space's persona files that still carry a legacy `cwd:` line. Read-only. */
export function legacyCwdFiles(space: string): string[] {
  return spacePersonaFiles(space).filter((f) => hasLegacyCwd(readFileSync(f, "utf8")));
}

export interface SpaceMigration {
  migrated: string[];
  /** One message per file left as it is (ambiguous, or racing writes), naming the file. */
  refused: string[];
}

/** Rewrite one space dir's personas from `cwd:` to `pawCwd:` under its persona lock. Never throws for one file. */
export function migrateSpacePersonaCwd(space: string): SpaceMigration {
  return withFileLock(personaLockPath(space), () => {
    const out: SpaceMigration = { migrated: [], refused: [] };
    for (const file of legacyCwdFiles(space)) {
      try {
        if (migratePersonaCwdFile(file)) out.migrated.push(file);
      } catch (e) {
        out.refused.push((e as Error).message);
      }
    }
    return out;
  });
}

/** The one line a composition root prints after rewriting `files`. */
export function migrationLine(files: string[]): string {
  return `paw: moved ${files.length} persona(s) from \`${LEGACY_CWD_KEY}:\` to \`${PERSONA_CWD_KEY}:\` (cotal 0.192 refuses \`${LEGACY_CWD_KEY}:\`): ${files.join(", ")}`;
}
