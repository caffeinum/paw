/**
 * Hermetic check for `sandbox: container` (src/sandbox.ts, bin/paw-sandbox-run.mjs): the launch wrapping
 * (mounts, env by name only, cotal-only MCP, control socket, transcript store), every refusal, the token
 * never reaching an argv / the LaunchSpec / stdout, and the launcher's container lifecycle — against a FAKE
 * `container` binary, so it runs anywhere (no VM, no mesh, no network). Run: pnpm check:sandbox
 */
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = realpathSync(mkdtempSync(join(tmpdir(), "paw-sbx-")));
process.env.HOME = home;
process.env.PAW_HOME = join(home, ".paw");
process.env.PAW_ROOT = home;
for (const k of ["PAW_SPACE", "PAW_COTAL_HUB", "PAW_CONTAINER", "PAW_CLAUDE_TOKEN_FILE", "COTAL_NAME", "COTAL_SPACE"]) delete process.env[k];
writeFileSync(join(home, ".claude.json"), "{}");
delete process.env.CLAUDE_CONFIG_DIR;
const { fakeCotalPlugin } = await import("./fixtures/cotal-plugin.ts");
const cotalClone = join(fakeCotalPlugin({ dir: join(home, ".claude") }), "plugins", "marketplaces", "cotal-mesh");

let failures = 0;
const REPO_ROOT = new URL("..", import.meta.url).pathname;
const assert = (cond: unknown, msg: string, detail = "") => {
  console.log(`  ${cond ? "ok  " : "FAIL"}  ${msg}${!cond && detail ? ` — ${detail}` : ""}`);
  if (!cond) failures++;
};
const throwsLike = (fn: () => unknown, re: RegExp): boolean => {
  try {
    fn();
    return false;
  } catch (e) {
    return re.test((e as Error).message);
  }
};

// A fake `container`: logs argv (one line per call) + whether the token reached its env, prints a canned `ls`.
const fakeDir = join(home, "fakebin");
mkdirSync(fakeDir);
const fakeLog = join(home, "container.log");
const lsJson = join(home, "ls.json");
const fake = join(fakeDir, "container");
writeFileSync(
  fake,
  `#!/bin/sh
echo "argv: $*" >> "${fakeLog}"
case "$1" in
  ls) cat "${lsJson}" ;;
  run) echo $$ > "${fakeLog}.pid"; echo "token-in-env: \${CLAUDE_CODE_OAUTH_TOKEN:-<unset>}" >> "${fakeLog}"; trap 'exit 0' TERM; sleep 30 & wait ;;
  stop) kill "$(cat "${fakeLog}.pid")" ;;
  delete) echo "[]" > "${lsJson}" ;;
  *) : ;;
esac
`,
);
chmodSync(fake, 0o755);
writeFileSync(lsJson, "[]");
process.env.PATH = `${fakeDir}:${process.env.PATH}`;

const TOKEN = "sk-ant-oat01-SENTINEL-never-print-me";
mkdirSync(join(home, ".paw", "secrets"), { recursive: true });
const tokenFile = join(home, ".paw", "secrets", "claude-oauth-token");
writeFileSync(tokenFile, `${TOKEN}\n`, { mode: 0o600 });

const { peelArgs } = await import("../src/claude.ts");
const { readSandbox, personaTranscriptRoots, sandboxClaudeDir } = await import("../src/session.ts");
const sbx = await import("../src/sandbox.ts");
const { pawConnector } = await import("../src/connector.ts");
const { personaFilePath } = await import("../src/addressing.ts");
const { writeRemoteMesh } = await import("../src/remote-mesh.ts");

console.log("paw claude --sandbox");
{
  const p = peelArgs(["--sandbox", "--space", "r", "--name", "n", "--model", "haiku"]);
  assert(p.sandbox && p.space === "r" && p.name === "n" && p.claudeArgs.join(" ") === "--model haiku", "--sandbox is paw's leading flag, the rest passes through");
  assert(!peelArgs(["--model", "x", "--sandbox"]).sandbox, "--sandbox after the passthrough began is claude's, not paw's");
}

// A remote space record (the only kind v1 sandboxes) whose root holds a signer the VM must never see.
const SPACE = "sbxremote";
const root = join(home, "remote-root");
mkdirSync(join(root, ".cotal", "auth"), { recursive: true });
writeFileSync(join(root, ".cotal", "auth", "auth.json"), '{"signer":"SIGNER-SECRET"}', { mode: 0o600 });
writeRemoteMesh({ space: SPACE, server: "tls://192.168.64.1:4222", root, ts: new Date().toISOString() });
const personas = join(home, ".paw", "spaces", SPACE, "personas");
mkdirSync(personas, { recursive: true });
const folder = join(home, "work", "agent-folder");
mkdirSync(folder, { recursive: true });
// The manager's per-space creds dir: this agent's file AND a sibling's, which the VM must never see.
const credsDir = join(root, ".cotal", "auth", "creds", "space.abc123");
mkdirSync(credsDir, { recursive: true });
const agentCreds = join(credsDir, "smoke.uid1.creds");
writeFileSync(agentCreds, "-----BEGIN NATS USER JWT----- smoke-v1", { mode: 0o600 });
writeFileSync(join(credsDir, "sibling.uid2.creds"), "SIBLING-CREDS", { mode: 0o600 });
const persona = (name: string, extra = "") => {
  const f = join(personas, `${name}.md`);
  writeFileSync(f, `---\nname: ${name}\npawCwd: ${folder}\nresume: 11111111-2222-3333-4444-555555555555\nsandbox: container\n${extra}---\n`);
  return f;
};

console.log("persona keys");
{
  const f = persona("keys");
  assert(readSandbox(f) === "container", "sandbox: container is read");
  writeFileSync(join(personas, "bad.md"), "---\nname: bad\nsandbox: docker\n---\n");
  assert(throwsLike(() => readSandbox(join(personas, "bad.md")), /only sandbox is `container`/), "an unknown sandbox: value throws (never boots unsandboxed)");
  assert(readSandbox(join(personas, "nope.md")) === undefined, "no persona ⇒ no sandbox");
  assert(personaTranscriptRoots(f)[0] === join(home, ".paw", "spaces", SPACE, "sandbox", "keys", "claude", "projects"), "a sandboxed agent's transcripts live in its own mounted config dir");
  assert(throwsLike(() => sbx.readSandboxMemory(persona("mem", "sandboxMemory: lots\n")), /sandboxMemory/), "a bad sandboxMemory: throws");
  assert(sbx.readSandboxMemory(persona("mem2", "sandboxMemory: 3G\n")) === "3G" && sbx.readSandboxMemory(f) === "2G", "sandboxMemory: is read, default 2G");
  assert(sbx.readSandboxImage(persona("img", "sandboxImage: my/img:1\n")) === "my/img:1" && /^paw-sandbox:[0-9a-f]{12}$/.test(sbx.readSandboxImage(f)), "sandboxImage: is read, default keyed by the Containerfile");
}

console.log("the launch, through pawConnector");
const configPath = persona("smoke");
const material = join(home, "launch-mat");
mkdirSync(material);
let out = "";
const origLog = console.log;
const origWarn = console.warn;
const spec = (() => {
  console.warn = (...a: unknown[]) => void (out += `${a.join(" ")}\n`);
  try {
    return pawConnector.buildLaunch({ space: SPACE, name: "smoke", configPath, workspaceRoot: root, servers: "tls://192.168.64.1:4222", creds: agentCreds });
  } finally {
    console.warn = origWarn;
  }
})();
const all = JSON.stringify(spec);
const runAt = spec.args.indexOf("--");
const run = spec.args.slice(runAt + 1);
const vols = run.flatMap((a, i) => (a === "-v" ? [run[i + 1]] : []));
const envs = run.flatMap((a, i) => (a === "-e" ? [run[i + 1]] : []));
{
  assert(spec.command === process.execPath && spec.args[0] === sbx.SANDBOX_RUNNER, "runs paw's launcher under the manager's node");
  assert(!all.includes(TOKEN) && !out.includes(TOKEN), "the token is NOWHERE in the LaunchSpec (args, env) or the printed warnings");
  assert(spec.args[spec.args.indexOf("--forward") + 1] === "on" && spec.args.indexOf("--forward") < runAt, "port forwarding is on by default (launcher flag, before the run argv)");
  assert(spec.args.includes("--token-file") && spec.args[spec.args.indexOf("--token-file") + 1] === tokenFile, "the launcher gets the token FILE path");
  assert(run[0] === "run" && run.includes("--rm") && run.includes("-t") && run.includes("--init"), "container run --rm -i -t --init");
  assert(envs.includes("CLAUDE_CODE_OAUTH_TOKEN") && envs.every((e) => !e.includes("=")), "-e passes NAMES only (values inherit from the launcher's env)");
  assert(vols.includes(`${folder}:${folder}`), "the agent's folder is mounted read-write at its own path");
  assert(vols.includes(`${sandboxClaudeDir(configPath)}:/paw/claude`), "its own claude config dir is mounted at /paw/claude");
  assert(vols.includes(`${cotalClone}:${sbx.SANDBOX_COTAL_MARKETPLACE}:ro`), "the pinned cotal-mesh clone (the plugin's seat + hooks) is mounted READ-ONLY at /paw/cotal-mesh");
  assert(!vols.some((v) => v.includes("node_modules")) && !run.includes("--plugin-dir"), "paw's node_modules is not mounted and no node_modules --plugin-dir is passed");
  assert(run.includes("--channels") && run[run.indexOf("--channels") + 1] === "plugin:cotal@cotal-mesh", "the VM's claude joins on the plugin channel");
  const known = JSON.parse(readFileSync(join(sandboxClaudeDir(configPath), "plugins", "known_marketplaces.json"), "utf8"))["cotal-mesh"];
  assert(known?.installLocation === sbx.SANDBOX_COTAL_MARKETPLACE && /^[0-9a-f]{40}$/.test(known?.source?.ref), "the VM's claude knows cotal-mesh, pinned, at the mounted clone");
  assert(vols.includes(`${join(root, ".cotal", "events")}:${join(root, ".cotal", "events")}`), "the event WAL dir is mounted, read-write");
  const sources = vols.map((v) => v.split(":")[0]);
  assert(!sources.some((s) => s === root || s === join(root, ".cotal") || s.startsWith(join(root, ".cotal", "auth"))), "no mount SOURCE is the cotal root, its .cotal or its auth dir (signer, every agent's creds)");
  const mirror = join(home, ".paw", "spaces", SPACE, "sandbox", "smoke", "creds");
  assert(vols.includes(`${mirror}:${credsDir}:ro`), "the creds dir path is served from this agent's own mirror, read-only");
  assert(readdirSync(mirror).join() === "smoke.uid1.creds" && readFileSync(join(mirror, "smoke.uid1.creds"), "utf8").includes("smoke-v1"), "…which holds only ITS creds file (not the sibling's)");
  assert(!vols.some((v) => v.startsWith(`${home}:`) || v.includes(".ssh") || v.startsWith(`${join(home, ".paw")}:`) || v.startsWith(`${join(home, ".claude")}:`)), "nothing else of $HOME (~/.ssh, ~/.paw, ~/.claude) is mounted");
  const vmEnv = spec.env ?? {};
  assert(vmEnv.COTAL_CONTROL_SOCKET === sbx.SANDBOX_CONTROL_SOCKET, "the control socket moves into the VM's /tmp");
  assert(vmEnv.CLAUDE_CONFIG_DIR === "/paw/claude" && vmEnv.IS_SANDBOX === "1", "CLAUDE_CONFIG_DIR + IS_SANDBOX for the VM");
  assert(vmEnv.COTAL_TLS === "1" && envs.includes("COTAL_TLS"), "the remote space's COTAL_TLS reaches the seat");
  assert(!envs.includes("COTAL_HOME") && !envs.includes("HOME") && !envs.includes("PATH"), "host-only env (HOME, PATH, COTAL_HOME) is not forwarded");
  assert(!run.includes("--mcp-config"), "no --mcp-config reaches the VM (shared host servers carry host secrets; the seat is the plugin's)");
  assert(run.includes("--session-id") && !run.includes("--resume"), "first boot: --session-id (no transcript in the sandbox store yet)");
  assert(/^paw-sbxremote-smoke-[0-9a-f]{6}$/.test(run[run.indexOf("--name") + 1]) && run.includes("paw.space=sbxremote") && run.includes("paw.agent=smoke"), "a fresh, labelled container id per launch");
  assert(run[run.indexOf("-w") + 1] === folder && run[run.indexOf("-m") + 1] === "2G", "workdir = its folder, memory = 2G");
  const seeded = JSON.parse(readFileSync(join(sandboxClaudeDir(configPath), ".claude.json"), "utf8"));
  assert(seeded.hasCompletedOnboarding === true && seeded.projects?.[folder]?.hasTrustDialogAccepted === true, "its .claude.json is seeded: onboarded, folder trusted");
  assert(JSON.parse(readFileSync(join(sandboxClaudeDir(configPath), "settings.json"), "utf8")).skipDangerousModePermissionPrompt === true, "its settings.json pre-accepts the bypass-mode dialog");
  // A transcript in the SANDBOX store → --resume; one only in the host's ~/.claude never counts.
  const proj = join(sandboxClaudeDir(configPath), "projects", folder.replace(/[^A-Za-z0-9_]/g, "-"));
  mkdirSync(proj, { recursive: true });
  writeFileSync(join(proj, "11111111-2222-3333-4444-555555555555.jsonl"), "{}\n");
  const again = pawConnector.buildLaunch({ space: SPACE, name: "smoke", configPath, workspaceRoot: root, servers: "tls://192.168.64.1:4222", creds: agentCreds });
  assert(again.args.includes("--resume"), "restart: --resume once the sandbox store holds the session");
}

console.log("the persistent home ($PAW_HOME/containers/<name>)");
{
  const homeDir = join(home, ".paw", "containers", "smoke");
  assert(sbx.sandboxHomeDir("smoke") === homeDir, "the home is $PAW_HOME/containers/<name>");
  assert(vols.includes(`${homeDir}:/root`), "…mounted read-write as the VM's /root");
  assert((statSync(homeDir).mode & 0o777) === 0o700 && (statSync(join(home, ".paw", "containers")).mode & 0o777) === 0o700, "…created 0700 (and its parent)");
  assert(readFileSync(join(home, ".paw", "containers", ".owners", "smoke"), "utf8").trim() === SPACE, "…claimed by its space, in an owner file outside the home");
  assert(readFileSync(join(homeDir, ".bashrc"), "utf8").includes(sbx.SANDBOX_BASH_ENV), "…seeded with a ~/.bashrc that sources the seat's BASH_ENV (interactive shells)");
  writeFileSync(join(homeDir, ".bashrc"), "# mine\n");
  writeFileSync(join(homeDir, ".env"), "NEON_API_KEY=neon-SECRET-sentinel\n", { mode: 0o600 });
  const relaunch = pawConnector.buildLaunch({ space: SPACE, name: "smoke", configPath, workspaceRoot: root, servers: "tls://192.168.64.1:4222", creds: agentCreds });
  assert(readFileSync(join(homeDir, ".bashrc"), "utf8") === "# mine\n", "the agent's own ~/.bashrc is never overwritten");
  assert(!JSON.stringify(relaunch).includes("neon-SECRET-sentinel"), "the agent's ~/.env secret is NOWHERE in the LaunchSpec");
  const stateDir = join(home, ".paw", "spaces", SPACE, "sandbox", "smoke");
  const seatFiles = readdirSync(join(stateDir, "seat")).map((f) => readFileSync(join(stateDir, "seat", f), "utf8")).join("");
  assert(!seatFiles.includes("neon-SECRET-sentinel") && !readFileSync(join(stateDir, "vm.env"), "utf8").includes("neon-SECRET-sentinel"), "…nor in the seat files or the VM env file paw writes");
  const r = relaunch.args.slice(relaunch.args.indexOf("--") + 1);
  const envFile = r[r.indexOf("--env-file") + 1];
  assert(envFile === join(stateDir, "vm.env") && !envFile.startsWith(join(stateDir, "seat")), "the VM's fixed env comes from a host --env-file, not mounted into the VM");
  const vmEnv = Object.fromEntries(readFileSync(envFile, "utf8").trim().split("\n").map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)]));
  assert(vmEnv.HOME === "/root" && vmEnv.NPM_CONFIG_PREFIX === "/root/.local" && vmEnv.CARGO_HOME === "/root/.cargo" && vmEnv.GOPATH === "/root/go" && vmEnv.BUN_INSTALL === "/root/.bun" && vmEnv.PNPM_HOME === "/root/.local/share/pnpm" && vmEnv.PIP_USER === "1" && vmEnv.PYTHONUSERBASE === "/root/.local", "installers default into the home (npm/pnpm/pip/cargo/go/bun)");
  assert(vmEnv.XDG_CONFIG_HOME === "/root/.config" && vmEnv.XDG_DATA_HOME === "/root/.local/share" && vmEnv.XDG_CACHE_HOME === "/root/.cache", "XDG config/data/cache live in the home");
  const path = vmEnv.PATH.split(":");
  assert(path[0] === "/root/.local/bin" && ["/root/node_modules/.bin", "/root/.cargo/bin", "/root/go/bin", "/root/.bun/bin", "/root/.local/share/pnpm"].every((d) => path.includes(d)) && path.indexOf("/usr/local/bin") > path.indexOf("/root/go/bin"), "PATH: the home's tool dirs first, the image's own (/usr/local/bin: node) after");
  assert(vmEnv.BASH_ENV === sbx.SANDBOX_BASH_ENV && existsSync(join(stateDir, "seat", "bashenv.sh")), "BASH_ENV points at the seat's rc file, which paw wrote");
  {
    const at = r.indexOf(sbx.readSandboxImage(configPath));
    const sh = r.slice(at + 1, at + 4);
    assert(sh[0] === "/bin/sh" && sh[1] === "-c" && sh[2]!.startsWith("mkdir -m 700 /tmp/cotal-control && exec "), "the VM command first makes the seat's private control-socket dir (cotal 0.192: 0700 only)");
    assert(r[at + 4] === "/usr/local/bin/claude", "the image's claude runs by absolute path (a ~/.local/bin/claude can't shadow it)");
  }
  const pf = r.indexOf("--append-system-prompt-file");
  const brief = pf !== -1 ? readFileSync(r[pf + 1], "utf8") : r[r.indexOf("--append-system-prompt") + 1];
  assert(brief.includes("YOU RUN IN A SANDBOX") && brief.includes("~/.env"), "the sandboxed seat's brief tells it about its persistent home and ~/.env");
  assert(brief.includes("/paw/claude/skills/handoff/handoff --to") && brief.includes("never put a secret in a DM"), "the sandboxed seat's brief tells it how to hand another agent a secret");
  // The rc file, run by a real bash: ~/.env exported, PATH prepended even after a profile reset it.
  const fakeRoot = join(home, "fake-vm-root");
  mkdirSync(fakeRoot);
  writeFileSync(join(fakeRoot, ".env"), "NEON_API_KEY=from-dotenv\n");
  const rc = join(home, "bashenv.sh");
  writeFileSync(rc, sbx.sandboxBashEnv().replaceAll("/root", fakeRoot));
  const b = spawnSync("/bin/bash", ["-c", 'PATH=/usr/bin:/bin; . "$BASH_ENV"; bash -c \'echo "$NEON_API_KEY|$PATH"\''], { encoding: "utf8", env: { HOME: fakeRoot, BASH_ENV: rc, PATH: "/usr/bin:/bin" } });
  assert(b.stdout.startsWith(`from-dotenv|${fakeRoot}/.local/bin:`), `bash with BASH_ENV: ~/.env exported to children, ~/.local/bin first on PATH${b.stderr ? ` (${b.stderr.trim()})` : ""}`);
  const nb = spawnSync("/bin/bash", ["-c", 'echo "[$NEON_API_KEY]"'], { encoding: "utf8", env: { HOME: join(home, "nowhere"), BASH_ENV: rc, PATH: "/usr/bin:/bin" } });
  assert(nb.status === 0 && nb.stdout.trim() === "[]", "no ~/.env ⇒ nothing sourced, no error");
  assert(readFileSync(join(homeDir, ".profile"), "utf8") === sbx.SANDBOX_SEED_PROFILE, "…and a ~/.profile that sends login shells (bash -l) through BASH_ENV");
}

console.log("~/.bashrc is honored by every bash in the VM (real bash, fake HOME)");
{
  // Seen live: fly's installer put flyctl in ~/.fly/bin and its PATH line in ~/.bashrc; `!fly auth login`
  // (bash -lc) said "fly: command not found" — neither a login shell nor BASH_ENV read ~/.bashrc.
  const rc = join(home, "bashrc-check", "bashenv.sh");
  mkdirSync(join(home, "bashrc-check"), { recursive: true });
  const seat = (text: string, root: string) => text.replaceAll(sbx.SANDBOX_BASH_ENV, rc).replaceAll("/root", root);
  writeFileSync(rc, sbx.sandboxBashEnv());
  let n = 0;
  /** A home as paw seeds it (+ the agent's own lines appended to ~/.bashrc, as an installer does). */
  const mkHome = (o: { bashrc?: string; profile?: boolean; env?: string } = {}): string => {
    const h = join(home, "bashrc-check", `h${n++}`);
    mkdirSync(join(h, ".fly", "bin"), { recursive: true });
    writeFileSync(join(h, ".fly", "bin", "flyx"), "#!/bin/sh\necho flyx-ran\n", { mode: 0o755 });
    writeFileSync(join(h, ".bashrc"), `${seat(sbx.SANDBOX_SEED_BASHRC, h)}${o.bashrc ?? ""}echo loaded >> "$HOME/rc-count"\n` + 'export FLYCTL_INSTALL="$HOME/.fly"; export PATH="$FLYCTL_INSTALL/bin:$PATH"\n');
    if (o.profile !== false) writeFileSync(join(h, ".profile"), seat(sbx.SANDBOX_SEED_PROFILE, h));
    if (o.env) writeFileSync(join(h, ".env"), o.env);
    return h;
  };
  const sh = (h: string, argv: string[], input?: string) => {
    if (existsSync(join(h, "rc-count"))) writeFileSync(join(h, "rc-count"), "");
    const r = spawnSync(argv[0], argv.slice(1), { encoding: "utf8", input, env: { HOME: h, BASH_ENV: rc, ENV: rc, PATH: "/usr/bin:/bin" } });
    const loads = existsSync(join(h, "rc-count")) ? readFileSync(join(h, "rc-count"), "utf8").split("\n").filter(Boolean).length : 0;
    return { out: r.stdout.trim(), err: r.stderr.trim(), status: r.status, loads };
  };
  const h = mkHome({ env: "TOKEN=from-env\n", bashrc: 'export TOKEN="rc-saw-$TOKEN"\n' });
  const flyx = `${h}/.fly/bin/flyx`;
  const lc = sh(h, ["/bin/bash", "-lc", 'command -v flyx; echo "$TOKEN"']);
  assert(lc.out === `${flyx}\nrc-saw-from-env` && lc.status === 0, `bash -lc (the !cmd shape): ~/.bashrc's PATH line resolves, after ~/.env (got ${JSON.stringify(lc.out)}${lc.err ? `, stderr ${lc.err}` : ""})`);
  assert(lc.loads === 1, `…~/.bashrc loaded ONCE although both ~/.profile and BASH_ENV lead to it (got ${lc.loads})`);
  const c = sh(h, ["/bin/bash", "-c", "command -v flyx"]);
  assert(c.out === flyx && c.loads === 1, `bash -c with BASH_ENV (claude's Bash tool): resolves, ~/.bashrc once (got ${JSON.stringify(c.out)}, ${c.loads})`);
  const l = sh(h, ["/bin/bash", "-l"], "command -v flyx\n");
  assert(l.out === flyx && l.loads === 1, `bash -l reading commands (paw sandbox shell's shape): resolves, ~/.bashrc once (got ${JSON.stringify(l.out)}, ${l.loads})`);
  const i = sh(h, ["/bin/bash", "-i", "-c", "command -v flyx"]);
  assert(i.out.endsWith(flyx) && i.loads === 1, `interactive bash (reads ~/.bashrc itself, which sources BASH_ENV): no recursion, once (got ${i.loads})`);
  const nested = sh(h, ["/bin/bash", "-c", "bash -c 'command -v flyx'"]);
  assert(nested.out === flyx && nested.loads === 2, `a child bash loads ~/.bashrc again (its functions/aliases aren't inherited) — once per shell (got ${nested.loads})`);
  const old = mkHome({ profile: false });
  const o = sh(old, ["/bin/bash", "-lc", "command -v flyx"]);
  assert(o.out === `${old}/.fly/bin/flyx` && o.loads === 1, `a home seeded before ~/.profile existed (the live ones): bash -lc still resolves via BASH_ENV (got ${JSON.stringify(o.out)})`);
  const broken = mkHome({ bashrc: "nosuchcmd_paw_check\nif then\n" });
  const bk = sh(broken, ["/bin/bash", "-c", "echo still-ran"]);
  assert(bk.out === "still-ran" && bk.status === 0 && /\.bashrc/.test(bk.err), `an error in ~/.bashrc shows on stderr (naming it) and the command still runs (stderr: ${bk.err.split("\n")[0]})`);
  const deb = mkHome({ bashrc: "case $- in *i*) ;; *) return;; esac\n" });
  const db = sh(deb, ["/bin/bash", "-c", "echo ran"]);
  assert(db.out === "ran" && db.status === 0 && db.err === "", "a Debian-style early `return` in ~/.bashrc just ends ~/.bashrc — no error, the command runs");
  if (existsSync("/bin/dash")) {
    const d = sh(h, ["/bin/dash", "-i"], "echo dash-ok\n");
    assert(d.out.includes("dash-ok") && d.loads === 0 && !/Bad substitution|bashrc/.test(d.err), `dash via ENV: PATH/~/.env only, ~/.bashrc (bash syntax) never sourced (stderr: ${JSON.stringify(d.err)})`);
  }
  // Seeding never touches the agent's own login files.
  const sbh = sbx.sandboxHomeDir("rcseed");
  mkdirSync(sbh, { recursive: true });
  writeFileSync(join(sbh, ".bash_profile"), "# mine\n");
  sbx.claimSandboxHome(SPACE, "rcseed");
  assert(!existsSync(join(sbh, ".profile")) && readFileSync(join(sbh, ".bash_profile"), "utf8") === "# mine\n", "an agent's own ~/.bash_profile: no ~/.profile seeded beside it (bash would ignore it), its file untouched");
  const sbp = sbx.sandboxHomeDir("rcseed2");
  mkdirSync(sbp, { recursive: true });
  writeFileSync(join(sbp, ".profile"), "# mine too\n");
  sbx.claimSandboxHome(SPACE, "rcseed2");
  assert(readFileSync(join(sbp, ".profile"), "utf8") === "# mine too\n", "an agent's own ~/.profile is never overwritten");
}
{
  // One home per NAME across spaces: another space's sandboxed "smoke" is refused, loud.
  const otherSpace = "sbxother";
  writeRemoteMesh({ space: otherSpace, server: "tls://192.168.64.1:4222", root, ts: new Date().toISOString() });
  mkdirSync(join(home, ".paw", "spaces", otherSpace, "personas"), { recursive: true });
  const otherPersona = join(home, ".paw", "spaces", otherSpace, "personas", "smoke.md");
  writeFileSync(otherPersona, `---\nname: smoke\npawCwd: ${folder}\nsandbox: container\n---\n`);
  assert(
    throwsLike(() => pawConnector.buildLaunch({ space: otherSpace, name: "smoke", configPath: otherPersona, workspaceRoot: root, servers: "tls://x:1", creds: agentCreds }), /home of sandboxed "smoke" on space "sbxremote"/),
    "a second space's sandboxed agent of the same name is refused (it would share the first's secrets)",
  );
  assert(throwsLike(() => sbx.assertSandboxable(otherSpace, "smoke", otherPersona), /share its secrets/), "…already at the CLI-side precheck");
}

console.log("a tunneled space (record `tunnel`): the VM's loopback relay, docs/notes/remote-mesh.md#sandboxed-and-kit-seats");
{
  const tunSpace = "sbxtun";
  writeRemoteMesh({ space: tunSpace, server: "tls://127.0.0.1:14999", root, tlsServername: "broker.test", tunnel: { wgConfig: join(home, "wg.conf"), target: "app.internal:4222" }, ts: new Date().toISOString() });
  mkdirSync(join(home, ".paw", "spaces", tunSpace, "personas"), { recursive: true });
  const tunPersona = join(home, ".paw", "spaces", tunSpace, "personas", "tunseat.md");
  writeFileSync(tunPersona, `---\nname: tunseat\npawCwd: ${folder}\nresume: 11111111-2222-3333-4444-555555555556\nsandbox: container\n---\n`);
  assert(sbx.assertSandboxable(tunSpace, "tunseat", tunPersona) === folder, "a tunneled remote space is sandboxable (no refusal)");
  const t = pawConnector.buildLaunch({ space: tunSpace, name: "tunseat", configPath: tunPersona, workspaceRoot: root, servers: "tls://127.0.0.1:14999", creds: agentCreds });
  const tr = t.args.slice(t.args.indexOf("--") + 1);
  const at = tr.indexOf(sbx.readSandboxImage(tunPersona));
  const sh = tr[at + 3]!;
  assert(tr[at + 1] === "/bin/sh" && tr[at + 2] === "-c" && tr[at + 4] === "/usr/local/bin/claude", "the seat still runs through the shell, then the image's claude");
  assert(sh.startsWith(`mkdir -m 700 /tmp/cotal-control && ( /bin/sh -c '${sbx.SANDBOX_LOOPBACK_KEEPER} `) && sh.includes(" /usr/local/bin/node /paw/seat/paw-vm-loopback.mjs 14999 ") && sh.endsWith('exec "$0" "$@"'), "…which starts the loopback relay on the tunnel's port under its keeper loop, detached, before exec", sh);
  assert(/did not start — the seat could never reach its broker/.test(sh) && /exit 1/.test(sh), "…and refuses to start the seat when the relay never listened");
  const tstate = join(home, ".paw", "spaces", tunSpace, "sandbox", "tunseat");
  assert(readFileSync(join(tstate, "seat", "paw-vm-loopback.mjs"), "utf8").includes("defaultGateway"), "the relay script is copied into the read-only seat dir");
  assert(t.args[t.args.indexOf("--no-forward") + 1] === "14999" && t.args.indexOf("--no-forward") < t.args.indexOf("--"), "the launcher never forwards the tunnel's port (--no-forward)");
  assert(sbx.sandboxSeatSh({ controlDir: true }) === 'mkdir -m 700 /tmp/cotal-control && exec "$0" "$@"', "an untunneled space's seat shell is unchanged");
  assert(!spec.args.includes("--no-forward"), "…and its launcher forwards every port as before");
  // The real shell, on this host: no /proc/net/route here, so the relay can't start — the seat must NOT start.
  const tdir = join(home, "shim-run");
  mkdirSync(tdir);
  const hostSh = sbx
    .sandboxSeatSh({ controlDir: false, tunnelPort: 14999 })
    .replaceAll("/usr/local/bin/node", process.execPath)
    .replaceAll("/paw/seat/paw-vm-loopback.mjs", join(REPO_ROOT, "bin", "paw-vm-loopback.mjs"))
    .replaceAll("/tmp/paw-vm-loopback", join(tdir, "lb"));
  const ran = spawnSync("/bin/sh", ["-c", hostSh, "/bin/echo", "SEAT-STARTED"], { encoding: "utf8", timeout: 30_000 });
  assert(ran.status === 1 && !ran.stdout.includes("SEAT-STARTED") && /did not start/.test(ran.stderr) && /proc\/net\/route|ENOENT/.test(ran.stderr), "a relay that can't start keeps the seat from starting, loud (its log on stderr)", `${ran.status} ${ran.stderr.slice(0, 300)}`);
  spawnSync("pkill", ["-f", join(tdir, "lb")]);

  // The keeper loop, on this host: a stand-in relay (listens on the port, writes its pid as the ready file) under the
  // real seat shell; killed (an agent's `pkill node`) → respawned with one loud line in the relay log.
  const kdir = join(home, "keeper-run");
  mkdirSync(kdir);
  const net = await import("node:net");
  const kport = await new Promise<number>((r) => {
    const s = net.createServer().listen(0, "127.0.0.1", () => {
      const p = (s.address() as import("node:net").AddressInfo).port;
      s.close(() => r(p));
    });
  });
  const stub = join(kdir, "relay.mjs");
  writeFileSync(stub, `import net from "node:net"; import fs from "node:fs";\nnet.createServer((s) => s.end("RELAY " + process.pid)).listen(Number(process.argv[2]), "127.0.0.1", () => fs.writeFileSync(process.argv[3], String(process.pid)));\n`);
  const keeperSh = sbx
    .sandboxSeatSh({ controlDir: false, tunnelPort: kport })
    .replaceAll("/usr/local/bin/node", process.execPath)
    .replaceAll("/paw/seat/paw-vm-loopback.mjs", stub)
    .replaceAll("/tmp/paw-vm-loopback", join(kdir, "lb"));
  assert(keeperSh.includes(`/bin/sh -c '${sbx.SANDBOX_LOOPBACK_KEEPER} `), "the relay runs under its keeper loop", keeperSh);
  const seat = spawnSync("/bin/sh", ["-c", keeperSh, "/bin/echo", "SEAT-STARTED"], { encoding: "utf8", timeout: 30_000 });
  const answer = () =>
    new Promise<string>((r) => {
      const c = net.connect({ host: "127.0.0.1", port: kport });
      c.on("data", (d) => (c.destroy(), r(String(d))));
      c.on("error", (e: NodeJS.ErrnoException) => r(e.code ?? e.message));
    });
  const first = Number(readFileSync(join(kdir, "lb.ready"), "utf8"));
  assert(seat.status === 0 && seat.stdout.includes("SEAT-STARTED") && (await answer()) === `RELAY ${first}`, "with a relay that listens, the seat starts and the relay answers", `${seat.status} ${seat.stderr}`);
  process.kill(first, "SIGKILL");
  let second = first;
  for (let i = 0; i < 50 && (second === first || !Number.isInteger(second)); i++) {
    await new Promise((r) => setTimeout(r, 100));
    second = Number(readFileSync(join(kdir, "lb.ready"), "utf8"));
  }
  const klog = readFileSync(join(kdir, "lb.log"), "utf8");
  assert(second !== first && (await answer()) === `RELAY ${second}`, "a killed relay is respawned by its keeper and answers again", `${first} → ${second}`);
  assert((klog.match(/relay exited \d+ — respawning in 1s/g) ?? []).length === 1, "…with one loud line in the relay's log", klog);
  spawnSync("pkill", ["-f", join(kdir, "lb")]);
  await new Promise((r) => setTimeout(r, 300));
  spawnSync("pkill", ["-f", stub]);
}

console.log("the operator's skills + plugins, read-only (src/sandbox-skills.ts)");
{
  const claude = join(home, ".claude");
  const sk = join(claude, "skills");
  const mk = (dir: string, files: Record<string, string>) => {
    for (const [f, body] of Object.entries(files)) {
      mkdirSync(join(dir, f, ".."), { recursive: true });
      writeFileSync(join(dir, f), body);
    }
    return dir;
  };
  mk(join(sk, "real-skill"), { "SKILL.md": "real" });
  mk(join(home, ".agents", "skills", "linked"), { "SKILL.md": "linked" });
  mk(join(home, "elsewhere", "abs"), { "SKILL.md": "abs" });
  symlinkSync("../../.agents/skills/linked", join(sk, "linked"));
  symlinkSync(join(home, "elsewhere", "abs"), join(sk, "abs"));
  symlinkSync(join(home, "no-such-skill"), join(sk, "gone"));
  symlinkSync("..", join(sk, "evil"));
  writeFileSync(join(claude, "SKILL.md"), "bait");
  writeFileSync(join(claude, ".credentials.json"), "CLAUDE-CREDS-SECRET");
  mk(join(sk, ".trash", "old"), { "SKILL.md": "trashed" });
  mk(join(sk, "notaskill"), { "README.md": "x" });
  const cache = join(claude, "plugins", "cache", "mk");
  const plug = (n: string, files: Record<string, string>) => mk(join(cache, n, "1.0.0"), { ".claude-plugin/plugin.json": JSON.stringify({ name: n }), ...files });
  plug("pure", { "skills/a/SKILL.md": "a" });
  plug("cmds", { "commands/c.md": "c", "agents/x.md": "x" });
  plug("hooky", { "skills/h/SKILL.md": "h", "hooks/hooks.json": "{}" });
  plug("mcpy", { "skills/m/SKILL.md": "m", ".mcp.json": "{}" });
  mk(join(cache, "chan", "1.0.0"), { ".claude-plugin/plugin.json": JSON.stringify({ name: "chan", channels: [{ server: "x" }] }), "skills/c/SKILL.md": "c" });
  plug("off", { "skills/o/SKILL.md": "o" });
  plug("projonly", { "skills/p/SKILL.md": "p" });
  const entry = (n: string, scope = "user") => [{ scope, installPath: join(cache, n, "1.0.0"), version: "1.0.0" }];
  writeFileSync(join(claude, "plugins", "installed_plugins.json"), JSON.stringify({ version: 2, plugins: Object.fromEntries(["pure", "cmds", "hooky", "mcpy", "chan", "off"].map((n) => [`${n}@mk`, entry(n)]).concat([["projonly@mk", entry("projonly", "project")], ["ghost@mk", [{ scope: "user", installPath: join(cache, "ghost", "9"), version: "9" }]]])) }));
  writeFileSync(join(claude, "settings.json"), JSON.stringify({ ...JSON.parse(readFileSync(join(claude, "settings.json"), "utf8")), enabledPlugins: { "pure@mk": true, "cmds@mk": true, "hooky@mk": true, "mcpy@mk": true, "chan@mk": true, "off@mk": false, "projonly@mk": true, "ghost@mk": true } }));

  const launchRun = (name: string, extra = "") => {
    const cp = persona(name, extra);
    const sp = pawConnector.buildLaunch({ space: SPACE, name, configPath: cp, workspaceRoot: root, servers: "tls://192.168.64.1:4222", creds: agentCreds });
    const r = sp.args.slice(sp.args.indexOf("--") + 1);
    return { cp, r, vols: r.flatMap((a, i) => (a === "-v" ? [r[i + 1]] : [])), pluginDirs: r.flatMap((a, i) => (a === "--plugin-dir" ? [r[i + 1]] : [])), state: join(home, ".paw", "spaces", SPACE, "sandbox", name) };
  };
  const off = launchRun("skoff", "sandboxSkills: false\n");
  const on = launchRun("skon");
  const added = on.vols.filter((v) => v.includes(":/paw/claude/skills/") || v.includes(":/paw/plugins/"));
  assert(on.vols.length - added.length === off.vols.length, "…and no other mount than those differs from a skills-off launch");
  const expected = [
    `${join(home, "elsewhere", "abs")}:/paw/claude/skills/abs:ro`,
    `${join(home, ".agents", "skills", "linked")}:/paw/claude/skills/linked:ro`,
    `${join(sk, "real-skill")}:/paw/claude/skills/real-skill:ro`,
    `${join(cache, "cmds", "1.0.0")}:/paw/plugins/cmds:ro`,
    `${join(cache, "pure", "1.0.0")}:/paw/plugins/pure:ro`,
  ];
  const exact = JSON.stringify([...added].sort()) === JSON.stringify([...expected].sort());
  assert(exact, `exactly the expected read-only skill/plugin mounts, symlinks resolved on the host${exact ? "" : ` (got ${added.join(" ")})`}`);
  assert(on.vols.indexOf(`${sandboxClaudeDir(on.cp)}:/paw/claude`) < on.vols.findIndex((v) => v.includes(":/paw/claude/skills/")), "…after /paw/claude, so they nest inside it");
  const fromClaude = on.vols.map((v) => v.split(":")[0]).filter((src) => src === claude || src.startsWith(`${claude}/`));
  assert(fromClaude.every((src) => src === join(sk, "real-skill") || src === cotalClone || src.startsWith(`${cache}/`)) && on.vols.filter((v) => v.startsWith(`${claude}`)).every((v) => v.endsWith(":ro")), "nothing of the host's ~/.claude but skill/plugin dirs, all :ro (no ~/.claude, credentials, settings, transcripts)");
  assert(!on.vols.some((v) => v.split(":")[0] === claude || v.includes(".trash") || v.includes("notaskill") || v.includes("gone") || v.includes("/hooky/") || v.includes("/mcpy/") || v.includes("/chan/") || v.includes("/off/") || v.includes("/projonly/")), ".trash, non-skills, dangling, ~/.claude itself, hook/MCP/channel plugins, disabled and project-scope ones are not mounted");
  const cotalPluginDir = off.pluginDirs;
  assert(JSON.stringify(on.pluginDirs.filter((d) => !cotalPluginDir.includes(d))) === JSON.stringify(["/paw/plugins/cmds", "/paw/plugins/pure"]), "pure plugins load via --plugin-dir at their in-VM path");
  const log = readFileSync(join(on.state, "launcher.log"), "utf8");
  assert(/skill gone NOT mounted — its target is missing/.test(log) && /skill evil NOT mounted — .*contains the host's claude config dir/.test(log), "a dangling symlink and one resolving to ~/.claude are skipped, logged in launcher.log");
  assert(/plugin hooky@mk NOT mounted — ships hooks/.test(log) && /plugin mcpy@mk NOT mounted — ships MCP servers/.test(log) && /plugin chan@mk NOT mounted — ships channels/.test(log) && /plugin ghost@mk NOT mounted — its installPath .* is missing/.test(log), "hook / MCP / channel plugins and a missing installPath are excluded and logged");
  const state = JSON.parse(readFileSync(join(on.state, "skills.json"), "utf8")) as { mounts: Array<{ name: string }>; skipped: Array<{ name: string }> };
  assert(state.mounts.length === 5 && state.skipped.some((x) => x.name === "hooky@mk"), "skills.json records what was mounted and skipped (paw sandbox ls)");
  const { readSkillsState } = await import("../src/commands/sandbox.ts");
  assert(readSkillsState(join(home, ".paw"), SPACE, "skon")?.mounts.length === 5, "…which `paw sandbox ls` reads");
  assert(!off.vols.some((v) => v.includes("/paw/claude/skills/") || v.includes("/paw/plugins/")) && /skills: off/.test(readFileSync(join(off.state, "launcher.log"), "utf8")), "sandboxSkills: false mounts none");
  const only = launchRun("skonly", "sandboxSkills: [linked, pure]\n");
  assert(only.vols.filter((v) => v.includes("/paw/claude/skills/") || v.includes("/paw/plugins/")).sort().join() === [`${join(home, ".agents", "skills", "linked")}:/paw/claude/skills/linked:ro`, `${join(cache, "pure", "1.0.0")}:/paw/plugins/pure:ro`].join(), "sandboxSkills: [linked, pure] mounts only those");
  assert(throwsLike(() => launchRun("sknope", "sandboxSkills: [nope]\n"), /sandboxSkills: names nope/), "an allow-list name that matches nothing throws");
  assert(throwsLike(() => launchRun("skbad", "sandboxSkills: yes\n"), /sandboxSkills: .*expected true, false or an inline list/), "a malformed sandboxSkills: throws");
  // The mount point the VM made in the agent's own skills dir (empty on the host) is cleaned; a real own skill is shadowed, logged.
  const ownSkills = join(sandboxClaudeDir(on.cp), "skills");
  mkdirSync(join(ownSkills, "abs"), { recursive: true });
  mk(join(ownSkills, "real-skill"), { "SKILL.md": "the agent's own" });
  mk(join(ownSkills, "mine"), { "SKILL.md": "mine" });
  launchRun("skon");
  assert(!existsSync(join(ownSkills, "abs")) && existsSync(join(ownSkills, "mine", "SKILL.md")), "empty mount points from the last launch are removed; the agent's own skills stay");
  assert(/own skill \/paw\/claude\/skills\/real-skill is shadowed/.test(readFileSync(join(on.state, "launcher.log"), "utf8")), "an own skill of the same name is shadowed by the operator's, logged");
}

console.log("the VM's own MCP servers (sandboxOwnMcp)");
{
  const launchRun = (name: string, extra = "") => {
    const cp = persona(name, extra);
    const sp = pawConnector.buildLaunch({ space: SPACE, name, configPath: cp, workspaceRoot: root, servers: "tls://192.168.64.1:4222", creds: agentCreds });
    return { cp, r: sp.args.slice(sp.args.indexOf("--") + 1) };
  };
  const own = launchRun("mcpown");
  assert(!own.r.includes("--strict-mcp-config") && !own.r.includes("--mcp-config"), "default: no --strict-mcp-config (the VM's user/project servers load), no host --mcp-config");
  const settings = JSON.parse(readFileSync(join(sandboxClaudeDir(own.cp), "settings.json"), "utf8"));
  assert(settings.enableAllProjectMcpServers === true && settings.disableClaudeAiConnectors === true, "its settings.json pre-approves the folder's .mcp.json and keeps claude.ai connectors off");
  assert(throwsLike(() => launchRun("mcpstrict", "sandboxOwnMcp: false\n"), /sandboxOwnMcp: false/), "sandboxOwnMcp: false (strict, which drops the plugin seat) is refused");
  assert(throwsLike(() => launchRun("mcpbad", "sandboxOwnMcp: maybe\n"), /sandboxOwnMcp/), "a bad sandboxOwnMcp: throws");
  assert(spec.args.includes("--strict-mcp-config") === false, "the main smoke launch dropped it too");
}

console.log("host paths");
{
  assert(sbx.sandboxHostPath("ag", join(home, "p.md"), "/root/.paw-github/claude-settings.json") === join(sbx.sandboxHomeDir("ag"), ".paw-github", "claude-settings.json"), "a VM-HOME path in a persona --settings maps to the agent's host home");
  assert(sbx.sandboxHostPath("ag", join(home, "p.md"), "/Users/x/s.json") === "/Users/x/s.json", "a host path stays");
  assert(sbx.nodeModulesRoot("/r/node_modules/.pnpm/x/node_modules/y/dist/a.cjs") === "/r/node_modules", "the TOPMOST node_modules is the mount");
}

console.log("refusals");
{
  const launch = (name: string, space = SPACE, extra = "") =>
    pawConnector.buildLaunch({ space, name, configPath: persona(name, extra), workspaceRoot: root, servers: "tls://x:1", creds: agentCreds });
  assert(throwsLike(() => sbx.assertSandboxSpace("paw", "x"), /LOCAL space.*127\.0\.0\.1/), "a local space is refused (its broker is 127.0.0.1-only)");
  mkdirSync(join(home, ".paw", "spaces", "localsp", "personas"), { recursive: true });
  writeFileSync(join(home, ".paw", "spaces", "localsp", "personas", "l.md"), `---\nname: l\npawCwd: ${folder}\nsandbox: container\n---\n`);
  assert(
    throwsLike(() => pawConnector.buildLaunch({ space: "localsp", name: "l", configPath: join(home, ".paw", "spaces", "localsp", "personas", "l.md"), workspaceRoot: root }), /LOCAL space/),
    "…and the manager-side buildLaunch refuses it too",
  );
  for (const h of ["acp", "hermes", "codex", "opencode"])
    assert(throwsLike(() => launch(`h-${h}`, SPACE, `agent: ${h}\n`), /only claude and kit agents run in a sandbox.*unsandboxed/), `agent: ${h} is refused (it would run on the host, unsandboxed)`);
  assert(throwsLike(() => launch("kitty", SPACE, "agent: kit\n"), /not claude — the claude connector won't launch it/), "the claude connector never wraps a kit persona (kit's own connector does — check:sandbox-kit)");
  assert(throwsLike(() => launch("hl", SPACE, "headless: true\n"), /headless/), "headless is refused (the hub's host socket)");
  writeFileSync(join(personas, "nocwd.md"), "---\nname: nocwd\nsandbox: container\n---\n");
  assert(
    throwsLike(() => pawConnector.buildLaunch({ space: SPACE, name: "nocwd", configPath: join(personas, "nocwd.md"), workspaceRoot: root }), /no pawCwd:/),
    "no pawCwd: in the persona is refused",
  );
  chmodSync(tokenFile, 0o644);
  assert(throwsLike(() => launch("tok1"), /readable by others/), "a token file readable by others is refused");
  chmodSync(tokenFile, 0o600);
  process.env.PAW_CLAUDE_TOKEN_FILE = join(home, "missing-token");
  assert(throwsLike(() => launch("tok2"), /does not exist.*setup-token/), "a missing token file is refused, with how to make one");
  writeFileSync(join(home, "empty-token"), "", { mode: 0o600 });
  process.env.PAW_CLAUDE_TOKEN_FILE = join(home, "empty-token");
  assert(throwsLike(() => launch("tok3"), /is empty/), "an empty token file is refused");
  delete process.env.PAW_CLAUDE_TOKEN_FILE;
  process.env.PAW_CONTAINER = join(home, "no-such-container");
  assert(throwsLike(() => launch("bin1"), /PAW_CONTAINER=.*not an executable/), "a PAW_CONTAINER that isn't executable is refused");
  delete process.env.PAW_CONTAINER;
  const savedPath = process.env.PATH;
  process.env.PATH = "/usr/bin:/bin";
  assert(throwsLike(() => sbx.containerBin(), /not on PATH.*signed release/), "no `container` on PATH is refused, with the install");
  process.env.PATH = savedPath;
}

console.log("container ls parsing");
{
  const rows = sbx.parseContainerList(
    JSON.stringify([
      { configuration: { id: "paw-s-a-1", labels: { "paw.space": "s", "paw.agent": "a" }, resources: { memoryInBytes: 2147483648 } }, status: { state: "running", networks: [{ ipv4Address: "192.168.64.9/24" }] } },
      { configuration: { id: "other", labels: {} }, status: { state: "running" } },
    ]),
  );
  assert(rows.length === 1 && rows[0].agent === "a" && rows[0].space === "s" && rows[0].memoryBytes === 2147483648 && rows[0].ip === "192.168.64.9/24", "only paw-labelled containers, with agent/space/memory/ip");
}

console.log("the launcher (bin/paw-sandbox-run.mjs) against a fake container");
{
  writeFileSync(lsJson, JSON.stringify([{ configuration: { id: "paw-sbxremote-smoke-old000", labels: { "paw.space": SPACE, "paw.agent": "smoke" } } }]));
  writeFileSync(fakeLog, "");
  const cname = run[run.indexOf("--name") + 1];
  const child = spawn(process.execPath, spec.args, { env: { ...process.env, ...spec.env }, stdio: ["ignore", "pipe", "pipe"] });
  let printed = "";
  child.stdout.on("data", (d) => (printed += d));
  child.stderr.on("data", (d) => (printed += d));
  const until = async (pred: () => boolean, ms: number) => {
    for (const end = Date.now() + ms; Date.now() < end && !pred(); ) await new Promise((r) => setTimeout(r, 100));
    return pred();
  };
  const log = () => readFileSync(fakeLog, "utf8");
  assert(await until(() => log().includes("token-in-env:"), 10_000), "the launcher started `container run`");
  assert(log().includes("argv: delete --force paw-sbxremote-smoke-old000"), "a leftover container of the same agent is removed first");
  assert(log().includes(`token-in-env: ${TOKEN}`), "the token reached `container run` through its ENV");
  assert(!log().split("\n").filter((l) => l.startsWith("argv:")).some((l) => l.includes(TOKEN)), "…and never through any argv");
  const ps = spawnSync("/bin/ps", ["-A", "-o", "command="], { encoding: "utf8" }).stdout;
  assert(!ps.includes(TOKEN), "no process on this machine shows the token in its command line");
  // The manager renews creds by an atomic rename; the launcher must carry the new file into the mirror.
  const mirrored = join(home, ".paw", "spaces", SPACE, "sandbox", "smoke", "creds", "smoke.uid1.creds");
  writeFileSync(`${agentCreds}.new`, "-----BEGIN NATS USER JWT----- smoke-v2", { mode: 0o600 });
  renameSync(`${agentCreds}.new`, agentCreds);
  assert(await until(() => readFileSync(mirrored, "utf8").includes("smoke-v2"), 12_000), "a renewed creds file (atomic rename on the host) reaches the mirror within seconds");
  child.kill("SIGTERM");
  assert(await until(() => log().includes(`argv: stop --time 2 ${cname}`) && log().includes(`argv: delete --force ${cname}`), 10_000), "SIGTERM → a detached `container stop` + `delete --force` of THIS launch's container");
  assert(await until(() => child.exitCode !== null, 10_000), "…and the launcher exits with the run CLI");
  assert(!printed.includes(TOKEN), "the launcher printed nothing carrying the token");
  const bad = spawnSync(process.execPath, [sbx.SANDBOX_RUNNER, "--container", fake, "--token-file", join(home, "nope"), "--name", "n", "--space", "s", "--agent", "a", "--log", join(home, "l.log"), "--", "run"], { encoding: "utf8" });
  assert(bad.status === 2 && /can't read the Claude OAuth token file/.test(bad.stderr), "an unreadable token file fails the launch loud");
}

console.log("the VM's cotal plugin: a complete patched cache + claude's install record, or no launch (2026-12-04)");
{
  const { assertCotalPlugin, pluginCacheDir } = await import("../src/cotal-plugin.ts");
  const { claudeDirs } = await import("../src/claude-dirs.ts");
  const plugin = assertCotalPlugin(claudeDirs());
  const claudeDir = sandboxClaudeDir(configPath);
  const cache = pluginCacheDir(claudeDir, plugin.version);
  const patched = (f: string) => readFileSync(join(cache, f)).equals(readFileSync(new URL(`../node_modules/@cotal-ai/connector-claude-code/${f}`, import.meta.url)));
  const installed = () => JSON.parse(readFileSync(join(claudeDir, "plugins", "installed_plugins.json"), "utf8")).plugins["cotal@cotal-mesh"];
  const rec = installed();
  assert(
    Array.isArray(rec) && rec.length === 1 && rec[0].scope === "user" && rec[0].installPath === `/paw/claude/plugins/cache/cotal-mesh/cotal/${plugin.version}` && rec[0].version === plugin.version && rec[0].gitCommitSha === plugin.sha,
    "the launch records cotal@cotal-mesh as installed at its VM cache path (claude 2.1.304 skips an unrecorded plugin: plugin-cache-miss)",
  );
  assert(existsSync(join(cache, ".mcp.json")) && existsSync(join(cache, "hooks", "hooks.json")) && existsSync(join(cache, ".claude-plugin", "plugin.json")) && patched("dist/seat.cjs") && patched("dist/mcp.cjs"), "…and its cache is the whole plugin, runtime patched");
  assert(spec.args.includes("--plugin-cache") && spec.args[spec.args.indexOf("--plugin-cache") + 1] === cache, "the launcher is told the cache to re-check right before `container run`");

  const relaunch = () => pawConnector.buildLaunch({ space: SPACE, name: "smoke", configPath, workspaceRoot: root, servers: "tls://192.168.64.1:4222", creds: agentCreds });
  // Another plugin claude recorded itself survives; a stale cotal entry is replaced.
  const file = join(claudeDir, "plugins", "installed_plugins.json");
  const o = JSON.parse(readFileSync(file, "utf8"));
  o.plugins["other@mk"] = [{ scope: "user", installPath: "/paw/claude/plugins/cache/mk/other/1" }];
  o.plugins["cotal@cotal-mesh"] = [{ scope: "user", installPath: "/elsewhere" }];
  writeFileSync(file, JSON.stringify(o));
  relaunch();
  const after = JSON.parse(readFileSync(file, "utf8")).plugins;
  assert(after["other@mk"]?.[0]?.installPath === "/paw/claude/plugins/cache/mk/other/1" && after["cotal@cotal-mesh"][0].installPath === rec[0].installPath, "a stale cotal record is rewritten, other plugins' records kept");

  // The live VMs' cache held only LICENSE: a half-gone copy is rebuilt whole, never patched around.
  for (const e of readdirSync(cache)) if (e !== "LICENSE") rmSync(join(cache, e), { recursive: true, force: true });
  writeFileSync(join(cache, "LICENSE"), "x");
  relaunch();
  assert(existsSync(join(cache, ".mcp.json")) && existsSync(join(cache, ".claude-plugin", "plugin.json")) && patched("dist/seat.cjs") && !existsSync(`${cache}.paw-${process.pid}.staging`) && !existsSync(`${cache}.paw-${process.pid}.old`), "a cache holding only LICENSE is rebuilt whole (staged + swapped in, nothing left beside it)");

  // A runtime bundle that is neither the clone's nor paw's: refused, and the launch with it.
  writeFileSync(join(cache, "dist", "seat.cjs"), "// someone else's seat");
  assert(throwsLike(relaunch, /neither the pinned cotal .* clone's nor paw's patched copy/), "a foreign dist/seat.cjs refuses the launch");
  rmSync(cache, { recursive: true });
  relaunch();
  assert(patched("dist/seat.cjs"), "with that cache removed, the next launch writes it again");

  // A record paw can't parse as claude's v2 file: refused, never overwritten blind.
  writeFileSync(file, JSON.stringify({ version: 1, plugins: [] }));
  assert(throwsLike(relaunch, /not claude's installed_plugins.json v2/), "an installed_plugins.json that is not claude's v2 shape refuses the launch");
  rmSync(file);
  relaunch();
  assert(installed()?.[0]?.installPath === rec[0].installPath, "…and with none at all, the launch writes it");

  // The last gate: the launcher itself refuses a cache that lost its seat between the build and `container run`.
  const bare = join(home, "bare-cache");
  mkdirSync(join(bare, "dist"), { recursive: true });
  writeFileSync(join(bare, "LICENSE"), "x");
  const lacking = spawnSync(process.execPath, [sbx.SANDBOX_RUNNER, "--container", fake, "--token-file", tokenFile, "--plugin-cache", bare, "--name", "n", "--space", "s", "--agent", "a", "--log", join(home, "pc.log"), "--", "run"], { encoding: "utf8" });
  assert(lacking.status === 2 && /cotal plugin cache .* lacks .*dist\/seat\.cjs.*would start no mesh seat/.test(lacking.stderr) && /FAILED: .*dist\/seat\.cjs/.test(readFileSync(join(home, "pc.log"), "utf8")), "the launcher refuses `container run` when the cache lacks dist/seat.cjs (FAILED line, exit 2)");
}

console.log("paw stop's reap");
{
  const row = { configuration: { id: "paw-sbxremote-smoke-zzz111", labels: { "paw.space": SPACE, "paw.agent": "smoke" } }, status: { state: "running" } };
  writeFileSync(lsJson, JSON.stringify([row]));
  setTimeout(() => writeFileSync(lsJson, "[]"), 700);
  assert((await sbx.reapSandbox(SPACE, "smoke", 5_000)).length === 0, "a VM that goes down within the window needs no force");
  writeFileSync(lsJson, JSON.stringify([row]));
  writeFileSync(fakeLog, "");
  const forced = await sbx.reapSandbox(SPACE, "smoke", 600);
  assert(forced.join() === "paw-sbxremote-smoke-zzz111" && readFileSync(fakeLog, "utf8").includes("argv: delete --force paw-sbxremote-smoke-zzz111"), "one that outlives it is force-deleted (and named)");
  writeFileSync(lsJson, "[]");
}

console.log("paw rename carries the home; paw rm keeps it");
{
  const { renameAgentOnDisk } = await import("../src/rename.ts");
  const { sandboxHomeKept } = await import("../src/rm.ts");
  const c = join(home, ".paw", "containers");
  renameAgentOnDisk(SPACE, folder, "smoke2", "smoke");
  assert(!existsSync(join(c, "smoke")) && readFileSync(join(c, "smoke2", ".env"), "utf8").includes("neon-SECRET-sentinel"), "rename moves containers/<old> → containers/<new>, ~/.env inside");
  assert(readFileSync(join(c, ".owners", "smoke2"), "utf8").trim() === SPACE && !existsSync(join(c, ".owners", "smoke")), "…and its owner claim");
  mkdirSync(join(c, "taken"), { recursive: true });
  assert(throwsLike(() => renameAgentOnDisk(SPACE, folder, "taken", "smoke2"), /containers\/taken already exists/), "a rename onto an existing home is refused loud");
  assert(existsSync(personaFilePath(SPACE, "smoke2")) && existsSync(join(c, "smoke2")), "…and leaves the agent exactly as it was");
  renameAgentOnDisk(SPACE, folder, "smoke", "smoke2");
  const kept = sandboxHomeKept(SPACE, "smoke", personaFilePath(SPACE, "smoke")).join("\n");
  assert(kept.includes(join(c, "smoke")) && kept.includes(`rm -rf ${join(c, "smoke")} ${join(c, ".owners", "smoke")}`), "paw rm names the kept home and how to delete it");
  assert(sandboxHomeKept(SPACE, "keys", personaFilePath(SPACE, "keys")).length === 0, "…and says nothing for an agent that never launched (no home)");
}

console.log("apiserver install root (bin/paw-container-root.mjs) — diagnosed, never edited");
{
  const cr = await import("../bin/paw-container-root.mjs");
  // A real-shaped install: <root>/bin/container + the network plugin, reached through a ~/.local/bin symlink.
  const real = join(home, "opt", "container");
  mkdirSync(join(real, "bin"), { recursive: true });
  mkdirSync(join(real, "libexec", "container", "plugins", cr.NETWORK_PLUGIN), { recursive: true });
  writeFileSync(join(real, "bin", "container"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(real, "bin", "container"), 0o755);
  const linkDir = join(home, "dotlocal", "bin");
  mkdirSync(linkDir, { recursive: true });
  symlinkSync(join(real, "bin", "container"), join(linkDir, "container"));
  const viaLink = join(linkDir, "container");
  const plistDir = join(home, "appsupport", "apiserver");
  mkdirSync(plistDir, { recursive: true });
  const plist = join(plistDir, "apiserver.plist");
  const writePlist = (env: Record<string, string>) => {
    const tmp = `${plist}.json`;
    writeFileSync(tmp, JSON.stringify({ Label: "com.apple.container.apiserver", ProgramArguments: [join(real, "bin", "container-apiserver"), "start"], EnvironmentVariables: env }));
    const r = spawnSync("plutil", ["-convert", "xml1", "-o", plist, tmp]);
    if (r.status !== 0) throw new Error(`plutil failed: ${r.stderr}`);
  };

  assert(cr.diagnoseInstallRoot({ bin: viaLink, plistPath: plist }) === undefined, "no plist (services never started) → nothing to judge");
  assert(cr.installRootOf(viaLink) === real, "the install root comes from the realpath of `container`, not the symlink's dir");
  assert(cr.systemStartCommand(real) === `${join(real, "bin", "container")} system start --install-root ${real}`, "the start command is the real binary with --install-root");

  writePlist({ CONTAINER_INSTALL_ROOT: real, CONTAINER_APP_ROOT: join(home, "appsupport") });
  assert(cr.diagnoseInstallRoot({ bin: viaLink, plistPath: plist }) === undefined, "a root that has the network plugin is fine");

  const bad = join(home, "dotlocal"); // what `container system start` through the symlink records
  writePlist({ CONTAINER_INSTALL_ROOT: bad, CONTAINER_APP_ROOT: join(home, "appsupport") });
  const before = readFileSync(plist);
  const msg = cr.diagnoseInstallRoot({ bin: viaLink, plistPath: plist, uid: 501 }) ?? "";
  assert(msg.includes(`CONTAINER_INSTALL_ROOT=${bad}`) && msg.includes(cr.networkPluginDir(bad)), "a wrong root is named with the missing plugin dir");
  assert(msg.includes(`the install root is ${real}`) && msg.includes(cr.systemStartCommand(real)), "…with the realpath root and the exact `system start --install-root` fix");
  assert(msg.includes(`plutil -replace EnvironmentVariables.CONTAINER_INSTALL_ROOT -string '${real}' '${plist}'`) && msg.includes("launchctl bootout gui/501/com.apple.container.apiserver") && msg.includes(`launchctl bootstrap gui/501 '${plist}'`), "…or the plutil + bootout/bootstrap edit");
  assert(throwsLike(() => sbx.assertSandboxHostReady(undefined, { ...process.env, PATH: `${linkDir}:/usr/bin:/bin` }, { plistPath: plist, outsideGui: true }), /wrong install root/), "assertSandboxHostReady says it OVER SSH too (outsideGuiSession skips only the status probes)");
  assert(throwsLike(() => sbx.assertSandboxHostReady(undefined, { ...process.env, PATH: `${linkDir}:/usr/bin:/bin` }, { plistPath: plist, outsideGui: false }), /wrong install root/), "…and in the login session, before a `system status` that would just time out");
  assert(throwsLike(() => sbx.assertSandboxHostReady(undefined, { ...process.env, PATH: "/usr/bin:/bin" }, { plistPath: plist, outsideGui: true }), new RegExp(`CONTAINER_INSTALL_ROOT=${bad}.*\\n.*not on this PATH`)), "an ssh shell without `container` on PATH still names the bad root");
  assert(Buffer.compare(before, readFileSync(plist)) === 0, "the plist is never modified");

  rmSync(join(real, "libexec"), { recursive: true });
  assert(/install itself is incomplete/.test(cr.diagnoseInstallRoot({ bin: viaLink, plistPath: plist }) ?? ""), "a real root without the plugin either says the install is incomplete, never a fix that can't work");

  writePlist({ CONTAINER_APP_ROOT: join(home, "appsupport") });
  assert(cr.diagnoseInstallRoot({ bin: viaLink, plistPath: plist }) === undefined, "a plist that records no install root is not judged (no guessed root)");
  writePlist({ CONTAINER_INSTALL_ROOT: real });
  mkdirSync(join(real, "libexec", "container", "plugins", cr.NETWORK_PLUGIN), { recursive: true });
  let ok = true;
  try {
    sbx.assertSandboxHostReady(undefined, { ...process.env, PATH: `${linkDir}:/usr/bin:/bin` }, { plistPath: plist, outsideGui: true });
  } catch {
    ok = false;
  }
  assert(ok, "a good root passes the ssh-side check");

  const bare = /`container system start`/;
  const sources = ["src/sandbox.ts", "bin/paw-sandbox-run.mjs"].map((f) => readFileSync(join(import.meta.dirname, "..", f), "utf8"));
  assert(sources.every((s) => !bare.test(s)), "paw's own messages never suggest a bare `container system start` (the real binary + --install-root)");
}

console.log("apiserver not registered (after a reboot) → paw starts it once, with the root it already has");
{
  const cr = await import("../bin/paw-container-root.mjs");
  const base = join(home, "autostart");
  const real = join(base, "opt", "container");
  const other = join(base, "opt", "other-container");
  for (const r of [real, other]) mkdirSync(join(r, "libexec", "container", "plugins", cr.NETWORK_PLUGIN), { recursive: true });
  mkdirSync(join(real, "bin"), { recursive: true });
  // `system status` reads $STATE/up; `system start` sets it unless FAKE_START says otherwise. Every call is logged as "$0 $*".
  writeFileSync(
    join(real, "bin", "container"),
    `#!/bin/sh
echo "$0 $*" >> "$FAKE_LOG"
case "$1 $2" in
  "system status") [ -f "$FAKE_STATE/up" ] && { echo "apiserver is running"; exit 0; }; echo "\${FAKE_STATUS_MSG:-apiserver is not running and not registered with launchd}" >&2; exit 1 ;;
  "system start") case "$FAKE_START" in
      fail) echo "Error: failed to bootstrap com.apple.container.apiserver: Input/output error" >&2; exit 1 ;;
      noop) echo "Verifying apiserver is running..."; exit 0 ;;
      *) touch "$FAKE_STATE/up"; echo "Verifying apiserver is running..."; exit 0 ;;
    esac ;;
  "image inspect") exit 0 ;;
esac
`,
  );
  chmodSync(join(real, "bin", "container"), 0o755);
  const linkDir = join(base, "dotlocal", "bin");
  mkdirSync(linkDir, { recursive: true });
  symlinkSync(join(real, "bin", "container"), join(linkDir, "container"));
  const plist = join(base, "apiserver.plist");
  const writePlist = (root: string) => {
    const tmp = `${plist}.json`;
    writeFileSync(tmp, JSON.stringify({ Label: "com.apple.container.apiserver", EnvironmentVariables: { CONTAINER_INSTALL_ROOT: root } }));
    const r = spawnSync("plutil", ["-convert", "xml1", "-o", plist, tmp]);
    if (r.status !== 0) throw new Error(`plutil failed: ${r.stderr}`);
  };
  const sandboxUrl = new URL("../src/sandbox.ts", import.meta.url).href;
  let n = 0;
  // One fresh process per scenario (the start is once per PROCESS); `calls` = how many wakes that process does.
  const run = (o: { outsideGui?: boolean; start?: string; statusMsg?: string; calls?: number }) => {
    const state = join(base, `state-${++n}`);
    mkdirSync(state);
    const log = join(state, "calls.log");
    writeFileSync(log, "");
    const code = `const sbx = await import(${JSON.stringify(sandboxUrl)});
const out = [];
for (let i = 0; i < ${o.calls ?? 1}; i++) {
  try { sbx.assertSandboxHostReady(undefined, process.env, { plistPath: ${JSON.stringify(plist)}, outsideGui: ${o.outsideGui ?? false} }); out.push("ok"); }
  catch (e) { out.push(e.message); }
}
console.log(JSON.stringify(out));`;
    const r = spawnSync(process.execPath, ["--input-type=module", "-e", code], {
      encoding: "utf8",
      env: { ...process.env, PATH: `${linkDir}:/usr/bin:/bin`, PAW_CONTAINER: "", FAKE_LOG: log, FAKE_STATE: state, FAKE_START: o.start ?? "", FAKE_STATUS_MSG: o.statusMsg ?? "" },
    });
    if (r.status !== 0) throw new Error(`driver failed: ${r.stderr}`);
    const calls = readFileSync(log, "utf8").split("\n").filter(Boolean);
    return { results: JSON.parse(r.stdout) as string[], stderr: r.stderr, calls, starts: calls.filter((c) => c.includes(" system start")) };
  };
  const startLine = `${join(real, "bin", "container")} system start --install-root ${real} --disable-kernel-install`;

  writePlist(real);
  const ok = run({});
  assert(ok.starts.length === 1 && ok.starts[0] === startLine, "not registered → `system start` with the REAL binary and its realpath root (not the ~/.local symlink's)");
  assert(ok.results[0] === "ok" && ok.calls.filter((c) => c.endsWith("system status")).length === 2 && ok.calls.some((c) => c.includes("image inspect")), "…status re-probed, and the launch proceeds (image check reached, no error)");
  assert(ok.stderr.includes("paw: started Apple container's apiserver (it wasn't running — after a reboot?)"), "…and says so in one line");

  const failed = run({ start: "fail" });
  assert(failed.starts.length === 1 && /`container system status` failed — start it with .*system start --install-root/.test(failed.results[0]) && failed.results[0].includes("Input/output error"), "start fails → the loud status error, with the start's own output");
  assert(!failed.calls.some((c) => c.includes("image inspect")), "…and nothing past it runs");

  const still = run({ start: "noop", calls: 2 });
  assert(/status still fails: apiserver is not running/.test(still.results[0]), "start 'succeeds' but status still fails → loud, with both outputs");
  assert(still.starts.length === 1 && /start it with/.test(still.results[1]), "…and a second wake in the same process does NOT start it again (once per process)");

  const timeout = run({ statusMsg: "XPC connection error: Connection invalid (timeout)" });
  assert(timeout.starts.length === 0 && /timeout/.test(timeout.results[0]), "any other status failure → no start, the loud error as before");

  writePlist(join(base, "dotlocal"));
  const wrong = run({});
  assert(wrong.starts.length === 0 && /wrong install root/.test(wrong.results[0]) && wrong.calls.length === 0, "a wrong-root registration → the #116 diagnosis, `system start` never called (not even status)");

  writePlist(other);
  const elsewhere = run({});
  assert(elsewhere.starts.length === 0 && elsewhere.results[0].includes(`CONTAINER_INSTALL_ROOT=${other}`) && /won't re-register it under another root/.test(elsewhere.results[0]), "a plist naming ANOTHER (working) root → loud, never re-registered under this binary's root");

  writePlist(real);
  const ssh = run({ outsideGui: true });
  assert(ssh.results[0] === "ok" && ssh.calls.length === 0, "over ssh → neither status nor start is run");

  rmSync(plist);
  const fresh = run({});
  assert(fresh.starts.length === 1 && fresh.results[0] === "ok", "no plist at all (never started here) → started with the binary's own root");
}

console.log("sandbox image recipe");
{
  const cf = readFileSync(sbx.CONTAINERFILE, "utf8");
  assert(/FROM docker\.io\/library\/node:\d+\.\d+\.\d+-bookworm-slim@sha256:[0-9a-f]{64}/.test(cf), "the base image is pinned by version AND digest");
  assert(/CLAUDE_CODE_VERSION=\d+\.\d+\.\d+/.test(cf), "claude code is pinned to an exact version");
  assert(existsSync(sbx.SANDBOX_RUNNER), "the launcher ships in bin/ (part of every release)");
}

console.log = origLog;
console.log(failures ? `\n${failures} FAILED` : "\ncheck:sandbox passed");
process.exit(failures ? 1 : 0);
