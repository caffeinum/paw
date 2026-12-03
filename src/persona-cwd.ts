/**
 * The persona key that holds an agent's folder: `pawCwd:`. It was `cwd:` until cotal 0.192, which refuses
 * `cwd:` (and `worktree:`) in an agent file — "the working directory comes from the spawn request" — but
 * still keeps any unmodelled flat scalar in `AgentDef.meta`, as it does `teleportedCwd:`.
 *
 * Existing personas are rewritten once, by paw itself, at every composition root's start (bin/paw.ts,
 * bin/cotald.ts supervise): idempotent, every other byte kept. A file that carries both keys with
 * different values is ambiguous and refused, never guessed. After that a `cwd:` line is an older paw's
 * write, and readCwd (src/session.ts) fails loud on it.
 */
import { existsSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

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

/** Migrate one persona file in place (atomically, mode kept). True when it was rewritten. */
export function migratePersonaCwdFile(path: string): boolean {
  const before = readFileSync(path, "utf8");
  const after = migratePersonaCwdText(before, path);
  if (after === before) return false;
  const tmp = `${path}.pawcwd-${process.pid}.tmp`;
  writeFileSync(tmp, after, { mode: statSync(path).mode & 0o777 });
  if (readFileSync(path, "utf8") !== before) {
    unlinkSync(tmp);
    throw new Error(`paw: ${path} changed while its \`${LEGACY_CWD_KEY}:\` was being migrated — run paw again`);
  }
  renameSync(tmp, path);
  return true;
}

const mdIn = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith(".md")).map((e) => join(dir, e.name)) : [];

const subdirs = (dir: string): string[] =>
  existsSync(dir) ? readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => join(dir, e.name)) : [];

/** Directories under `spaces/<s>/moved-to-<t>/` that hold move backups' own data, never a persona. */
const MOVE_DATA_DIRS = new Set(["kit", "restarts", "unstick", "unstick-tool"]);

/**
 * Every persona file paw keeps under `<pawHome>/spaces/*`: live ones (`personas/`), archived ones
 * (`personas/archived/`), ones a teleport --force set aside (`personas/replaced-by-teleport/`) and the
 * source copies `paw move` left (`moved-to-<t>/`, `moved-to-<t>/<stamp>/`). All of them come back
 * through unarchive, restore or a move back, so all of them are migrated.
 */
export function personaFiles(pawHome: string): string[] {
  return subdirs(join(pawHome, "spaces")).flatMap((space) => {
    const personas = join(space, "personas");
    const moved = subdirs(space).filter((d) => basename(d).startsWith("moved-to-"));
    return [
      ...mdIn(personas),
      ...mdIn(join(personas, "archived")),
      ...mdIn(join(personas, "replaced-by-teleport")),
      ...moved.flatMap((d) => [...mdIn(d), ...subdirs(d).filter((s) => !MOVE_DATA_DIRS.has(basename(s))).flatMap(mdIn)]),
    ];
  });
}

/** The one line a composition root prints after rewriting `files`. */
export function migrationLine(files: string[]): string {
  return `paw: moved ${files.length} persona(s) from \`${LEGACY_CWD_KEY}:\` to \`${PERSONA_CWD_KEY}:\` (cotal 0.192 refuses \`${LEGACY_CWD_KEY}:\`): ${files.join(", ")}`;
}

/**
 * Rewrite every persona under `pawHome` from `cwd:` to `pawCwd:`. Migrates all the files it can, then
 * throws once naming every one it refused. Returns the files it rewrote.
 */
export function migrateLegacyPersonaCwd(pawHome: string): string[] {
  const done: string[] = [];
  const refused: string[] = [];
  for (const file of personaFiles(pawHome)) {
    try {
      if (migratePersonaCwdFile(file)) done.push(file);
    } catch (e) {
      refused.push((e as Error).message);
    }
  }
  if (refused.length) throw new Error(`paw: ${refused.length} persona(s) could not move from \`${LEGACY_CWD_KEY}:\` to \`${PERSONA_CWD_KEY}:\`:\n  ${refused.join("\n  ")}`);
  return done;
}
