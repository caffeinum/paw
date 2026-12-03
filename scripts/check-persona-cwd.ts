/**
 * Hermetic checks for the persona folder key move `cwd:` → `pawCwd:` (src/persona-cwd.ts). No broker.
 *
 *  - text: only the key name changes (value, CRLF, other lines, body byte-for-byte); idempotent; both keys
 *    with one folder collapse to `pawCwd:`; both keys with two folders, two `cwd:` lines or two `pawCwd:`
 *    lines are refused; a body or an indented `cwd:` is never touched;
 *  - tree: live, archived, replaced-by-teleport and moved-to-* personas are migrated, a moved kit dir is not;
 *    a refused (ambiguous) file is named on every run and blocks nothing else;
 *  - gate (src/persona-cwd-gate.ts): a space a daemon from before pawCwd reads is held, untouched; restart
 *    is held only by a machine-wide one (`paw web`);
 *  - race: concurrent migrators + setPersonaKeys writers: no spurious refusal, no lost write;
 *  - readCwd: reads `pawCwd:`, fails loud on a leftover `cwd:`;
 *  - the composition roots: `paw` migrates before any verb runs, refuses (but for release/restart/doctor/help)
 *    while an old daemon (a fake process from a pre-pawCwd release) reads the space, migrates once it is gone.
 *
 * `PAW_PERSONA_CWD_FROM=<a spaces dir>` also runs the tree migration over a COPY of it (never the original)
 * and checks every file against its original line by line.
 */
import { spawn, spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const home = realpathSync(mkdtempSync(join(tmpdir(), "paw-persona-cwd-")));
process.env.PAW_HOME = home;

const M = await import("../src/persona-cwd.ts");
const G = await import("../src/persona-cwd-gate.ts");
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
const none = () => "";
const first = G.migratePersonaCwd(home, { listing: none });
ok("migrate: rewrites exactly the legacy ones", first.migrated.sort().join() === [files.live, files.archived, files.replaced, files.moved, files.stamped].sort().join() && !first.refused.length && !first.held.length);
ok("migrate: content", readFileSync(files.archived, "utf8") === "---\nname: old\npawCwd: /w/old\n---\nYou are old.\n");
ok("migrate: mode kept", (spawnSync("stat", ["-f", "%Lp", files.live], { encoding: "utf8" }).stdout.trim() || "") === "640");
ok("migrate: kit dir untouched", readFileSync(kitSystem, "utf8") === legacy("kit") && readFileSync(kitStamped, "utf8") === legacy("kit"));
let listed2 = false;
const second = G.migratePersonaCwd(home, { listing: () => ((listed2 = true), "") });
ok("migrate: second run rewrites nothing, and never runs ps", second.migrated.length === 0 && !listed2);

const bad = put("s4/personas/bad.md", "---\nname: bad\ncwd: /a\npawCwd: /b\n---\n");
const bad2 = put("s4/personas/archived/bad2.md", "---\nname: bad2\ncwd: /a\ncwd: /c\n---\n");
const fine = put("s4/personas/fine.md", legacy("fine"));
const other = put("s6/personas/other.md", legacy("other"));
const amb = G.migratePersonaCwd(home, { listing: none });
ok("ambiguous: no throw, each refused file named", amb.refused.length === 2 && amb.refused.some((r) => r.includes(bad)) && amb.refused.some((r) => r.includes(bad2)), amb.refused.join(" | "));
ok("ambiguous: the refused files are left byte-for-byte", readFileSync(bad, "utf8") === "---\nname: bad\ncwd: /a\npawCwd: /b\n---\n");
ok("ambiguous: the rest of its space and every other space still migrate", readFileSync(fine, "utf8") === "---\nname: fine\npawCwd: /w/fine\n---\nYou are fine.\n" && readFileSync(other, "utf8").includes("pawCwd: /w/other"));
ok("ambiguous: named again on the next run", G.migratePersonaCwd(home, { listing: none }).refused.length === 2);
const lines: string[] = [];
G.reportPersonaCwd(amb, (l) => lines.push(l));
ok("report: one line per moved batch + one per refused file", lines.length === 3 && lines[0]!.startsWith("paw: moved"), lines.join(" | "));

// ── the gate: daemons from before pawCwd ─────────────────────────────────────────────────────────
const oldRoot = join(home, "releases", "old0000000000");
const newRoot = join(home, "releases", "new0000000000");
mkdirSync(join(oldRoot, "bin"), { recursive: true });
mkdirSync(join(newRoot, "src"), { recursive: true });
writeFileSync(join(newRoot, "src", "persona-cwd.ts"), "");
const ps = [
  `101 /usr/bin/node ${oldRoot}/bin/cotald.ts supervise --space g1 --server nats://x`,
  `102 /usr/bin/node ${oldRoot}/bin/paw.ts mailbox --space g2 --home ${home}`,
  `103 /usr/bin/node ${oldRoot}/bin/paw.ts mailbox --space g1 --home /elsewhere`,
  `104 /usr/bin/node ${newRoot}/bin/cotald.ts supervise --space g3 --server nats://x`,
  `105 /usr/bin/node ${oldRoot}/bin/paw.ts web`,
  `106 /usr/bin/node ${oldRoot}/bin/paw.ts dm g1`,
  `107 /usr/bin/node ${join(home, "releases", "gone00000000")}/bin/cotald.ts supervise --space g4`,
  `110 /usr/bin/node ${oldRoot}/bin/cotald.ts supervise --space g1`,
].join("\n");
// The fake pids are not real processes: say each started now, after newRoot got src/persona-cwd.ts, and
// that each runs in this home but 110, a throwaway test home's manager on the same space name.
const probeAt = (startedAt: (pid: number) => number | undefined) => ({
  startedAt,
  envOf: (pid: number) => ` PATH=/bin PAW_HOME=${pid === 110 ? "/tmp/some-test-home" : home}`,
});
const now = probeAt(() => Date.now());
const found = G.legacyCwdDaemons(ps, home, now);
ok("gate: old manager, old mailbox of this home, old web and a gone release — not another home's (by --home or by env), a new root's or a CLI verb", found.map((d) => d.pid).join() === "101,102,105,107", found.map((d) => d.pid).join());
ok("gate: web serves every space", G.blockersOf("g9", found).map((d) => d.pid).join() === "105");
const g1 = put("g1/personas/a.md", legacy("a"));
const g2 = put("g2/personas/b.md", legacy("b"));
const g3 = put("g3/personas/c.md", legacy("c"));
const noWeb = ps.split("\n").filter((l) => !l.startsWith("105 ")).join("\n");
const gated = G.migratePersonaCwd(home, { listing: () => noWeb, probe: now });
ok("gate: a space an old daemon reads is held, untouched", gated.held.map((h) => h.space).sort().join() === "g1,g2" && readFileSync(g1, "utf8") === legacy("a") && readFileSync(g2, "utf8") === legacy("b"), gated.held.map((h) => h.space).join());
ok("gate: a space only new daemons read is migrated", readFileSync(g3, "utf8").includes("pawCwd: /w/c"));
ok("gate: the refusal names the pid and the command that ends it", /pid 101 .*paw release && paw restart --full --space g1/.test(G.heldMessage(gated.held)), G.heldMessage(gated.held));
ok("gate: `only` touches one space", G.migratePersonaCwd(home, { only: "g3", listing: () => ps, probe: now }).held.length === 0);
ok("restart: its own manager + mailbox don't hold it", G.restartHolders(home, "g1", () => noWeb, now) === undefined);
const byWeb = G.restartHolders(home, "g1", () => ps, now);
ok("restart: an old `paw web` does", byWeb?.blockers.map((d) => d.pid).join() === "105" && /dev\.cotal\.paw-web/.test(G.heldMessage([byWeb!])));
const scopedWeb = `108 /usr/bin/node ${oldRoot}/bin/paw.ts web --no-open --space g1`;
ok("restart: an old `paw web --space` of this space holds it too (a restart doesn't replace it)", G.restartHolders(home, "g1", () => `${noWeb}\n${scopedWeb}`, now)?.blockers.map((d) => d.pid).join() === "108");
const checkoutWeb = `109 /usr/bin/node ${newRoot}/bin/paw.ts web --no-open`;
ok("gate: a `paw web` that started before its checkout got pawCwd is old code", G.legacyCwdDaemons(checkoutWeb, home, probeAt(() => 0)).map((d) => d.pid).join() === "109");
ok("gate: one that started after it is not", G.legacyCwdDaemons(checkoutWeb, home, now).length === 0);
ok("gate: one that has exited is not", G.legacyCwdDaemons(checkoutWeb, home, { startedAt: () => undefined, envOf: () => undefined }).length === 0);
let unreadable: string | undefined;
try {
  G.legacyCwdDaemons(`111 /usr/bin/node ${oldRoot}/bin/cotald.ts supervise --space g1`, home, { startedAt: () => 0, envOf: () => undefined });
} catch (e) {
  unreadable = (e as Error).message;
}
ok("gate: a live daemon whose home can't be read fails loud, never assumed ours or theirs", /can't tell which PAW_HOME/.test(unreadable ?? ""), unreadable);
ok("restart: a space with nothing to move is never held", G.restartHolders(home, "g3", () => ps) === undefined);

// ── concurrent migrators and writers ─────────────────────────────────────────────────────────────
const root = join(dirname(fileURLToPath(import.meta.url)), "..");
{
  const h = realpathSync(mkdtempSync(join(tmpdir(), "paw-persona-cwd-race-")));
  const n = 40;
  for (let i = 0; i < n; i++) {
    const p = join(h, "spaces", "r", "personas", `a${i}.md`);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, legacy(`a${i}`));
  }
  const migrator = `const G = await import(${JSON.stringify(join(root, "src", "persona-cwd-gate.ts"))}); const r = G.migratePersonaCwd(${JSON.stringify(h)}, { listing: () => "" }); if (r.refused.length || r.held.length) { console.error(r.refused.join("\\n")); process.exit(1); }`;
  const writer = (i: number) => `const A = await import(${JSON.stringify(join(root, "src", "addressing.ts"))}); for (let j = 0; j < ${n}; j++) A.setPersonaKeys("r", "a" + j, { w${i}: "1" });`;
  const kids = [...Array(4)].flatMap((_, i) => [migrator, writer(i)]).map((code) =>
    new Promise<number | null>((res) => {
      const c = spawn(process.execPath, ["--input-type=module", "-e", code], { env: { ...process.env, PAW_HOME: h, NODE_OPTIONS: "" }, stdio: ["ignore", "ignore", "inherit"] });
      c.on("exit", res);
    }),
  );
  const codes = await Promise.all(kids);
  ok("race: 4 migrators + 4 setPersonaKeys writers at once all exit 0 (no spurious refusal)", codes.every((c) => c === 0), codes.join());
  const texts = [...Array(n)].map((_, i) => readFileSync(join(h, "spaces", "r", "personas", `a${i}.md`), "utf8"));
  ok("race: every persona moved, none kept a cwd: line", texts.every((t) => t.includes(`pawCwd: /w/`) && !M.hasLegacyCwd(t)));
  ok("race: no writer's key was lost to a migrator's rename", texts.every((t) => [0, 1, 2, 3].every((i) => t.includes(`\nw${i}: 1\n`))));
}

// ── readCwd ──────────────────────────────────────────────────────────────────────────────────────
ok("readCwd: pawCwd:", readCwd(files.live) === "/w/live");
ok("readCwd: orphan → undefined", readCwd(put("s5/personas/orphan.md", "---\nname: orphan\n---\n")) === undefined);
const left = put("s5/personas/left.md", "---\nname: left\ncwd: /w/left\n---\n");
ok("readCwd: a leftover cwd: fails loud, never read or ignored", throws(() => readCwd(left), /left\.md still has a `cwd:` line/));
ok("readCwd: leftover beside pawCwd: still fails loud", throws(() => readCwd(bad), /bad\.md still has a `cwd:` line/));

// ── composition roots ────────────────────────────────────────────────────────────────────────────
const h2 = realpathSync(mkdtempSync(join(tmpdir(), "paw-persona-cwd-cli-")));
const viaCli = join(h2, "spaces", "x", "personas", "a.md");
mkdirSync(dirname(viaCli), { recursive: true });
writeFileSync(viaCli, legacy("a"));
const env = { ...process.env, PAW_HOME: h2, PAW_SPACE: "x", PAW_RELEASE: "dev", PAW_SERVER: "nats://127.0.0.1:1", COTAL_NAME: undefined, COTAL_SPACE: undefined, NODE_OPTIONS: "" };
const paw = (args: string[]) => spawnSync(process.execPath, [join(root, "bin", "paw.mjs"), ...args], { env, encoding: "utf8", timeout: 60_000 });
const r = paw(["status", "--help"]);
ok("bin/paw.ts migrates before the verb (even --help)", readFileSync(viaCli, "utf8") === "---\nname: a\npawCwd: /w/a\n---\nYou are a.\n" && r.stderr.includes("moved 1 persona(s)"), `${r.status} ${r.stderr.slice(0, 300)}`);
const backup = join(h2, "spaces", "x", "moved-to-y", "b.md");
mkdirSync(dirname(backup), { recursive: true });
writeFileSync(backup, "---\nname: b\ncwd: /a\npawCwd: /b\n---\n");
const r2 = paw(["status", "--help"]);
ok("bin/paw.ts: an ambiguous backup is named but blocks nothing", r2.status === 0 && /b\.md has both `cwd: \/a` and `pawCwd: \/b`/.test(r2.stderr), `${r2.status} ${r2.stderr.slice(0, 300)}`);
rmSync(backup);

// A daemon from a release before pawCwd still reads space x: paw holds it and refuses every verb but the ones that end the mix.
const oldRel = join(h2, "releases", "old0000000000");
mkdirSync(join(oldRel, "bin"), { recursive: true });
writeFileSync(join(oldRel, "bin", "cotald.ts"), "setInterval(() => {}, 1000);\n");
writeFileSync(viaCli, legacy("a"));
const fake = spawn(process.execPath, [join(oldRel, "bin", "cotald.ts"), "supervise", "--space", "x", "--server", "nats://127.0.0.1:1"], { stdio: "ignore" });
try {
  for (let i = 0; i < 50 && !G.legacyCwdDaemons(G.processListing(), h2).length; i++) await new Promise((res) => setTimeout(res, 100));
  const held = paw(["status"]);
  ok("bin/paw.ts: an old daemon reading the space → no rewrite, exit 1 naming it", held.status === 1 && readFileSync(viaCli, "utf8") === legacy("a") && held.stderr.includes(`pid ${fake.pid}`) && held.stderr.includes("paw restart --full --space x"), `${held.status} ${held.stderr.slice(0, 400)}`);
  const doc = paw(["doctor", "--help"]);
  ok("bin/paw.ts: doctor still runs (and says why)", doc.status === 0 && doc.stderr.includes(`pid ${fake.pid}`), `${doc.status} ${doc.stderr.slice(0, 300)}`);
  const report = paw(["doctor", "--offline", "--space", "x"]);
  ok("paw doctor: a ✕ personas.cwd row naming the old daemon's fix", /✕ personas\.cwd +1 persona still says `cwd:` — 1 daemon\(s\) from before pawCwd/.test(report.stdout) && report.stdout.includes("paw restart --full --space x"), report.stdout.split("\n").filter((l) => l.includes("personas")).join(" | ") || `${report.status} ${report.stderr.slice(0, 300)}`);
  const sup = spawnSync(process.execPath, ["--input-type=module", "-e", `const G = await import(${JSON.stringify(join(root, "src", "persona-cwd-gate.ts"))}); console.log(JSON.stringify(G.migratePersonaCwd(${JSON.stringify(h2)}, { only: "x" }).held.map((h) => h.space)));`], { env, encoding: "utf8" });
  ok("supervise's pass (only its space) holds it too", sup.stdout.trim() === '["x"]', sup.stdout + sup.stderr);
} finally {
  fake.kill("SIGKILL");
}
await new Promise((res) => fake.once("exit", res));
const after = paw(["status", "--help"]);
ok("bin/paw.ts: the old daemon gone → the next command migrates", readFileSync(viaCli, "utf8").includes("pawCwd: /w/a") && after.stderr.includes("moved 1 persona(s)"), after.stderr.slice(0, 300));

// ── optional: a copy of a real spaces dir ────────────────────────────────────────────────────────
const from = process.env.PAW_PERSONA_CWD_FROM?.trim();
if (from) {
  const copy = realpathSync(mkdtempSync(join(tmpdir(), "paw-persona-cwd-live-")));
  cpSync(from, join(copy, "spaces"), { recursive: true, filter: (src) => !/\/(sandbox|images|kit|creds|chat-inboxes|nats|foreground|sleep|restarts)(\/|$)/.test(src.slice(from.length)) });
  const before = new Map(M.personaFiles(copy).map((f) => [f, readFileSync(f, "utf8")]));
  const pass = G.migratePersonaCwd(copy, { listing: () => "" });
  ok("live copy: nothing refused", !pass.refused.length, pass.refused.join(" | "));
  const done = pass.migrated;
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
  ok("live copy: idempotent", G.migratePersonaCwd(copy, { listing: () => "" }).migrated.length === 0);
  ok("live copy: no persona keeps a cwd: line", M.personaFiles(copy).every((f) => !/^cwd:/m.test(readFileSync(f, "utf8").match(/^---\r?\n[\s\S]*?\r?\n---/)?.[0] ?? "")));
}

if (fails) {
  console.error(`\n✗ ${fails} persona-cwd check(s) failed`);
  process.exit(1);
}
console.log("\n✓ persona cwd → pawCwd: all checks passed");
