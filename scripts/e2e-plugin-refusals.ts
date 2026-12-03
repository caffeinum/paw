/**
 * END-TO-END: the two modes the cotal plugin channel can't serve are refused loudly, on an ISOLATED broker.
 * Replaces e2e-hub.ts and e2e-headless.ts (retired with step 2: every claude seat is the plugin's own server,
 * which neither the hub shim nor `claude -p` can be):
 *
 *   1. `paw hub on` exits non-zero with the plugin-channel refusal and writes no `on` mode;
 *   2. PAW_COTAL_HUB=1 → ensure() refuses before any manager starts;
 *   3. without it, ensure() brings mesh + manager up; a persona `headless: true` spawn is refused by the
 *      connector ("is headless … headless agents are off") and no claude is launched for it.
 *
 *   PAW_HOME=/tmp/<short> PAW_SPACE=refusal-test-<n> PAW_RELEASE=dev PAW_COTAL_ROOT=<tmp> node scripts/e2e-plugin-refusals.ts
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createServer } from "node:net";
import { existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { removeMesh } from "@cotal-ai/workspace";

const space = process.env.PAW_SPACE ?? "";
if (!process.env.PAW_HOME || !space.startsWith("refusal-test") || process.env.PAW_RELEASE !== "dev" || !process.env.PAW_COTAL_ROOT)
  throw new Error("isolated run only: PAW_HOME, PAW_SPACE=refusal-test-*, PAW_RELEASE=dev, PAW_COTAL_ROOT");
for (const k of Object.keys(process.env)) if (k.startsWith("COTAL_")) delete process.env[k];
delete process.env.PAW_COTAL_HUB;
const REPO = fileURLToPath(new URL("..", import.meta.url));
const port = await new Promise<number>((r) => {
  const s = createServer().listen(0, "127.0.0.1", () => {
    const p = (s.address() as { port: number }).port;
    s.close(() => r(p));
  });
});
process.env.PAW_SERVER = `nats://127.0.0.1:${port}`;
process.env.PAW_RUNTIME = "pty";
const nats = spawn("nats-server", ["-js", "-p", String(port), "-a", "127.0.0.1", "-sd", mkdtempSync(join(tmpdir(), "pawrefjs-"))], { stdio: "ignore" });

const { ManagerControl } = await import("../src/control.ts");
const { ensureAgentSpawned, ensurePersonaFile, setFolderName, setPersonaKeys } = await import("../src/addressing.ts");
const { ensure, stop, managerProcs, managerLogPath } = await import("../src/lifecycle.ts");
const { hubModeFile } = await import("../src/hub/paths.ts");
const { pawServer } = await import("../src/server.ts");
const { meshIdentity } = await import("../src/named.ts");

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};
const cli = (env: NodeJS.ProcessEnv, ...a: string[]) =>
  spawnSync(process.execPath, [join(REPO, "bin", "paw.mjs"), ...a, "--space", space], { encoding: "utf8", env, timeout: 120_000 });
const claudeFor = (name: string): number[] =>
  execFileSync("ps", ["-axww", "-o", "pid=,command="], { encoding: "utf8" })
    .split("\n")
    .map((l) => /^\s*(\d+)\s+(.*)$/.exec(l))
    .filter((m): m is RegExpExecArray => !!m && /\bclaude\b/.test(m[2]!))
    .map((m) => Number(m[1]))
    .filter((pid) => {
      const id = meshIdentity(pid);
      return id.name === name && id.space === space;
    });
const rejection = async (p: Promise<unknown>): Promise<string | undefined> =>
  p.then(
    () => undefined,
    (e: Error) => e.message,
  );

const ctl = new ManagerControl(space, pawServer(space));
try {
  // ── 1. paw hub on ──────────────────────────────────────────────────────────────────────────────
  const on = cli(process.env, "hub", "on");
  ok("paw hub on exits non-zero", on.status !== 0 && on.status !== null, `status ${on.status}`);
  ok("…naming the plugin channel", /hub on: refused — every claude seat runs on the cotal plugin channel/.test(on.stderr), on.stderr.trim().slice(0, 300));
  ok("…and writes no `on` mode", hubModeFile(space) !== "on", String(hubModeFile(space)));

  // ── 2. PAW_COTAL_HUB=1 ───────────────────────────────────────────────────────────────────────
  process.env.PAW_COTAL_HUB = "1";
  const hubErr = await rejection(ensure({ needMesh: true, needManager: true, space }));
  delete process.env.PAW_COTAL_HUB;
  ok("ensure() under PAW_COTAL_HUB=1 is refused", !!hubErr && /hub can't serve a seat on the cotal plugin channel/.test(hubErr), hubErr);
  ok("…before any manager starts", managerProcs(space).length === 0, managerProcs(space).join(","));

  // ── 3. headless spawn ───────────────────────────────────────────────────────────────────────
  await ensure({ needMesh: true, needManager: true, space });
  ok("ensure() without the hub brings the manager up", managerProcs(space).length > 0);
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "pawref-hl-")));
  setFolderName(space, dir, "hl");
  ensurePersonaFile(space, "hl");
  setPersonaKeys(space, "hl", { headless: "true" });
  const logAt = existsSync(managerLogPath(space)) ? readFileSync(managerLogPath(space), "utf8").length : 0;
  const spawnErr = await rejection(ensureAgentSpawned(ctl, { space, name: "hl", cwd: dir }));
  const log = existsSync(managerLogPath(space)) ? readFileSync(managerLogPath(space), "utf8").slice(logAt) : "";
  ok("a headless spawn is refused", !!spawnErr, spawnErr);
  ok("…by the connector's headless refusal", /"hl" is headless.*headless agents are off/.test(`${spawnErr}\n${log}`), `${spawnErr}\n${log.trim().split("\n").slice(-3).join(" | ")}`);
  ok("…and no claude was launched for it", claudeFor("hl").length === 0, claudeFor("hl").join(","));
} finally {
  delete process.env.PAW_COTAL_HUB;
  await ctl.close().catch(() => {});
  await stop({ space }).catch((e) => console.error("stop:", (e as Error).message));
  removeMesh(space);
  nats.kill("SIGTERM");
}
console.log(fails ? `${fails} FAILED` : "e2e passed");
process.exit(fails ? 1 : 0);
