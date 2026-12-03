/**
 * Hermetic checks for the persona folder key move `cwd:` → `pawCwd:` (src/persona-cwd.ts). No broker.
 *
 *  - text: only the key name changes (value, CRLF, other lines, body byte-for-byte); idempotent; both keys
 *    with one folder collapse to `pawCwd:`; both keys with two folders, two `cwd:` lines or two `pawCwd:`
 *    lines are refused; a body or an indented `cwd:` is never touched;
 *  - tree: live, archived, replaced-by-teleport and moved-to-* personas are migrated, a moved kit dir is not;
 *    every file it can migrate is migrated before it throws once naming every refused one;
 *  - readCwd: reads `pawCwd:`, fails loud on a leftover `cwd:`;
 *  - the composition roots: `paw` migrates before any verb runs.
 *
 * `PAW_PERSONA_CWD_FROM=<a spaces dir>` also runs the tree migration over a COPY of it (never the original)
 * and checks every file against its original line by line.
 */
import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const home = realpathSync(mkdtempSync(join(tmpdir(), "paw-persona-cwd-")));
process.env.PAW_HOME = home;

const M = await import("../src/persona-cwd.ts");
const { readCwd } = await import("../src/session.ts");

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const throws = (fn: () => unknown, re: RegExp): boolean => {
  try {
    fn();
    return false;
  } catch (e) {
    return re.test((e as Error).message);
  }
};
const mig = (t: string) => M.migratePersonaCwdText(t, "t.md");

// ── text ─────────────────────────────────────────────────────────────────────────────────────────
const plain = "---\nname: a\ncwd: /w/a  \nresume: 1\nclaudeArgs: [\"--model\",\"opus\"]\n---\nbody\ncwd: /body/stays\n";
ok("cwd: → pawCwd:, value and trailing bytes kept", mig(plain) === plain.replace("\ncwd: /w/a  \n", "\npawCwd: /w/a  \n"));
ok("idempotent", mig(mig(plain)) === mig(plain));
ok("a body `cwd:` line is never touched", mig(plain).endsWith("body\ncwd: /body/stays\n"));
const crlf = "---\r\nname: a\r\ncwd: /w/a\r\nresume: 1\r\n---\r\nbody\r\n";
ok("CRLF kept", mig(crlf) === "---\r\nname: a\r\npawCwd: /w/a\r\nresume: 1\r\n---\r\nbody\r\n");
const quoted = '---\nname: a\ncwd: "/w/a b"\n---\n';
ok("a quoted value is kept as written", mig(quoted) === '---\nname: a\npawCwd: "/w/a b"\n---\n');
const nested = "---\nname: a\nlaunchOptions:\n  cwd: /n\npawCwd: /w\n---\n";
ok("an indented `cwd:` (a nested map's) is not the persona key", mig(nested) === nested);
ok("no frontmatter → unchanged", mig("just text\ncwd: /x\n") === "just text\ncwd: /x\n");
ok("empty frontmatter → unchanged", mig("---\n---\ncwd: /x\n") === "---\n---\ncwd: /x\n");
ok("no cwd: → same string", mig("---\nname: a\npawCwd: /w\n---\nb\n") === "---\nname: a\npawCwd: /w\n---\nb\n");
ok("cwd: as the last frontmatter line", mig("---\nname: a\ncwd: /w\n---\n") === "---\nname: a\npawCwd: /w\n---\n");
ok("cwd: as the only line, no trailing newline", mig("---\ncwd: /w\n---") === "---\npawCwd: /w\n---");
ok("both keys, one folder → the legacy line is dropped", mig("---\nname: a\ncwd: /w\npawCwd: '/w'\nx: 1\n---\nb\n") === "---\nname: a\npawCwd: '/w'\nx: 1\n---\nb\n");
ok("both keys, two folders → refused naming both", throws(() => mig("---\ncwd: /a\npawCwd: /b\n---\n"), /t\.md has both `cwd: \/a` and `pawCwd: \/b`/));
ok("two cwd: lines → refused", throws(() => mig("---\ncwd: /a\ncwd: /a\n---\n"), /2 `cwd:` lines/));
ok("two pawCwd: lines → refused", throws(() => mig("---\ncwd: /a\npawCwd: /a\npawCwd: /a\n---\n"), /2 `pawCwd:` lines/));

// ── tree ─────────────────────────────────────────────────────────────────────────────────────────
const put = (rel: string, text: string): string => {
  const p = join(home, "spaces", rel);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, text, { mode: 0o640 });
  return p;
};
const legacy = (n: string) => `---\nname: ${n}\ncwd: /w/${n}\n---\nYou are ${n}.\n`;
const files = {
  live: put("s1/personas/live.md", legacy("live")),
  archived: put("s1/personas/archived/old.20261101.md", legacy("old")),
  replaced: put("s1/personas/replaced-by-teleport/r.20261102.md", legacy("r")),
  moved: put("s2/moved-to-s1/m.md", legacy("m")),
  stamped: put("s2/moved-to-s1/20261103/m.md", legacy("m")),
  done: put("s3/personas/done.md", "---\nname: done\npawCwd: /w/done\n---\n"),
};
const kitSystem = put("s2/moved-to-s1/kit/m/system.md", legacy("kit"));
const kitStamped = put("s2/moved-to-s1/kit/system.md", legacy("kit"));
const listed = M.personaFiles(home).sort();
ok("personaFiles: every persona dir, never a moved kit dir", listed.join() === Object.values(files).sort().join(), listed.map((f) => relative(home, f)).join(", "));
const first = M.migrateLegacyPersonaCwd(home).sort();
ok("migrate: rewrites exactly the legacy ones", first.join() === [files.live, files.archived, files.replaced, files.moved, files.stamped].sort().join());
ok("migrate: content", readFileSync(files.archived, "utf8") === "---\nname: old\npawCwd: /w/old\n---\nYou are old.\n");
ok("migrate: mode kept", (spawnSync("stat", ["-f", "%Lp", files.live], { encoding: "utf8" }).stdout.trim() || "") === "640");
ok("migrate: kit dir untouched", readFileSync(kitSystem, "utf8") === legacy("kit") && readFileSync(kitStamped, "utf8") === legacy("kit"));
ok("migrate: second run rewrites nothing", M.migrateLegacyPersonaCwd(home).length === 0);

const bad = put("s4/personas/bad.md", "---\nname: bad\ncwd: /a\npawCwd: /b\n---\n");
const bad2 = put("s4/personas/archived/bad2.md", "---\nname: bad2\ncwd: /a\ncwd: /c\n---\n");
const fine = put("s4/personas/fine.md", legacy("fine"));
let err = "";
try {
  M.migrateLegacyPersonaCwd(home);
} catch (e) {
  err = (e as Error).message;
}
ok("ambiguous: one throw naming every refused file", err.includes("2 persona(s) could not move") && err.includes(bad) && err.includes(bad2), err);
ok("ambiguous: the refused files are left byte-for-byte", readFileSync(bad, "utf8") === "---\nname: bad\ncwd: /a\npawCwd: /b\n---\n");
ok("ambiguous: the others are still migrated", readFileSync(fine, "utf8") === "---\nname: fine\npawCwd: /w/fine\n---\nYou are fine.\n");

// ── readCwd ──────────────────────────────────────────────────────────────────────────────────────
ok("readCwd: pawCwd:", readCwd(files.live) === "/w/live");
ok("readCwd: orphan → undefined", readCwd(put("s5/personas/orphan.md", "---\nname: orphan\n---\n")) === undefined);
const left = put("s5/personas/left.md", "---\nname: left\ncwd: /w/left\n---\n");
ok("readCwd: a leftover cwd: fails loud, never read or ignored", throws(() => readCwd(left), /left\.md still has a `cwd:` line/));
ok("readCwd: leftover beside pawCwd: still fails loud", throws(() => readCwd(bad), /bad\.md still has a `cwd:` line/));

// ── composition root ─────────────────────────────────────────────────────────────────────────────
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const h2 = realpathSync(mkdtempSync(join(tmpdir(), "paw-persona-cwd-cli-")));
const viaCli = join(h2, "spaces", "x", "personas", "a.md");
mkdirSync(dirname(viaCli), { recursive: true });
writeFileSync(viaCli, legacy("a"));
const env = { ...process.env, PAW_HOME: h2, PAW_SPACE: "x", PAW_RELEASE: "dev", PAW_SERVER: "nats://127.0.0.1:1", COTAL_NAME: undefined, COTAL_SPACE: undefined, NODE_OPTIONS: "" };
const r = spawnSync(process.execPath, [join(root, "bin", "paw.mjs"), "status", "--help"], { env, encoding: "utf8", timeout: 60_000 });
ok("bin/paw.ts migrates before the verb (even --help)", readFileSync(viaCli, "utf8") === "---\nname: a\npawCwd: /w/a\n---\nYou are a.\n" && r.stderr.includes("moved 1 persona(s)"), `${r.status} ${r.stderr.slice(0, 300)}`);
writeFileSync(join(h2, "spaces", "x", "personas", "b.md"), "---\nname: b\ncwd: /a\npawCwd: /b\n---\n");
const r2 = spawnSync(process.execPath, [join(root, "bin", "paw.mjs"), "status", "--help"], { env, encoding: "utf8", timeout: 60_000 });
ok("bin/paw.ts refuses to run on an ambiguous persona", r2.status !== 0 && /b\.md has both `cwd: \/a` and `pawCwd: \/b`/.test(r2.stderr), r2.stderr.slice(0, 300));

// ── optional: a copy of a real spaces dir ────────────────────────────────────────────────────────
const from = process.env.PAW_PERSONA_CWD_FROM?.trim();
if (from) {
  const copy = realpathSync(mkdtempSync(join(tmpdir(), "paw-persona-cwd-live-")));
  cpSync(from, join(copy, "spaces"), { recursive: true, filter: (src) => !/\/(sandbox|images|kit|creds|chat-inboxes|nats|foreground|sleep|restarts)(\/|$)/.test(src.slice(from.length)) });
  const before = new Map(M.personaFiles(copy).map((f) => [f, readFileSync(f, "utf8")]));
  const done = M.migrateLegacyPersonaCwd(copy);
  let exact = 0;
  for (const [f, was] of before) {
    const now = readFileSync(f, "utf8");
    const a = was.split("\n");
    const b = now.split("\n");
    const changed = a.flatMap((l, i) => (l === b[i] ? [] : [i]));
    const good = a.length === b.length && changed.length === (/^cwd:/m.test(was) ? 1 : 0) && changed.every((i) => a[i]!.startsWith("cwd:") && b[i] === `pawCwd:${a[i]!.slice(4)}`);
    if (good) exact++;
    else ok(`live copy: ${relative(copy, f)} differs only in its cwd: line`, false);
  }
  ok(`live copy: ${done.length}/${before.size} persona(s) migrated, every one only on its cwd: line`, exact === before.size);
  ok("live copy: idempotent", M.migrateLegacyPersonaCwd(copy).length === 0);
  ok("live copy: no persona keeps a cwd: line", M.personaFiles(copy).every((f) => !/^cwd:/m.test(readFileSync(f, "utf8").match(/^---\r?\n[\s\S]*?\r?\n---/)?.[0] ?? "")));
}

if (fails) {
  console.error(`\n✗ ${fails} persona-cwd check(s) failed`);
  process.exit(1);
}
console.log("\n✓ persona cwd → pawCwd: all checks passed");
