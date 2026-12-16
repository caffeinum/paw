/**
 * check:web-record — `paw web` follows its space's remote record (src/web-record-watch.ts).
 *
 * Hermetic: a temp PAW_HOME and a test space, no broker, no launchd. Proves the dial facts (server, tlsServername,
 * tunnel, signer root, local ⇔ remote) are what count and nothing else does (human, flyApp, ts); under the web job's launchd label
 * a dial change is ONE line and an exit (a real child process, its exit code); in a terminal it is one loud line and
 * the process keeps serving; an unparsable or unstat-able (EACCES) record is a loud line, never a crash; the default
 * baseline is broker-guard-nats' import-time read; web.ts starts following before it dials.
 */
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { RemoteMesh } from "../src/remote-mesh.ts";

const home = realpathSync(mkdtempSync(join(tmpdir(), "paw-web-record-")));
process.env.PAW_HOME = home;
const space = `test-webrec-${process.pid}`;
process.env.PAW_SPACE = space;
process.env.PAW_RELEASE = "dev";

const rm = await import("../src/remote-mesh.ts");
const { dialFacts, followDialRecord, underWebJob } = await import("../src/web-record-watch.ts");

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const root = home;
const base: RemoteMesh = { space, server: "tls://broker.example.test:4222", root, ts: new Date().toISOString() };
const write = (patch: Partial<RemoteMesh>): void => {
  rm.writeRemoteMesh({ ...base, ...patch, ts: new Date().toISOString() });
};
const tunneled = { server: "tls://127.0.0.1:14222", tlsServername: "broker.example.test", tunnel: { wgConfig: join(home, "wg.conf"), target: "broker.internal:4222" } };

try {
  console.log("dial facts");
  assert(dialFacts(space) === "local", "no record ⇒ local");
  write({});
  const f0 = dialFacts(space);
  write({ human: "someone-else", flyApp: "some-app" });
  assert(dialFacts(space) === f0, "human / flyApp / ts edits leave the dial facts alone");
  write({ server: "tls://100.64.0.1:4222", tlsServername: "broker.example.test" });
  assert(dialFacts(space) !== f0, "server + tlsServername count");
  const f1 = dialFacts(space);
  write(tunneled);
  assert(dialFacts(space) !== f1, "a tunnel counts");
  const f2 = dialFacts(space);
  write({ ...tunneled, tunnel: { ...tunneled.tunnel, target: "other.internal:4222" } });
  assert(dialFacts(space) !== f2, "a tunnel's target counts");
  write({});
  const f3 = dialFacts(space);
  const otherRoot = realpathSync(mkdtempSync(join(tmpdir(), "paw-web-record-root-")));
  write({ root: otherRoot });
  assert(dialFacts(space) !== f3, "the signer root counts (the web's creds are minted from it)");
  rmSync(otherRoot, { recursive: true, force: true });

  console.log("launchd job detection");
  assert(underWebJob({ XPC_SERVICE_NAME: "dev.cotal.paw-web" }), "dev.cotal.paw-web");
  assert(underWebJob({ XPC_SERVICE_NAME: "dev.cotal.paw-web.team" }), "dev.cotal.paw-web.<space>");
  assert(!underWebJob({ XPC_SERVICE_NAME: "0" }) && !underWebJob({}), "a terminal (0 / unset)");
  assert(!underWebJob({ XPC_SERVICE_NAME: "dev.cotal.paw-webx" }) && !underWebJob({ XPC_SERVICE_NAME: "dev.cotal.paw-fleet" }), "other jobs");

  console.log("supervised: one line, then exit");
  write({});
  {
    const lines: string[] = [];
    const exits: number[] = [];
    const stop = followDialRecord(space, { intervalMs: 20, supervised: true, baseline: dialFacts(space), log: (l) => lines.push(l), exit: (c) => exits.push(c) });
    await sleep(60);
    write({ human: "renamed" });
    await sleep(80);
    assert(lines.length === 0 && exits.length === 0, "a human-name edit: nothing");
    write({ server: "tls://broker2.example.test:4222" });
    await sleep(80);
    write({ server: "tls://broker3.example.test:4222" });
    await sleep(80);
    assert(exits.length === 1 && exits[0] === 75, `a server change exits once (exits ${JSON.stringify(exits)})`);
    assert(lines.length === 1 && /changed how it dials .*broker\.example\.test.*→ .*broker2/.test(lines[0]) && /launchd restarts it/.test(lines[0]), `one line naming old → new: ${lines[0]}`);
    stop();
  }

  console.log("foreground: loud line, keeps going");
  write({});
  {
    const lines: string[] = [];
    const exits: number[] = [];
    const stop = followDialRecord(space, { intervalMs: 20, supervised: false, baseline: dialFacts(space), log: (l) => lines.push(l), exit: (c) => exits.push(c) });
    write(tunneled);
    await sleep(80);
    write({ ...tunneled, human: "again" });
    await sleep(80);
    assert(exits.length === 0, "never exits");
    assert(lines.length === 1 && /✕/.test(lines[0]) && /OLD broker/.test(lines[0]) && /restart `paw web`/.test(lines[0]) && /via tunnel to broker\.internal/.test(lines[0]), `one loud line, said once: ${lines[0]}`);
    write({});
    await sleep(80);
    assert(lines.length === 2 && /✓ .*back to what this process dials/.test(lines[1]), `a rollback is said: ${lines[1]}`);
    rm.removeRemoteMesh(space);
    await sleep(80);
    assert(lines.length === 3 && /→ local broker/.test(lines[2]), `record removed ⇒ local counts: ${lines[2]}`);
    writeFileSync(rm.remoteMeshPath(space), "{ not json");
    await sleep(80);
    assert(lines.length === 4 && /can't be read/.test(lines[3]) && lines[3].includes(rm.remoteMeshPath(space)) && /paw mesh add .* --force/.test(lines[3]) && /keeps serving/.test(lines[3]), `a malformed record counts, names the file + fix: ${lines[3]}`);
    write({});
    await sleep(80);
    assert(lines.length === 5 && /✓/.test(lines[4]), "fixed ⇒ back");
    const dir = dirname(rm.remoteMeshPath(space));
    chmodSync(dir, 0o000);
    try {
      await sleep(80);
      assert(exits.length === 0 && lines.length === 6 && /can't be read: .*EACCES/.test(lines[5]), `a stat error (EACCES) is a loud line, never a crash: ${lines[5]}`);
    } finally {
      chmodSync(dir, 0o700);
    }
    await sleep(80);
    assert(lines.length === 7 && /✓/.test(lines[6]), "readable again ⇒ back");
    stop();
  }

  console.log("supervised + unreadable record: says the relaunch will fail until fixed");
  write({});
  {
    const lines: string[] = [];
    const exits: number[] = [];
    const stop = followDialRecord(space, { intervalMs: 20, supervised: true, baseline: dialFacts(space), log: (l) => lines.push(l), exit: (c) => exits.push(c) });
    writeFileSync(rm.remoteMeshPath(space), "{ not json");
    await sleep(80);
    assert(exits.length === 1 && lines.length === 1 && /✕ .*can't be read/.test(lines[0]) && /will fail until the record is fixed/.test(lines[0]) && /paw mesh add .* --force/.test(lines[0]), `one line: ${lines[0]}`);
    stop();
  }

  console.log("default baseline = the record broker-guard-nats read at import (none here), so a record written since counts");
  write({});
  {
    const lines: string[] = [];
    const exits: number[] = [];
    const stop = followDialRecord(space, { intervalMs: 20, supervised: true, log: (l) => lines.push(l), exit: (c) => exits.push(c) });
    await sleep(80);
    assert(exits.length === 1 && /local broker → tls:\/\/broker\.example\.test/.test(lines[0] ?? ""), `first tick fires: ${lines[0]}`);
    stop();
  }

  console.log("a real process under the web job's label exits 75; in a terminal it stays");
  write({});
  const mod = join(dirname(fileURLToPath(import.meta.url)), "..", "src", "web-record-watch.ts");
  const child = (xpc: string) => {
    const p = spawn(process.execPath, ["--input-type=module", "-e", `const { followDialRecord } = await import(${JSON.stringify(mod)}); followDialRecord(${JSON.stringify(space)}, { intervalMs: 20 }); setInterval(() => {}, 1000); console.log("up");`], {
      env: { ...process.env, XPC_SERVICE_NAME: xpc },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let out = "";
    let err = "";
    p.stdout.on("data", (d) => (out += d));
    p.stderr.on("data", (d) => (err += d));
    const done = new Promise<number | null>((r) => p.on("exit", (code) => r(code)));
    return { p, done, out: () => out, err: () => err };
  };
  const job = child("dev.cotal.paw-web");
  const term = child("0");
  for (let i = 0; i < 100 && !(job.out().includes("up") && term.out().includes("up")); i++) await sleep(50);
  write({ human: "only-a-name" });
  await sleep(200);
  assert(job.p.exitCode === null && term.p.exitCode === null, "a human-name edit: both still up");
  write({ server: "tls://moved.example.test:4222" });
  const code = await Promise.race([job.done, sleep(5000).then(() => "timeout" as const)]);
  assert(code === 75, `the job exits 75 (got ${code}); stderr: ${job.err().trim()}`);
  await sleep(200);
  assert(term.p.exitCode === null && /✕ .*OLD broker/.test(term.err()), `the terminal one keeps serving and says so: ${term.err().trim()}`);
  term.p.kill();
  job.p.kill();

  console.log("web.ts follows the record before it dials");
  const web = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "src", "web.ts"), "utf8");
  const at = web.indexOf("followDialRecord(space)");
  assert(at > 0 && at < web.indexOf("await ensure({ needMesh: true, needManager: true, space })"), "followDialRecord(space) runs before ensure()");
} finally {
  rmSync(home, { recursive: true, force: true });
}

if (failures) {
  console.error(`\ncheck:web-record — ${failures} failure(s)`);
  process.exit(1);
}
console.log("\ncheck:web-record — all ok");
