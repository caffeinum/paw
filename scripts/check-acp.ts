/**
 * check:acp — paw's wiring of the cotal-connector-acp plugin (hermetic: throwaway PAW_HOME, no mesh).
 *  - checkAgentSpec / applyAgentType: --model refused, no birth without acpCommand, no model key written
 *  - pawAcpConnector.buildLaunch: paw brief + beads env, no TMPDIR override, permission allow unless named
 *  - seat host: the Rust binary at $PAW_HOME/bin by default (missing → the install command, no node fallback),
 *    persona acpHost: /abs overrides, acpHost: ts = the plugin's node host, a spawn host option wins
 *  - the host pin: binary named by ACP_HOST_REV, ACP_PLUGIN_INTEGRITY = the lock's tgz, install refuses a
 *    checkout without the pinned commit, `paw acp-host` agrees with the spawn gate on a non-executable
 */
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { LaunchOpts } from "@cotal-ai/core";

const home = mkdtempSync(join(tmpdir(), "pawacp-"));
process.env.PAW_HOME = home;
process.env.PAW_RELEASE = "dev";
const temps = [home];

const { applyAgentType, checkAgentSpec, personaFilePath, setFolderName } = await import("../src/addressing.ts");
const { personaValue, readAgentType } = await import("../src/session.ts");
const { pawAcpConnector, pawNodecodeConnector } = await import("../src/acp.ts");

let fails = 0;
function ok(name: string, cond: boolean, detail?: string): void {
  if (!cond) fails++;
  console.log(`${cond ? "✓" : "✗"} ${name}${!cond && detail ? ` — ${detail}` : ""}`);
}
function throws(fn: () => unknown, re: RegExp): boolean {
  try {
    fn();
    return false;
  } catch (e) {
    return re.test((e as Error).message);
  }
}

ok("checkAgentSpec: acp refuses --model", throws(() => checkAgentSpec({ agent: "acp", model: "grok-4.7" }), /put the model in the persona's acpCommand/));
ok("checkAgentSpec: acp alone passes", checkAgentSpec({ agent: "acp" }).agent === "acp");

const folder = mkdtempSync(join(tmpdir(), "pawacp-folder-"));
temps.push(folder);
setFolderName("s1", folder, "fxbot");
ok("birth without acpCommand fails loud", throws(() => applyAgentType("s1", "fxbot", { agent: "acp" }), /needs its command first/));

const file = personaFilePath("s1", "fxbot");
mkdirSync(dirname(file), { recursive: true });
writeFileSync(file, `---\nname: fxbot\nacpCommand: '["/usr/bin/true"]'\n---\n`);
const born = applyAgentType("s1", "fxbot", { agent: "acp" });
ok("birth with acpCommand: agent acp, shareTools none, no model", readAgentType(born) === "acp" && personaValue(born, "shareTools") === "none" && personaValue(born, "model") === undefined);

const opts = (configPath: string, launchOptions?: Record<string, unknown>) =>
  ({ space: "s1", name: "fxbot", configPath, launchOptions }) as LaunchOpts;
const { ACP_HOST_REV, ACP_PLUGIN_INTEGRITY, acpHostBinPath, installAcpHost } = await import("../src/acp-host.ts");
const hostBin = acpHostBinPath();
ok("pin: the binary's name carries the pinned plugin commit", /^[0-9a-f]{40}$/.test(ACP_HOST_REV) && hostBin === join(home, "bin", `cotal-acp-host-${ACP_HOST_REV.slice(0, 12)}`));
const lock = readFileSync(resolve(import.meta.dirname, "..", "pnpm-lock.yaml"), "utf8");
const lockIntegrity = lock.match(/cotal-connector-acp@file:vendor\/[^:]+:\n\s+resolution: \{integrity: (\S+?),/)?.[1];
ok("pin: ACP_PLUGIN_INTEGRITY is the vendored tgz in pnpm-lock.yaml (a re-pack must bump ACP_HOST_REV)", lockIntegrity === ACP_PLUGIN_INTEGRITY, lockIntegrity);
const emptyRepo = mkdtempSync(join(tmpdir(), "pawacp-repo-"));
temps.push(emptyRepo);
execFileSync("git", ["init", "-q", emptyRepo]);
process.env.COTAL_ACP_REPO = emptyRepo;
ok("pin: install refuses a checkout without the pinned commit", throws(() => installAcpHost(), new RegExp(`commit ${ACP_HOST_REV} isn't in`)));
delete process.env.COTAL_ACP_REPO;
const status = () => execFileSync(process.execPath, ["--import", "tsx", resolve(import.meta.dirname, "..", "bin", "paw.ts"), "acp-host"], { encoding: "utf8", env: { ...process.env, PAW_HOME: home } });
mkdirSync(hostBin, { recursive: true });
ok("status: a directory at the host path reads missing, like the spawn gate", /^✗ .*missing or not executable/.test(status()) && throws(() => pawAcpConnector.buildLaunch(opts(born)), /no Rust ACP seat host/));
rmSync(hostBin, { recursive: true });
writeFileSync(hostBin, "#!/bin/sh\nexit 0\n");
ok("status: a non-executable file reads missing, like the spawn gate", /^✗ /.test(status()) && throws(() => pawAcpConnector.buildLaunch(opts(born)), /no Rust ACP seat host/));
rmSync(hostBin);
ok("host: a missing default binary fails loud with the install command", throws(() => pawAcpConnector.buildLaunch(opts(born)), /no Rust ACP seat host .*paw acp-host install/));
function fakeExe(path: string): string {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o755);
  return path;
}
fakeExe(hostBin);
ok("status: an executable host reads installed, with its commit", status().startsWith(`✓ ${hostBin} (cotal-connector-acp ${ACP_HOST_REV.slice(0, 12)})`));
/** The seat command under paw's `/usr/bin/nice -n <n>` wrapper. */
const seat = (spec: { command: string; args?: string[] }) =>
  spec.command === "/usr/bin/nice" ? { command: spec.args![2], args: spec.args!.slice(3) } : { command: spec.command, args: spec.args ?? [] };
const launched = (o: LaunchOpts) => seat(pawAcpConnector.buildLaunch(o));
const onDefault = pawAcpConnector.buildLaunch(opts(born));
ok("host: the Rust binary by default (under nice)", onDefault.command === "/usr/bin/nice" && seat(onDefault).command === hostBin && seat(onDefault).args.length === 0);

const custom = fakeExe(join(home, "other-host"));
const withHost = (value: string) => {
  const f = join(home, `host-${value.replace(/\W/g, "_")}.md`);
  writeFileSync(f, `---\nname: fxbot\nagent: acp\nacpCommand: '["/usr/bin/true"]'\nacpHost: ${value}\n---\n`);
  return f;
};
ok("host: persona acpHost: /abs overrides", launched(opts(withHost(custom))).command === custom);
const ts = launched(opts(withHost("ts")));
ok("host: acpHost: ts = node + paw's broker guard + the plugin's host.js", ts.command === process.execPath && ts.args?.length === 3 && ts.args[0] === "--import" && /src\/broker-guard-nats\.ts$/.test(ts.args[1]) && /cotal-connector-acp\/dist\/host\.js$/.test(ts.args[2]));
ok("host: acpHost: relative is refused by the plugin", throws(() => pawAcpConnector.buildLaunch(opts(withHost("cotal-acp-host"))), /absolute path/));
ok("host: a spawn host option wins over the persona", launched(opts(withHost("ts"), { host: custom })).command === custom);
rmSync(hostBin);
ok("host: acpHost: ts needs no Rust binary", launched(opts(withHost("ts"))).command === process.execPath);
fakeExe(hostBin);

ok("nodecode refuses --model", throws(() => checkAgentSpec({ agent: "nodecode", model: "x" }), /configure the model in nodecode/));
ok("nodecode refuses --provider", throws(() => checkAgentSpec({ agent: "nodecode", provider: "x" }), /can't apply/));
const ncFolder = mkdtempSync(join(tmpdir(), "pawnc-folder-"));
temps.push(ncFolder);
setFolderName("s1", ncFolder, "ncbot");
const nc = applyAgentType("s1", "ncbot", { agent: "nodecode" });
ok("nodecode birth: durable harness, no shared servers or pinned binary", readAgentType(nc) === "nodecode" && personaValue(nc, "shareTools") === "none" && personaValue(nc, "acpCommand") === undefined);
const previous = process.env.PATH;
process.env.PATH = home;
const launchNodecode = () => pawNodecodeConnector.buildLaunch({ ...opts(nc), name: "ncbot" });
ok("nodecode is required on the manager PATH", throws(launchNodecode, /nodecode on PATH/));
const { releasePath } = await import("../src/release.ts");
mkdirSync(releasePath("old"), { recursive: true });
for (const [verb, args, release, error] of [
  ["chat", [ncFolder, "--name", "chatbot"], "dev", /nodecode on PATH/],
  ["hire", ["@hirebot", "test"], "old", /predates it/],
] as const) {
  const result = spawnSync(process.execPath, ["--import", "tsx", resolve(import.meta.dirname, "../bin/paw.ts"), verb, ...args, "--agent", "nodecode", "--space", "s1"], {
    env: { ...process.env, PAW_RELEASE: release }, encoding: "utf8", timeout: 10_000,
  });
  ok(`${verb}: nodecode preflight leaves no registered name`, result.status === 1 && error.test(result.stderr) && !existsSync(personaFilePath("s1", `${verb}bot`)), result.stderr);
}
const bin = fakeExe(join(home, "nodecode"));

const spec = launchNodecode();
process.env.PATH = previous;
const argv = JSON.parse(spec.env!.COTAL_ACP_COMMAND!);
ok("nodecode uses the guarded bundled host and local bridge", pawNodecodeConnector.name === "nodecode" && seat(spec).args.join() === ts.args.join() && argv[0] === process.execPath && argv[1] === resolve(import.meta.dirname, "../bin/paw-nodecode.mjs") && argv[2] === bin);

// Losing the agent's transport is fatal even if the child ignores SIGTERM and stays alive.
writeFileSync(bin, "#!/bin/sh\ntrap '' TERM\necho pid=$$ >&2\nexec 1>&-\nexec /bin/sleep 8\n");
const bridge = spawn(process.execPath, [argv[1], bin], { timeout: 4000, killSignal: "SIGKILL" });
let log = "";
bridge.stderr.on("data", (chunk) => { log += chunk; });
const [code] = await once(bridge, "close");
const pid = Number(log.match(/pid=(\d+)/)?.[1]);
ok("nodecode: stdout EOF fails the bridge", code === 1 && log.includes("closed stdout"), log);
ok("nodecode: reaps a stuck child", pid > 0 && throws(() => process.kill(pid, 0), /ESRCH/), log);

const env = onDefault.env!;
ok("launch: permission defaults to allow (paw is bypass)", env.COTAL_ACP_PERMISSION === "allow");
ok("launch: no TMPDIR override (the seat inherits the daemon's durable TMPDIR)", env.TMPDIR === process.env.TMPDIR);
ok("launch: paw brief + beads", /paw agent/.test(env.COTAL_ACP_INSTRUCTIONS ?? "") && !!env.BEADS_DIR && env.BEADS_ACTOR === "fxbot");

const rejecting = join(home, "rejecting.md");
writeFileSync(rejecting, `---\nname: fxbot\nagent: acp\nacpCommand: '["/usr/bin/true"]'\nacpPermission: reject\n---\nbody\n`);
ok("launch: a persona acpPermission wins", pawAcpConnector.buildLaunch(opts(rejecting)).env!.COTAL_ACP_PERMISSION === "reject");
ok("launch: a spawn permission option wins", pawAcpConnector.buildLaunch(opts(born, { permission: "reject" })).env!.COTAL_ACP_PERMISSION === "reject");

{
  // A remote space on a private CA: the seat host dials the broker itself, so it needs the CA env too
  // (found by e2e:teleport — the seat died on "self-signed certificate" while claude seats connected).
  const { writeRemoteMesh, removeRemoteMesh } = await import("../src/remote-mesh.ts");
  const ca = process.env.NODE_EXTRA_CA_CERTS;
  process.env.NODE_EXTRA_CA_CERTS = join(home, "ca.pem");
  writeRemoteMesh({ space: "s1", server: "tls://127.0.0.1:1", root: home, ts: new Date().toISOString() });
  ok("launch: a remote space's seat inherits NODE_EXTRA_CA_CERTS", pawAcpConnector.buildLaunch(opts(born)).env!.NODE_EXTRA_CA_CERTS === join(home, "ca.pem"));
  removeRemoteMesh("s1");
  // cotal 0.192's launch env passes the manager's NODE_EXTRA_CA_CERTS through by itself, so the seat's env can't
  // tell; what paw owns is the allowlist it ADDS, and a local space gets none.
  const { remoteTlsEnv } = await import("../src/connector.ts");
  ok("launch: a local space's seat gets no CA env added by paw", Object.keys(remoteTlsEnv(opts(born) as never)).length === 0);
  if (ca === undefined) delete process.env.NODE_EXTRA_CA_CERTS;
  else process.env.NODE_EXTRA_CA_CERTS = ca;
}

for (const dir of temps) rmSync(dir, { recursive: true, force: true });
console.log(fails ? `\n${fails} FAILED` : "\ncheck:acp passed");
process.exit(fails ? 1 : 0);
