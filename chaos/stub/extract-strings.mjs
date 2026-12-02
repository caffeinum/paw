#!/usr/bin/env node
// Image-build step: read the startup-screen strings the PINNED claude connector's confirm gate waits for,
// straight out of its dist, so the fake `claude` prints exactly what the shipped runtime expects.
// Fails the build when a string can't be found (the connector changed shape: revisit the stub).
//   node extract-strings.mjs <path to @cotal-ai/connector-claude-code> <out.json>
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const [pkgDir, out] = process.argv.slice(2);
if (!pkgDir || !out) throw new Error("usage: extract-strings.mjs <connector dir> <out.json>");
const pkg = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8"));
const src = readFileSync(join(pkgDir, "dist", "index.js"), "utf8");

const one = (re, what) => {
  const m = re.exec(src);
  if (!m) throw new Error(`extract-strings: no ${what} in ${pkg.name}@${pkg.version} dist/index.js — the stub is out of date`);
  return JSON.parse(`"${m[1]}"`);
};
const confirm = one(/confirm:\s*"((?:[^"\\]|\\.)*)"/, "confirm gate text");
const readyBlock = one(/CLAUDE_READY_TEXTS\s*=\s*Object\.freeze\(\[\s*"((?:[^"\\]|\\.)*)"/, "ready text");
const readyAll = /CLAUDE_READY_TEXTS\s*=\s*Object\.freeze\(\[([^\]]*)\]/.exec(src);
const ready = readyAll ? [...readyAll[1].matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`)) : [readyBlock];
const blockersBlock = /CLAUDE_STARTUP_BLOCKERS\s*=\s*Object\.freeze\(\[([\s\S]*?)\]\);/.exec(src);
if (!blockersBlock) throw new Error("extract-strings: no CLAUDE_STARTUP_BLOCKERS — the stub is out of date");
const blockers = [...blockersBlock[1].matchAll(/prompt:\s*"((?:[^"\\]|\\.)*)"/g)].map((m) => JSON.parse(`"${m[1]}"`));
if (!blockers.length) throw new Error("extract-strings: CLAUDE_STARTUP_BLOCKERS holds no prompt — the stub is out of date");
if (!ready.length) throw new Error("extract-strings: CLAUDE_READY_TEXTS is empty — the stub is out of date");

writeFileSync(out, JSON.stringify({ connector: `${pkg.name}@${pkg.version}`, confirm, ready, blockers }, null, 2) + "\n");
console.log(`extract-strings: ${pkg.name}@${pkg.version} → confirm=${JSON.stringify(confirm)} ready=${JSON.stringify(ready)} blockers=${blockers.length}`);
