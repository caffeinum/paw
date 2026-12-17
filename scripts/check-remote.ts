/**
 * check:remote — per-space REMOTE mesh records (src/remote-mesh.ts, `paw mesh`).
 *
 * Hermetic: a temp PAW_HOME and COTAL_HOME, no broker. Proves a space with no record resolves
 * exactly as before (local broker, local cotal root, no TLS option), a recorded space resolves to its
 * tls:// broker and signer root, conflicting env answers fail loud, malformed records fail loud
 * (never "local"), and `paw mesh add` accepts only a private signer for the right space.
 */
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

process.env.PAW_HOME = mkdtempSync(join(tmpdir(), "paw-remote-home-"));
process.env.COTAL_HOME = mkdtempSync(join(tmpdir(), "paw-remote-cotal-"));
delete process.env.PAW_SERVER;
delete process.env.PAW_COTAL_ROOT;
process.env.PAW_SPACE = "remotetest-local";

const { DEFAULT_SERVER, createSpaceAuth, stripSpaceAuth } = await import("@cotal-ai/core");
const rm = await import("../src/remote-mesh.ts");
const { pawServer, localServer, isRemoteSpace, meshTls } = await import("../src/server.ts");
const { pawCotalRoot } = await import("../src/cotal-root.ts");
const { parseMeshArgs, checkSignerRoot } = await import("../src/commands/mesh.ts");

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}
function throws(fn: () => unknown, re: RegExp, msg: string): void {
  try {
    fn();
    assert(false, `${msg} (did not throw)`);
  } catch (e) {
    assert(re.test((e as Error).message), `${msg} — ${(e as Error).message.split("\n")[0]}`);
  }
}

console.log("server URL validation");
assert(rm.checkRemoteServer("tls://2027-cotal.fly.dev:4222") === "tls://2027-cotal.fly.dev:4222", "tls://host:port accepted");
throws(() => rm.checkRemoteServer("nats://h:4222"), /tls:\/\/host:port/, "nats:// refused");
throws(() => rm.checkRemoteServer("tls://h"), /explicit port/, "missing port refused");
throws(() => rm.checkRemoteServer("tls://u:p@h:4222"), /credentials/, "embedded creds refused");
throws(() => rm.checkRemoteServer("tls://h:4222/x"), /bare/, "path refused");
throws(() => rm.checkSpaceName("a/b"), /letters/, "space with a slash refused");

console.log("no record ⇒ local, unchanged");
assert(rm.readRemoteMesh("remotetest-local") === undefined, "no record reads as undefined");
assert(pawServer("remotetest-local") === DEFAULT_SERVER, "pawServer = DEFAULT_SERVER");
process.env.PAW_SERVER = "nats://127.0.0.1:14999";
assert(pawServer("remotetest-local") === "nats://127.0.0.1:14999" && localServer() === "nats://127.0.0.1:14999", "PAW_SERVER still wins for a local space");
delete process.env.PAW_SERVER;
assert(!isRemoteSpace("remotetest-local") && Object.keys(meshTls("remotetest-local")).length === 0, "no TLS option for a local space");
assert(pawCotalRoot("remotetest-local") === homedir(), "cotal root falls back to homedir");

console.log("record ⇒ remote broker + signer root");
const root = mkdtempSync(join(tmpdir(), "paw-remote-root-"));
rm.writeRemoteMesh({ space: "remotetest-r", server: "tls://127.0.0.1:14322", root, ts: new Date().toISOString() });
assert(pawServer("remotetest-r") === "tls://127.0.0.1:14322", "pawServer(space) = the record's server");
assert(pawServer("remotetest-local") === DEFAULT_SERVER, "a local space is unaffected by another space's record");
process.env.PAW_SPACE = "remotetest-r";
assert(pawServer("remotetest-local") === DEFAULT_SERVER, "PAW_SPACE=<remote> never re-routes a NAMED local space");
process.env.PAW_SPACE = "remotetest-local";
assert(isRemoteSpace("remotetest-r") && meshTls("remotetest-r").tls === true, "remote space requires TLS");
assert(pawCotalRoot("remotetest-r") === root, "cotal root = the record's root");
process.env.PAW_SERVER = "nats://127.0.0.1:14999";
assert(pawServer("remotetest-r") === "tls://127.0.0.1:14322" && pawServer("remotetest-local") === "nats://127.0.0.1:14999", "PAW_SERVER moves the local broker only, never a remote space");
delete process.env.PAW_SERVER;
process.env.PAW_COTAL_ROOT = "/elsewhere";
throws(() => pawCotalRoot("remotetest-r"), /PAW_COTAL_ROOT/, "PAW_COTAL_ROOT disagreeing with a remote root fails loud");
delete process.env.PAW_COTAL_ROOT;
assert(rm.listRemoteMeshes().map((r) => r.space).join() === "remotetest-r", "listRemoteMeshes finds it");
mkdirSync(join(process.env.PAW_HOME!, "spaces", "remotetest-bad"), { recursive: true });
writeFileSync(rm.remoteMeshPath("remotetest-bad"), "{nope");
throws(() => pawServer("remotetest-bad"), /not JSON/, "a malformed record fails loud, never reads as local");
writeFileSync(rm.remoteMeshPath("remotetest-bad"), JSON.stringify({ space: "other", server: "tls://h:1", root, ts: "x" }));
throws(() => rm.readRemoteMesh("remotetest-bad"), /malformed/, "a record naming another space fails loud");
// The WireGuard broker tunnel (#189/#197) was removed: a record still naming one is refused, never dialed as if direct.
writeFileSync(rm.remoteMeshPath("remotetest-bad"), JSON.stringify({ space: "remotetest-bad", server: "tls://127.0.0.1:14222", root, tlsServername: "broker.example", tunnel: { wgConfig: "/x/wg.conf", target: "app.internal:4222" }, ts: "x" }));
throws(() => pawServer("remotetest-bad"), /names a WireGuard broker `tunnel`, and tunnel support was removed from paw — every paw command refuses until it is gone: `rm .*remotetest-bad\/remote-mesh\.json`, then `paw mesh add remotetest-bad --server/, "a record with a `tunnel` field is refused loudly, naming the way back");
throws(() => rm.listRemoteMeshes(), /tunnel support was removed/, "…by every reader (listRemoteMeshes too)");
assert(rm.removeRemoteMesh("remotetest-bad") && rm.readRemoteMesh("remotetest-bad") === undefined, "…and the file, once removed, reads as local");
assert(rm.removeRemoteMesh("remotetest-r") && rm.readRemoteMesh("remotetest-r") === undefined, "removeRemoteMesh drops it");

console.log("paw mesh args");
const a = parseMeshArgs(["add", "team", "--server", "tls://h:4222", "--root", "/r", "--space", "paw"]);
assert(a.verb === "add" && a.space === "team" && a.server === "tls://h:4222" && a.root === "/r", "add: positional space beats the injected --space");
assert(parseMeshArgs(["--space", "paw"]).verb === "ls", "bare `paw mesh` lists");
throws(() => parseMeshArgs(["rm", "x", "--server", "tls://h:1"]), /belong to/, "--server on rm refused");
throws(() => parseMeshArgs(["frob"]), /unknown/, "unknown verb refused");
throws(() => parseMeshArgs(["add", "team", "--server", "tls://127.0.0.1:1", "--root", "/r", "--wg-config", "/x", "--wg-target", "a:1"]), /unknown flag "--wg-config"/, "the tunnel's --wg-config flag is gone");
throws(() => parseMeshArgs(["log", "team"]), /unknown `mesh log`/, "`mesh log` (the tunnel log) is gone");

assert(parseMeshArgs(["add", "team", "--server", "tls://h:4222", "--root", "/r", "--as", "aleks-mac-mini"]).human === "aleks-mac-mini", "add --as <name> parsed");
const st = parseMeshArgs(["set", "team", "--as", "bob"]);
assert(st.verb === "set" && st.space === "team" && st.human === "bob", "set <space> --as <name> parsed");
throws(() => parseMeshArgs(["set", "team"]), /needs --as/, "set without --as refused");
throws(() => parseMeshArgs(["rm", "team", "--as", "bob"]), /--as belongs/, "--as on rm refused");
throws(() => parseMeshArgs(["set", "team", "--as", "bad name"]), /human name/, "--as with a space refused");
throws(() => parseMeshArgs(["set", "team", "--as", "a/b"]), /human name/, "--as with a slash refused");

console.log("human peer name per space");
const { HUMAN_PEER, humanPeer } = await import("../src/names.ts");
assert(HUMAN_PEER === "you" && humanPeer("remotetest-local") === "you", "local space (no record) ⇒ \"you\"");
rm.writeRemoteMesh({ space: "remotetest-h", server: "tls://127.0.0.1:14322", root, ts: new Date().toISOString() });
assert(humanPeer("remotetest-h") === "you", "remote record without human ⇒ \"you\" (existing records unchanged)");
rm.writeRemoteMesh({ space: "remotetest-h", server: "tls://127.0.0.1:14322", root, human: "aleks-mac-mini", ts: new Date().toISOString() });
assert(humanPeer("remotetest-h") === "aleks-mac-mini" && rm.readRemoteMesh("remotetest-h")?.human === "aleks-mac-mini", "remote record human ⇒ that name");
assert(humanPeer("remotetest-local") === "you", "…and other spaces keep \"you\"");
for (const bad of ["", "-x", "a b", "a/b", "x".repeat(65)]) throws(() => rm.checkHumanName(bad), /human name/, `checkHumanName refuses ${JSON.stringify(bad.slice(0, 8))}`);
assert(rm.checkHumanName("aleks.mac_mini-2") === "aleks.mac_mini-2", "checkHumanName accepts letters/digits/._-");
writeFileSync(rm.remoteMeshPath("remotetest-h"), JSON.stringify({ space: "remotetest-h", server: "tls://h:1", root, human: "bad name", ts: "x" }));
throws(() => humanPeer("remotetest-h"), /human name.*paw mesh set/, "a record with a bad human fails loud, never falls back to \"you\"");
const { meshBrief } = await import("../src/connector.ts");
const { kitBrief } = await import("../src/kit.ts");
const { hermesBrief } = await import("../src/hermes.ts");
const { acpBrief } = await import("../src/acp.ts");
const mini = { machine: "aleks-mac-mini", human: "aleks-mac-mini" };
const local = { machine: "aleks-macbook", human: "you" };
const all = (w: { machine: string; human: string }) => [meshBrief("a", undefined, w), kitBrief("a", undefined, w), hermesBrief("a", undefined, w), acpBrief("a", w)];
assert(all(local).every((b) => b.includes("You run on aleks-macbook.") && b.includes('"you" is the one on aleks-macbook')), "every brief says where it runs and names this machine's human peer (local: \"you\")");
assert(meshBrief("a", undefined, local).includes('cotal_dm("you"') && kitBrief("a", undefined, local).includes('cotal_dm("you"'), "claude/kit reply example uses this machine's human peer");
assert(all(mini).every((b) => b.includes("You run on aleks-mac-mini.") && b.includes('"aleks-mac-mini" is the one on aleks-mac-mini') && !b.includes('"you"')), "a machine-named human: every brief names it, never \"you\"");
assert(all(mini).every((b) => b.includes("a human on another machine has its own name") && b.includes("Reply to that exact sender")), "every brief says other machines' humans have their own names; reply to the exact sender");
assert(all(mini).every((b) => !/operator is the peer/.test(b) && !/verify|cryptograph|allow-?list/i.test(b)), "no brief pins the operator to ONE peer name or adds trust/verification rules");
throws(() => meshBrief("a", undefined, { machine: "", human: "x" }), /machine's name/, "an empty machine name fails loud");
throws(() => kitBrief("a", undefined, { machine: "m", human: " " }), /human peer name/, "an empty human name fails loud");
{
  const { briefWhere } = await import("../src/names.ts");
  rm.writeRemoteMesh({ space: "remotetest-h", server: "tls://127.0.0.1:14322", root, human: "aleks-mac-mini", ts: new Date().toISOString() });
  const prev = process.env.PAW_MACHINE;
  delete process.env.PAW_MACHINE;
  const w = briefWhere("remotetest-h");
  assert(w.human === "aleks-mac-mini" && w.machine === "aleks-mac-mini", "briefWhere on a remote space: machine + human both from the record's --as");
  process.env.PAW_MACHINE = "studio";
  assert(briefWhere("remotetest-h").machine === "studio" && briefWhere("remotetest-local").human === "you", "PAW_MACHINE names the machine; a local space's human stays \"you\"");
  if (prev === undefined) delete process.env.PAW_MACHINE;
  else process.env.PAW_MACHINE = prev;
}
rm.removeRemoteMesh("remotetest-h");

console.log("CLI routing");
const { explicitSpace } = await import("../src/dispatch.ts");
assert(explicitSpace(["x", "--space", "team"]) === "team" && explicitSpace(["--space=team"]) === "team", "explicitSpace reads --space / --space=");
assert(explicitSpace(["x", "--", "--space", "team"]) === undefined && explicitSpace(["x"]) === undefined, "explicitSpace ignores args after -- and absence");
for (const bad of [["x", "--space", ""], ["x", "--space="], ["x", "--space"], ["x", "--space", "--json"]]) {
  // An empty/missing value once read as "not named": the gate took PAW_SPACE while the verb kept `--space ''`.
  let msg = "";
  try {
    explicitSpace(bad);
  } catch (e) {
    msg = (e as Error).message;
  }
  assert(/--space needs a space name/.test(msg), `explicitSpace refuses ${JSON.stringify(bad.slice(1))}`);
}
{
  // `paw cotal <verb>` / `paw attach` on a remote space: no --space/--creds for cotal, the record's server.
  const { remoteCotalArgv } = await import("../src/dispatch.ts");
  const srv = "tls://127.0.0.1:14322";
  const r1 = remoteCotalArgv(["attach", "--name", "evals", "--space", "team", "--server", "tls://other:1", "--creds", "/x.creds"], srv);
  assert(JSON.stringify(r1.argv) === JSON.stringify(["attach", "--name", "evals", "--server", srv]) && r1.droppedCreds, "remoteCotalArgv drops --space/--server/--creds, appends the record's server");
  const r2 = remoteCotalArgv(["ps", "--space=team", "--creds=/x"], srv);
  assert(JSON.stringify(r2.argv) === JSON.stringify(["ps", "--server", srv]) && r2.droppedCreds, "…the = forms too");
  const r3 = remoteCotalArgv(["send", "--to", "a", "--", "--space", "kept"], srv);
  assert(JSON.stringify(r3.argv) === JSON.stringify(["send", "--to", "a", "--server", srv, "--", "--space", "kept"]) && !r3.droppedCreds, "…never touches args after --");
  const { cotalAttachInvocation } = await import("../src/open.ts");
  rm.writeRemoteMesh({ space: "remotetest-r", server: srv, root, ts: new Date().toISOString() });
  const ra = cotalAttachInvocation("remotetest-r", "evals");
  assert(ra.remote && ra.cwd === root && JSON.stringify(ra.argv) === JSON.stringify(["attach", "--name", "evals", "--server", srv]), "remote attach: cwd = record root, --server, no --space");
  const la = cotalAttachInvocation("remotetest-local", "evals");
  assert(!la.remote && la.cwd === homedir() && JSON.stringify(la.argv) === JSON.stringify(["attach", "--name", "evals", "--space", "remotetest-local", "--server", DEFAULT_SERVER]), "local attach: --space + local broker, cwd = pawCotalRoot");
  rm.removeRemoteMesh("remotetest-r");
}

console.log("--server is checked against the space's broker before anything boots (#142)");
{
  const { serverFlagFor } = await import("../src/server-flag.ts");
  const { explicitServer, withServer } = await import("../src/dispatch.ts");
  assert(explicitServer(["--server", "tls://h:1"]) === "tls://h:1" && explicitServer(["x", "--server=tls://h:1"]) === "tls://h:1", "explicitServer reads --server / --server=");
  assert(explicitServer(["x", "--", "--server", "tls://h:1"]) === undefined && explicitServer(["x"]) === undefined, "explicitServer ignores args after -- and absence");
  throws(() => explicitServer(["--server", "nats://127.0.0.1:1", "--server", "tls://h:9"]), /--server given 2 times/, "two --server flags are refused (a verb keeps the last, the gate must not vet another)");
  throws(() => explicitServer(["--server=nats://127.0.0.1:1", "x", "--server", "tls://h:9"]), /--server given 2 times/, "…in either spelling");
  assert(explicitServer(["--server", "tls://h:1", "--", "--server", "x"]) === "tls://h:1", "…but one after -- is the child's, not a second");
  assert(
    JSON.stringify(withServer(["@a", "--server=TLS://H:1", "--", "--server", "x"], "tls://h:1")) === JSON.stringify(["@a", "--server", "tls://h:1", "--", "--server", "x"]),
    "withServer hands the verb the vetted value in place of the flag's, leaving args after -- alone",
  );
  const srv = "tls://127.0.0.1:14322";
  rm.writeRemoteMesh({ space: "remotetest-r", server: srv, root, ts: new Date().toISOString() });
  assert(serverFlagFor("remotetest-local", undefined) === pawServer("remotetest-local") && serverFlagFor("remotetest-r", undefined) === srv, "no --server ⇒ pawServer(space), local or remote");
  assert(serverFlagFor("remotetest-r", srv) === srv, "a recorded space with its own server ⇒ returned");
  assert(serverFlagFor("remotetest-r", "TLS://127.0.0.1:14322") === srv, "…with an upper-case scheme too");
  throws(() => serverFlagFor("remotetest-r", "tls://198.51.100.1:4222"), /not space .* broker/, "a recorded space with another tls:// broker is refused");
  throws(() => serverFlagFor("remotetest-r", "nats://127.0.0.1:4223"), /not space .* broker/, "…and a plaintext one too (a remote space is TLS-only)");
  rm.writeRemoteMesh({ space: "remotetest-r", server: "tls://broker.example:4222", root, ts: new Date().toISOString() });
  for (const same of ["tls://Broker.Example:4222", "tls://broker.example.:4222", "TLS://BROKER.EXAMPLE:4222"])
    assert(serverFlagFor("remotetest-r", same) === "tls://broker.example:4222", `a recorded host in another case or with a trailing dot (${same}) ⇒ the record's server`);
  throws(() => serverFlagFor("remotetest-r", "tls://broker.example:4223"), /not space .* broker/, "…but another port is another broker");
  const secret = "S3CRET-TOKEN";
  for (const space of ["remotetest-r", "remotetest-local"])
    for (const flag of [`tls://alice:${secret}@203.0.113.5:4222`, `nats://${secret}@127.0.0.1:4222`, `alice:${secret}@203.0.113.5:4222`]) {
      let m = "";
      try {
        serverFlagFor(space, flag);
      } catch (e) {
        m = (e as Error).message;
      }
      assert(/must not embed credentials/.test(m) && !m.includes(secret) && !m.includes("alice"), `--server with userinfo on ${space === "remotetest-r" ? "a recorded" : "an unrecorded"} space is refused without echoing it (${flag.replace(secret, "…")})`);
    }
  let q = "";
  try {
    serverFlagFor("remotetest-r", `tls://198.51.100.1:4222/?token=${secret}`);
  } catch (e) {
    q = (e as Error).message;
  }
  assert(/tls:\/\/198\.51\.100\.1:4222 is not space/.test(q) && !q.includes(secret), "a refusal shows only the flag's scheme and host:port, never its path or query");
  rm.removeRemoteMesh("remotetest-r");
  let msg = "";
  try {
    serverFlagFor("remotetest-local", "tls://198.51.100.1:4222");
  } catch (e) {
    msg = (e as Error).message;
  }
  assert(/no remote record/.test(msg) && /paw mesh add remotetest-local --server tls:\/\/198\.51\.100\.1:4222 --root/.test(msg), "an unrecorded space with a tls:// broker is refused, naming `paw mesh add`");
  assert(/participant credential/.test(msg) && /cotal join/.test(msg) && /admin observer/.test(msg), "…and says why a participant credential can't run paw");
  for (const remote of ["nats://198.51.100.7:4222", "nats://broker.example.invalid:4222", "broker.example.invalid:4222", "198.51.100.7:4222", "wss://broker.example.invalid:443", "ws://127.0.0.1:8080", "nats+tls://x:1"]) {
    let m = "";
    try {
      serverFlagFor("remotetest-local", remote);
    } catch (e) {
      m = (e as Error).message;
    }
    assert(/is not a local broker/.test(m) && /no remote record/.test(m) && /paw mesh add remotetest-local --server tls:\/\/host:port --root/.test(m), `an unrecorded space with a non-local broker (${remote}) is refused, not booted as local`);
  }
  for (const local of ["nats://127.0.0.1:4223", "nats://localhost:4223", "nats://[::1]:4223", "NATS://127.0.0.2:4223"])
    assert(serverFlagFor("remotetest-local", local) === local, `an unrecorded space with a second LOCAL loopback broker (${local}) ⇒ returned unchanged`);
  process.env.PAW_SERVER = "nats://192.0.2.10:14998";
  assert(serverFlagFor("remotetest-local", "nats://192.0.2.10:14998") === "nats://192.0.2.10:14998", "PAW_SERVER as the flag ⇒ returned, even off loopback (the operator's own local broker)");
  throws(() => serverFlagFor("remotetest-local", "nats://192.0.2.10:14999"), /is not a local broker .*PAW_SERVER: nats:\/\/192\.0\.2\.10:14998/, "…but another host:port beside it is refused, naming PAW_SERVER");
  process.env.PAW_SERVER = "tls://127.0.0.1:14998";
  throws(() => serverFlagFor("remotetest-local", undefined), /PAW_SERVER.*nats:\/\//, "a tls:// PAW_SERVER is still refused by localServer() (paw's local broker is never TLS)");
  delete process.env.PAW_SERVER;
}

const { remoteTlsEnv } = await import("../src/connector.ts");
process.env.NODE_EXTRA_CA_CERTS = "/ca.pem";
rm.writeRemoteMesh({ space: "remotetest-r", server: "tls://127.0.0.1:14322", root, ts: new Date().toISOString() });
const lo = { space: "remotetest-local" } as Parameters<typeof remoteTlsEnv>[0];
const ro = { space: "remotetest-r" } as Parameters<typeof remoteTlsEnv>[0];
assert(remoteTlsEnv(lo).envAllow === undefined, "a local seat's launch env is untouched");
assert(remoteTlsEnv(ro).envAllow?.includes("NODE_EXTRA_CA_CERTS") === true, "a remote seat inherits NODE_EXTRA_CA_CERTS");
rm.removeRemoteMesh("remotetest-r");
delete process.env.NODE_EXTRA_CA_CERTS;

console.log("TLS is REQUIRED on every remote dial");
await (await import("./fixtures/cotal-plugin.ts")).fakeCotalPlugin();
const { pawConnector } = await import("../src/connector.ts");
const { natsTls } = await import("../src/server.ts");
const { probePresenceWrites } = await import("../src/presence-health.ts");
const { createServer } = await import("node:net");
const seatRoot = mkdtempSync(join(tmpdir(), "paw-remote-seat-"));
rm.writeRemoteMesh({ space: "remotetest-r", server: "tls://127.0.0.1:14322", root, ts: new Date().toISOString() });
const seatEnv = (space: string) => {
  const persona = join(seatRoot, `${space}.md`);
  writeFileSync(persona, "---\nname: seat\n---\n");
  return pawConnector.buildLaunch({ space, name: "seat", configPath: persona, workspaceRoot: seatRoot, servers: pawServer(space) }).env ?? {};
};
assert(seatEnv("remotetest-r").COTAL_TLS === "1", "a remote seat's cotal MCP gets COTAL_TLS=1 (its only TLS knob)");
assert(seatEnv("remotetest-local").COTAL_TLS === undefined, "a local seat gets no COTAL_TLS");
assert(JSON.stringify(natsTls("remotetest-r")) === '{"tls":{}}' && Object.keys(natsTls("remotetest-local")).length === 0, "natsTls: {tls:{}} remote, {} local");
// A PLAINTEXT NATS listener (INFO without tls_required) at the remote address: a TLS-required probe must
// refuse it before CONNECT — the line that would carry the creds.
const heard: string[] = [];
const plain = createServer((s) => {
  s.on("data", (b) => heard.push(b.toString()));
  s.on("error", () => {});
  s.write(`INFO {"server_id":"plain","version":"2.10.0","proto":1,"max_payload":1048576,"headers":true,"auth_required":true}\r\n`);
});
const plainPort = await new Promise<number>((r) => plain.listen(0, "127.0.0.1", () => r((plain.address() as { port: number }).port)));
const h = await probePresenceWrites("remotetest-r", `tls://127.0.0.1:${plainPort}`, undefined, 2000);
await new Promise((r) => setTimeout(r, 100));
plain.close();
assert(h.kind === "unknown" && /tls/i.test(h.message), `the presence probe refuses a plaintext broker for a remote space — ${h.kind === "unknown" ? h.message : h.kind}`);
assert(!heard.join("").includes("CONNECT"), "…and never sent CONNECT to it");
rm.removeRemoteMesh("remotetest-r");
rmSync(seatRoot, { recursive: true, force: true });

console.log("an agent belongs to one space");
const { assertOneSpace, personaFilePath } = await import("../src/addressing.ts");
const sid = "11111111-2222-3333-4444-555555555555";
writeFileSync(personaFilePath("remotetest-local", "a"), `---\nname: a\nresume: ${sid}\n---\n`);
writeFileSync(personaFilePath("remotetest-local2", "b"), `---\nname: b\nresume: ${sid}\n---\n`);
assertOneSpace("remotetest-local2", sid);
assert(true, "two LOCAL spaces sharing a pin: unchanged (no new refusal)");
rm.writeRemoteMesh({ space: "remotetest-r", server: "tls://127.0.0.1:14322", root, ts: new Date().toISOString() });
writeFileSync(personaFilePath("remotetest-r", "c"), `---\nname: c\nresume: ${sid}\n---\n`);
throws(() => assertOneSpace("remotetest-r", sid), /already belongs to "a" in space "remotetest-local"/, "a remote agent on a session another space pins is refused");
throws(() => assertOneSpace("remotetest-local", sid), /in space "remotetest-r"/, "and the local side refuses the remote's session too");
assertOneSpace("remotetest-r", "99999999-0000-0000-0000-000000000000");
assert(true, "an unshared session passes");
rm.removeRemoteMesh("remotetest-r");

console.log("chat's inbox bind failure is named, never a bare 'consumer not found'");
{
  const { describeInboxBindFailure } = await import("../src/human-inbox.ts");
  const bare = new Error("consumer not found");
  rm.writeRemoteMesh({ space: "remotetest-r", server: "tls://127.0.0.1:14322", root, ts: new Date().toISOString() });
  const remote = describeInboxBindFailure("remotetest-r", "abc123", bare).message;
  assert(/remote space "remotetest-r"/.test(remote) && /abc123/.test(remote) && /paw inbox --space remotetest-r/.test(remote), `remote: ${remote.slice(0, 90)}…`);
  rm.removeRemoteMesh("remotetest-r");
  assert(/space "remotetest-local"/.test(describeInboxBindFailure("remotetest-local", undefined, bare).message), "local: names the space");
  const other = new Error("timeout");
  assert(describeInboxBindFailure("remotetest-local", undefined, other) === other, "any other error passes through untouched");
}

console.log("signer root");
const full = await createSpaceAuth("remotetest-s");
const sroot = mkdtempSync(join(tmpdir(), "paw-remote-signer-"));
mkdirSync(join(sroot, ".cotal", "auth"), { recursive: true });
const signerFile = join(sroot, ".cotal", "auth", "auth.json");
writeFileSync(signerFile, JSON.stringify(stripSpaceAuth(full)), { mode: 0o600 });
assert(checkSignerRoot("remotetest-s", sroot) === sroot, "a stripped `cotal mint --signer` file loads");
throws(() => checkSignerRoot("remotetest-other", sroot), /no signer for space "remotetest-other"/, "a signer for another space is refused");
chmodSync(signerFile, 0o644);
throws(() => checkSignerRoot("remotetest-s", sroot), /readable by other users/, "a world-readable signer is refused");
throws(() => checkSignerRoot("remotetest-s", join(sroot, "nope")), /does not exist/, "a missing root is refused");
{
  // What `cotal attach` (run by paw from the record root) resolves: --server and NO --space ⇒ the root's
  // stripped signer, mode auth ⇒ attach mints a session-caller cred. Naming the unregistered space instead
  // is "no mesh named …" — why remoteCotalArgv drops it.
  chmodSync(signerFile, 0o600);
  const { resolveMeshTarget } = await import("@cotal-ai/workspace");
  const t = resolveMeshTarget(sroot, { server: "tls://127.0.0.1:14322" });
  assert(t.space === "remotetest-s" && t.mode === "auth" && t.auth?.account?.signingSeed !== undefined, "cotal resolves the record root's signer from --server alone (mode auth, signing seed present)");
  throws(() => resolveMeshTarget(sroot, { server: "tls://127.0.0.1:14322", space: "remotetest-s" }), /no mesh named/, "…but --space on an unregistered space resolves nothing");
}
chmodSync(signerFile, 0o600);
{
  // #142: a participant credential — cotal's `agent` role paired with a lifecycle uid, the shape
  // `cotal join --creds … --lifecycle-uid …` runs on — dropped where the signer belongs. Minted offline
  // from a throwaway account; never printed. loadSpaceAuth ignores a .creds file, so this is the
  // operator's scenario as a fixture: the assertions are on the refusal's own sentence, never on the path
  // (the temp dir's prefix names no "participant" or "signer" for a regex to match by accident).
  const { mintCreds, mintLifecycleUid, newIdentity: participantIdentity } = await import("@cotal-ai/core");
  const pAuth = await createSpaceAuth("remotetest-p");
  const participant = await mintCreds(pAuth, participantIdentity(), "agent", { lifecycleUid: mintLifecycleUid() });
  const jwt = /-----BEGIN NATS USER JWT-----\s*(\S+)\s*-/.exec(participant)?.[1];
  assert(jwt !== undefined && jwt.length > 40, "fixture: the minted participant cred carries a user JWT");
  const proot = mkdtempSync(join(tmpdir(), "paw-remote-p-"));
  mkdirSync(join(proot, ".cotal", "auth"), { recursive: true });
  writeFileSync(join(proot, ".cotal", "auth", "participant.creds"), participant, { mode: 0o600 });
  let msg = "";
  try {
    checkSignerRoot("remotetest-p", proot);
  } catch (e) {
    msg = (e as Error).message;
  }
  assert(
    /no signer for space "remotetest-p"/.test(msg) && /A participant \.creds file \(what `cotal join --creds` uses\) is not a signer/.test(msg) && /can't run on a participant credential alone/.test(msg),
    "a root holding only a participant .creds is refused, saying a participant cred is not a signer",
  );
  assert(!msg.includes("BEGIN NATS") && !msg.includes(jwt ?? "<no jwt>") && !msg.includes("participant.creds"), "…and the refusal carries none of the cred (no JWT, no seed, no filename)");
  rmSync(proot, { recursive: true, force: true });
}

console.log("paw's narrow remote creds (status lag, sleep host)");
const rc = await import("../src/remote-creds.ts");
const { credsClaims, idFromCreds, newIdentity, DEV_OWNER, unicastRecvFilter, unicastSubject } = await import("@cotal-ai/core");
const { statSync, readFileSync: readF } = await import("node:fs");
rm.writeRemoteMesh({ space: "remotetest-s", server: "tls://127.0.0.1:14322", root: sroot, ts: new Date().toISOString() });
const lag = await rc.lagReaderCreds("remotetest-s");
const lagClaims = credsClaims(lag);
const lagPub = lagClaims.nats?.pub?.allow ?? [];
const lagSub = lagClaims.nats?.sub?.allow ?? [];
assert(JSON.stringify(lagPub) === JSON.stringify(["$JS.API.CONSUMER.INFO.DM_remotetest-s.*"]), `inbox-lag cred publishes ONLY consumer INFO on the DM stream — ${lagPub.join(",")}`);
assert(JSON.stringify(lagSub) === JSON.stringify([`_INBOX_${idFromCreds(lag)}.>`]), "…and subscribes only its own reply inbox");
const { fromSeed } = await import("@nats-io/nkeys");
const signingPub = fromSeed(new TextEncoder().encode(full.account.signingSeed)).getPublicKey();
assert(lagClaims.iss === signingPub && (lagClaims as { nats?: { issuer_account?: string } }).nats?.issuer_account === full.account.pub, "signed by the account's signing key, issued for the space account");
assert(typeof lagClaims.exp === "number" && Math.abs(lagClaims.exp - (Date.now() / 1000 + rc.LAG_TTL_SEC)) < 60, "it expires (24h), never unbounded");
assert((statSync(rc.lagCredsPath("remotetest-s")).mode & 0o777) === 0o600, "cached 0600 under $PAW_HOME");
assert((await rc.lagReaderCreds("remotetest-s")) === lag, "a fresh cached cred is reused");
writeFileSync(rc.lagCredsPath("remotetest-s"), await rc.signScopedCreds("remotetest-s", "inbox-lag", newIdentity(), rc.lagGrants("remotetest-s"), 60), { mode: 0o600 });
const renewed = await rc.lagReaderCreds("remotetest-s");
assert(rc.credsSecondsLeft(renewed) > rc.RENEW_BEFORE_SEC && readF(rc.lagCredsPath("remotetest-s"), "utf8") === renewed, "a cred inside its last hour is re-signed and re-cached");
const fStand = unicastRecvFilter("remotetest-s", DEV_OWNER, "USTAND");
const fOld = unicastRecvFilter("remotetest-s", DEV_OWNER, "UOLD");
const names = [rc.watchConsumerName("remotetest-s", "a", "host", 0), rc.watchConsumerName("remotetest-s", "a", "host", 1)];
const wg = rc.watchGrants("remotetest-s", [fStand, fOld], names);
assert(wg.sub.length === 2 && wg.sub.includes(fStand) && wg.sub.includes(fOld), "sleep-watch subscribes exactly the stand-in's and the old seat's DM subjects");
assert(wg.pub.every((p) => !/MSG\.NEXT\.DM_[^.]+\.\*|MSG\.NEXT\.DM_[^.]+\.>|CONSUMER\.CREATE\.DM_[^.]+$|CONSUMER\.CREATE\.DM_[^.]+\.\*/.test(p)), "…its consumer rows are name-pinned (no stream-wide MSG.NEXT/CREATE that could drain an agent's durable)");
assert(wg.pub.includes(`$JS.API.CONSUMER.CREATE.DM_remotetest-s.${names[0]}.${fStand}`), "…and each CREATE row pins its filter");
assert(rc.watchConsumerName("remotetest-s", "a", "cli", 0) !== names[0], "the CLI's count and the host's reads never share a consumer name");
const fwd = rc.forwardGrants([unicastSubject("remotetest-s", DEV_OWNER, "UNEW", DEV_OWNER, "USENDER")]);
assert(fwd.pub.length === 1 && fwd.sub.length === 0, "sleep-forward publishes to exactly the woken seat's subjects from the backlog's senders");

console.log("paw chat / paw web on a remote space: no space-wide tap");
const own = await import("../src/chat-own.ts");
type PeerConnect = import("../src/chat-own.ts").PeerDeps["connect"];
const ME = own.principalOfId("local.UME");
assert(ME.owner === "local" && ME.actor === "UME", "\"you\"'s principal comes from the endpoint's dot-form id (owner.actor)");
throws(() => own.principalOfId("UME"), /not an <owner>\.<actor> principal/, "a bare id fails loud rather than guessing an owner");
const subj = own.ownSendSubjects("remotetest-s", ME);
assert(subj.chat === "cotal.remotetest-s.chat.local.UME.>" && subj.dm === "cotal.remotetest-s.inst.*.*.local.UME", `chat's echo taps only "you"'s own send subjects — ${subj.chat} ${subj.dm}`);
const human = { allowSubscribe: [">"] };
const { permissionsFor, subjectMatches, mintLifecycleUid: mlu } = await import("@cotal-ai/core");
const agentSub = (permissionsFor("agent", "remotetest-s", { owner: DEV_OWNER, actor: "UME", connId: "UMEconn00", lifecycleUid: mlu() }, human) as { sub?: { allow?: string[] } }).sub?.allow ?? [];
assert(agentSub.some((a) => subjectMatches(a, subj.chat.replace(/>$/, "general"))) && !agentSub.some((a) => a === "cotal.remotetest-s.>"), "…the channel half rides chat's own `agent` cred (its chat.*.*.> grant), which has no space wildcard");
const echo = await rc.signScopedCreds("remotetest-s", "chat-echo", newIdentity(), rc.echoGrants(subj.dm), rc.ECHO_TTL_SEC);
const echoClaims = credsClaims(echo);
assert(JSON.stringify(echoClaims.nats?.sub?.allow) === JSON.stringify([`_INBOX_${idFromCreds(echo)}.>`, subj.dm]) && (echoClaims.nats?.pub?.allow ?? []).length === 0, "the chat-echo cred subscribes ONLY \"you\"'s outbound DMs (+ its reply inbox) and publishes nothing");
assert(typeof echoClaims.exp === "number" && Math.abs(echoClaims.exp - (Date.now() / 1000 + rc.ECHO_TTL_SEC)) < 60, "…and expires (24h)");
const convF = own.ownConversationFilters("remotetest-s", ME);
assert(convF.length === 2 && convF[0] === unicastRecvFilter("remotetest-s", DEV_OWNER, "UME") && convF[1] === subj.dm, "the tasks-view seed reads DMs to and from \"you\" only");
const hn = own.historyConsumerNames("remotetest-s", ME, "n1", 2);
const hg = rc.filteredReadGrants("remotetest-s", convF, hn);
assert(hg.sub.length === 0 && hg.pub.includes(`$JS.API.CONSUMER.CREATE.DM_remotetest-s.${hn[0]}.${convF[0]}`) && hg.pub.every((p) => !/MSG\.NEXT\.DM_[^.]+\.[*>]|CONSUMER\.CREATE\.DM_[^.]+(\.[*>])?$/.test(p)), "…through name- and filter-pinned consumers, no live subscribe");
assert(own.historyConsumerNames("remotetest-s", ME, "n2", 1)[0] !== hn[0], "…named per read (two chats never share a consumer)");
const { webTapSubjects } = await import("../src/web.ts");
assert(JSON.stringify(webTapSubjects("remotetest-s", false)) === JSON.stringify([undefined]), "paw web taps the whole space on an open mesh (unchanged)");
const wt = webTapSubjects("remotetest-s", true) as string[];
const adminSub = (permissionsFor("admin", "remotetest-s", { owner: DEV_OWNER, actor: "UME", connId: "UMEconn00" }, {}) as { sub?: { allow?: string[] } }).sub?.allow ?? [];
assert(wt.length === 3 && wt.every((t) => adminSub.includes(t)), `…and on a remote space each plane its admin observer may read — ${wt.join(" ")}`);

// The operator's 2026-10-19 `paw chat @evals --space team2027` printed `Permissions Violation for
// Subscription to "cotal.team2027.>"`: a CLI checkout from before chat-own.ts, whose chat.ts called
// `ep.tap(handler)` with no subject (= cotal's space wildcard). Guard both halves: chat itself taps
// nothing directly, and on a remote space every tap tapOwnSends places names a subject.
{
  const { readFileSync, readdirSync } = await import("node:fs");
  const srcDir = new URL("../src/", import.meta.url);
  const direct = readdirSync(srcDir).filter((f) => /^chat.*\.ts$/.test(f) && f !== "chat-own.ts").filter((f) => /\bep\.tap\(/.test(readFileSync(new URL(f, srcDir), "utf8")));
  assert(direct.length === 0, `chat's taps all go through chat-own.ts (no direct ep.tap) — ${direct.join(" ") || "none"}`);
  const taps: Array<{ subject?: string } | undefined> = [];
  const fakeEp = { card: { id: "local.UME" }, tap: (_h: unknown, o?: { subject?: string }) => void taps.push(o) } as unknown as Parameters<typeof own.tapOwnSends>[0];
  // The echo dial goes to a dead port and fails; only the taps placed before it matter here.
  await own.tapOwnSends(fakeEp, "remotetest-s", "tls://127.0.0.1:9", () => {}, () => {}).then((stop) => stop(), () => {});
  assert(taps.length >= 1 && taps.every((o) => !!o?.subject && o.subject !== "cotal.remotetest-s.>"), `remote: tapOwnSends never taps the space wildcard — ${JSON.stringify(taps)}`);
  // The earlier block (src/chat-backlog.ts) and the tasks seed read "you"'s conversation ONLY through
  // chat-own.ts readOwnConversation: on a remote space that is the `chat-history` cred's two
  // name+filter-pinned consumers. `dmHistory` (a stream-wide consumer chat's agent cred can't create)
  // or an observer endpoint (the admin cred) anywhere else in chat would widen what chat reads.
  const wide = readdirSync(srcDir)
    .filter((f) => /^chat.*\.ts$/.test(f) && f !== "chat-own.ts")
    .filter((f) => /\.dmHistory\(|\breadConversation\(|\bobserverEndpoint\(|\bDmWindow\b/.test(readFileSync(new URL(f, srcDir), "utf8")));
  assert(wide.length === 0, `chat reads DM history only through chat-own.ts — ${wide.join(" ") || "none"}`);
  // …and on a remote space that read never touches the endpoint's own dmHistory: it signs a
  // chat-history cred and dials (here a dead port — the dial failing proves the path, nothing else ran).
  let dmHistoryCalls = 0;
  const histEp = { card: { id: "local.UME" }, space: "remotetest-s", dmHistory: async () => (dmHistoryCalls++, []) } as unknown as Parameters<typeof own.readOwnConversation>[0];
  const histErr = await own.readOwnConversation(histEp, "remotetest-s", "tls://127.0.0.1:9").then(() => undefined, (e: Error) => e);
  assert(dmHistoryCalls === 0 && histErr !== undefined, `remote: the earlier block's read goes through its own narrow dial, never the endpoint's dmHistory — ${histErr?.message ?? "resolved?!"}`);
}

console.log("paw chat messages view on a remote space: the chat-peers cred");
{
  const { readFileSync, readdirSync } = await import("node:fs");
  const SP = "remotetest-s";
  const KIT = { owner: DEV_OWNER, actor: "UKIT" };
  const KIT_OLD = { owner: DEV_OWNER, actor: "UKITOLD" };
  const kitId = `${KIT.owner}.${KIT.actor}`;
  const kitOldId = `${KIT_OLD.owner}.${KIT_OLD.actor}`;
  const agentSubjects = (p: { owner: string; actor: string }) => [
    `cotal.${SP}.inst.${p.owner}.${p.actor}.>`,
    `cotal.${SP}.inst.*.*.${p.owner}.${p.actor}`,
    `cotal.${SP}.chat.${p.owner}.${p.actor}.>`,
  ];
  const reads = own.agentTrafficReads(SP, [KIT, KIT_OLD]);
  assert(
    JSON.stringify(reads.map((r) => r.filter)) === JSON.stringify([...agentSubjects(KIT), ...agentSubjects(KIT_OLD)]) &&
      reads.every((r) => r.stream === (r.filter.includes(".chat.") ? `CHAT_${SP}` : `DM_${SP}`)),
    `chat-peers covers exactly the agent's DM subjects (to it, from it) + its own channel posts, per id — ${reads.map((r) => r.filter).join(" ")}`,
  );
  const ledger = { [kitOldId]: { name: "kit", first: 1, last: 5 }, [`${DEV_OWNER}.UKITOLDER`]: { name: "kit", first: 1, last: 2 } };
  const pp = own.peerPrincipals([`${DEV_OWNER}.UKITOLDER`, kitOldId, kitId], ledger);
  assert(JSON.stringify(pp.principals.map((p) => p.actor)) === JSON.stringify(["UKIT", "UKITOLD", "UKITOLDER"]) && pp.omitted === 0, "…live id first, then stale ledger ids by last seen");
  const many = Array.from({ length: own.MAX_PEER_IDS + 3 }, (_, i) => `${DEV_OWNER}.UK${i}`);
  const capped = own.peerPrincipals(many, {});
  assert(capped.principals.length === own.MAX_PEER_IDS && capped.omitted === 3, `…bounded at ${own.MAX_PEER_IDS} ids, the rest counted (said in the view), never silently`);
  const H = 3_600_000;
  const now = 1_000 * H;
  const aged = Object.fromEntries(many.map((id, i) => [id, { name: "kit", first: 0, last: now - i * H }]));
  const old = own.peerPrincipals(many, aged);
  assert(old.omitted === 3 && old.omittedLastSeen === now - own.MAX_PEER_IDS * H, `…and when the newest id left out was last seen — ${old.omittedLastSeen}`);
  const DAY = 24 * H;
  assert(
    !own.omittedInView(now - 5 * DAY, DAY, now) && own.omittedInView(now - 2 * H, DAY, now) && own.omittedInView(now - 5 * DAY, undefined, now),
    "…ids left out matter to a 24h view only when one was seen inside it; with no window, always (the 29-id warning for ids last seen days ago)",
  );
  throws(() => own.peerPrincipals(["UKIT"], {}), /not an <owner>\.<actor> principal/, "…a non-principal id fails loud instead of widening the filter");

  // The read: a fresh cred per read, signed from the space signer, holding ONLY pinned consumers on
  // the agent's subjects. The dial is faked (no broker) — the cred is what matters.
  const signed: Array<{ label: string; creds: string; ttl: number }> = [];
  const sign: typeof rc.signScopedCreds = async (space, label, id, grants, ttl) => {
    const creds = await rc.signScopedCreds(space, label, id, grants, ttl);
    signed.push({ label, creds, ttl });
    return creds;
  };
  const failDial = (async () => {
    throw new Error("fake dial");
  }) as unknown as PeerConnect;
  const kitEp = { card: { id: "local.UME" }, dmHistory: async () => assert(false, "remote peer read never calls dmHistory") } as unknown as Parameters<typeof own.readPeerTraffic>[0];
  const r1 = await own.readPeerTraffic(kitEp, SP, "tls://127.0.0.1:9", "kit", new Set([kitId, kitOldId]), () => undefined, { deps: { sign, connect: failDial } }).then(() => "resolved", (e: Error) => e.message);
  const r2 = await own.readPeerTraffic(kitEp, SP, "tls://127.0.0.1:9", "kit", new Set([kitId, kitOldId]), () => undefined, { deps: { sign, connect: failDial } }).then(() => "resolved", (e: Error) => e.message);
  assert(r1 === "fake dial" && r2 === "fake dial", `the remote read signs and dials (no refusal) — ${r1}`);
  assert(signed.length === 2 && signed.every((s) => s.label === "chat-peers" && s.ttl === rc.PEERS_TTL_SEC && rc.PEERS_TTL_SEC === 300), "…a chat-peers cred, 5 minutes");
  assert(idFromCreds(signed[0]!.creds) !== idFromCreds(signed[1]!.creds), "…re-signed per read (a fresh identity each time, nothing cached)");
  const rcl = credsClaims(signed[0]!.creds);
  const rPub = rcl.nats?.pub?.allow ?? [];
  const rSub = rcl.nats?.sub?.allow ?? [];
  assert(JSON.stringify(rSub) === JSON.stringify([`_INBOX_${idFromCreds(signed[0]!.creds)}.>`]), "…the read cred subscribes nothing but its own reply inbox");
  const creates = rPub.filter((p) => p.startsWith("$JS.API.CONSUMER.CREATE."));
  const filtersOf = creates.map((p) => p.split(".").slice(6).join("."));
  assert(
    JSON.stringify([...filtersOf].sort()) === JSON.stringify([...agentSubjects(KIT), ...agentSubjects(KIT_OLD)].sort()),
    `…its consumer CREATE rows pin EXACTLY the agent's subjects — ${filtersOf.join(" ")}`,
  );
  const allowedPub = (p: string) =>
    p === "$JS.API.INFO" || p === `$JS.API.STREAM.INFO.DM_${SP}` || p === `$JS.API.STREAM.INFO.CHAT_${SP}` || /^\$JS\.API\.CONSUMER\.(CREATE|INFO|MSG\.NEXT|DELETE)\.(DM|CHAT)_remotetest-s\.pawcp_[0-9a-f]{16}_\d+(\..+)?$/.test(p);
  assert(rPub.every(allowedPub), `…and nothing else: stream info + name-pinned consumer rows — ${rPub.filter((p) => !allowedPub(p)).join(",") || "ok"}`);
  const names0 = new Set(creates.map((p) => p.split(".")[5]));
  const names1 = new Set(credsClaims(signed[1]!.creds).nats?.pub?.allow?.filter((p) => p.startsWith("$JS.API.CONSUMER.CREATE.")).map((p) => p.split(".")[5]));
  assert(![...names0].some((n) => names1.has(n)), "…consumer names are per read (two reads never share one)");
  const wide = (s: string) => s === ">" || s === "cotal.>" || s === `cotal.${SP}.>` || /^cotal\.remotetest-s\.(inst|chat|svc)\.>$/.test(s) || s.startsWith("$SYS") || s.includes("$KV") || s.startsWith("ctl.") || s.includes(".ctl.");
  assert(![...rPub, ...rSub].some(wide), "…no space wildcard, no plane wildcard, no $SYS/KV/control rows (nothing admin)");

  // The live tap: subscribe ONLY to the agent's subjects, renewed before its 5 minutes run out (here:
  // signed with 60s so it is due at once), re-reading the ids, new connection up BEFORE the old closes.
  const events: string[] = [];
  let ncN = 0;
  const fakeConnect = (async () => {
    const n = ++ncN;
    events.push(`open${n}`);
    let done!: () => void;
    const closedP = new Promise<void>((r) => (done = r));
    const iter = { [Symbol.asyncIterator]: () => ({ next: () => closedP.then(() => ({ done: true as const, value: undefined })) }) };
    return { subscribe: () => iter, status: () => iter, closed: () => closedP.then(() => undefined), close: async () => (events.push(`close${n}`), done()) };
  }) as unknown as PeerConnect;
  const tapSigned: string[] = [];
  const tapLabels = new Set<string>();
  const shortSign: typeof rc.signScopedCreds = async (space, label, id, grants) => {
    tapLabels.add(label);
    const creds = await rc.signScopedCreds(space, label, id, grants, 60);
    tapSigned.push(creds);
    return creds;
  };
  let ids = [kitId];
  const errs: string[] = [];
  const stopTap = await own.tapAgentTraffic(SP, "tls://127.0.0.1:9", "kit", () => ids, () => {}, (e) => errs.push(e.message), () => {}, { deps: { sign: shortSign, connect: fakeConnect }, tickMs: 20 });
  const t0 = credsClaims(tapSigned[0]!);
  assert(
    JSON.stringify(t0.nats?.sub?.allow) === JSON.stringify([`_INBOX_${idFromCreds(tapSigned[0]!)}.>`, ...agentSubjects(KIT)]) && (t0.nats?.pub?.allow ?? []).length === 0,
    "the tap cred subscribes EXACTLY the agent's subjects (+ its reply inbox) and publishes nothing",
  );
  ids = [kitId, kitOldId];
  await new Promise((r) => setTimeout(r, 120));
  await stopTap();
  assert(tapSigned.length >= 2 && JSON.stringify([...tapLabels]) === '["chat-peers"]', `…a chat-peers cred too, re-signed before it expires (${tapSigned.length} signs)`);
  const t1 = credsClaims(tapSigned[1]!).nats?.sub?.allow ?? [];
  assert(agentSubjects(KIT_OLD).every((s) => t1.includes(s)), "…each renewal re-reads the agent's ids (a restarted agent's new id is tapped)");
  assert(events.indexOf("open2") >= 0 && events.indexOf("open2") < events.indexOf("close1"), `…the new connection is up before the old one closes (no gap) — ${events.join(" ")}`);
  assert(events.filter((e) => e.startsWith("open")).length === events.filter((e) => e.startsWith("close")).length && errs.length === 0, `…stop closes every connection it opened — ${events.join(" ")} ${errs.join(";")}`);

  // Operator-only: only chat's own process mints it — no agent-facing module (MCP tools, briefs,
  // manager, connectors) names the cred.
  const srcDir = new URL("../src/", import.meta.url);
  const minters = readdirSync(srcDir, { recursive: true }).map(String).filter((f) => f.endsWith(".ts")).filter((f) => /"chat-peers"/.test(readFileSync(new URL(f, srcDir), "utf8")));
  assert(JSON.stringify(minters) === JSON.stringify(["chat-own.ts"]), `chat-peers is minted only in chat-own.ts (chat's process) — ${minters.join(" ")}`);
}

console.log("chat-peers against the real subject shape + the remote peer ledger (2026-11-06 team2027 regression)");
{
  // team2027: `paw chat @vercel` showed "(no messages between vercel and other peers)" while `paw history`
  // held vercel ↔ evals-intern on vercel's PREVIOUS id — the remote ledger was never written, so only the
  // live id was read. The filters themselves must match the wire subjects cotal builds for real nkey ids.
  const SP = "remotetest-s";
  const real = (c: string) => ({ owner: "local", actor: `U${c.repeat(55)}` });
  const vNow = real("A"), vOld = real("B"), intern = real("C");
  const reads = own.agentTrafficReads(SP, [vNow, vOld]).map((r) => r.filter);
  const wire = {
    internToOld: unicastSubject(SP, vOld.owner, vOld.actor, intern.owner, intern.actor),
    oldToIntern: unicastSubject(SP, intern.owner, intern.actor, vOld.owner, vOld.actor),
    oldPost: `cotal.${SP}.chat.${vOld.owner}.${vOld.actor}.general`,
    internToOther: unicastSubject(SP, real("D").owner, real("D").actor, intern.owner, intern.actor),
  };
  assert(subjectMatches(reads[3]!, wire.internToOld) && subjectMatches(reads[4]!, wire.oldToIntern) && subjectMatches(reads[5]!, wire.oldPost), "the filters match cotal's real inst/chat subjects for an old id, both directions + its posts");
  assert(!reads.some((f) => subjectMatches(f, wire.internToOther)), "…and no other peer's DM");
  const pp = own.peerPrincipals([`local.${vNow.actor}`, `local.${vOld.actor}`], { [`local.${vOld.actor}`]: { name: "vercel", first: 1, last: 2 } });
  assert(pp.principals.length === 2, "an old id from the ledger is read alongside the live one");

  const { startLedgerRecorder } = await import("../src/ledger-recorder.ts");
  const { readLedger } = await import("../src/peer-ledger.ts");
  const logs: string[] = [];
  const roster = [{ card: { id: `local.${vNow.actor}`, name: "vercel" }, ts: Date.now() }] as unknown as import("@cotal-ai/core").Presence[];
  const stopRec = await startLedgerRecorder(SP, () => roster, async () => [{ id: `local.${vOld.actor}`, name: "vercel", ts: Date.now() - 3600_000 }], (m) => logs.push(m), 10);
  stopRec();
  const led = readLedger(SP);
  assert(led[`local.${vNow.actor}`]?.name === "vercel" && led[`local.${vOld.actor}`]?.name === "vercel", "the remote ledger recorder keeps the roster's ids AND the DM backlog's earlier ones");
  const stop2 = await startLedgerRecorder(SP, () => roster, async () => {
    throw new Error("no admin");
  }, (m) => logs.push(m), 10);
  stop2();
  assert(logs.some((l) => /couldn't seed from the DM backlog.*no admin/.test(l)), "…a failed seed is a loud log line, never a silent empty ledger");
  const mb = (await import("node:fs")).readFileSync(new URL("../src/mailbox.ts", import.meta.url), "utf8");
  assert(/if \(creds\) \{[\s\S]*startLedgerRecorder\(/.test(mb) && /watchPresence: !!creds/.test(mb), "the mailbox records the ledger on a remote space (forwarder off there)");
  assert(/only vercel's current mesh id is known on team2027/.test(own.remoteNoPastIdsNote("vercel", "team2027")), "with no earlier ids known the view says so instead of a complete-looking empty result");
}

console.log("hosted here (one machine of several on a remote space)");
const { hostingOf, hosting, localManagerInstanceId } = await import("../src/hosted.ts");
const { createManagerInstanceIdentity } = await import("@cotal-ai/workspace");
const { hostedLagTargets } = await import("../src/status.ts");
const { standInRefusal, forwardSubjects } = await import("../src/sleep-host.ts");
const { ManagerControl } = await import("../src/control.ts");
const ctlNoMgr = new ManagerControl("remotetest-s", "tls://127.0.0.1:9");
const psNoMgr = await ctlNoMgr.ps(1000, 1000);
await ctlNoMgr.close();
assert(!psNoMgr.ok && /no manager of this machine has registered in remote space/.test(psNoMgr.error ?? ""), `before this machine's manager registered, control refuses to address any manager — ${psNoMgr.error}`);
assert(localManagerInstanceId("remotetest-s") === undefined, "no local instance id before a manager registered");
const LOCAL = "a".repeat(26);
createManagerInstanceIdentity(sroot, "remotetest-s", () => ({ instanceId: LOCAL, serveIdentity: newIdentity() }));
assert(localManagerInstanceId("remotetest-s") === LOCAL, "the local instance id is cotal's persisted manager identity under the record root");
const ours = { name: "a", id: "UAAA", instanceId: LOCAL, lifecycleUid: "b".repeat(26) };
const theirs = { name: "x", id: "UXXX", instanceId: "c".repeat(26), lifecycleUid: "d".repeat(26) };
assert(hostingOf({ name: "a", personaHere: true, row: ours, localInstanceId: LOCAL }).here, "our manager's seat + our persona → hosted here");
assert(!hostingOf({ name: "x", personaHere: true, row: theirs, localInstanceId: LOCAL }).here, "another instance's seat → not here, even with a same-named persona");
assert(!hostingOf({ name: "a", personaHere: false, row: ours, localInstanceId: LOCAL }).here, "no persona here → not here");
assert(!hostingOf({ name: "a", personaHere: true, row: undefined, localInstanceId: LOCAL }).here, "not in our ps → not here");
assert(!hostingOf({ name: "a", personaHere: true, row: { ...ours, instanceId: undefined }, localInstanceId: LOCAL }).here, "a ps row without an instance id is never assumed ours");
assert(hosting("remotetest-local", "anything", undefined).here, "local spaces: every agent is hosted here");
const targets = hostedLagTargets([ours, theirs, { name: "y", id: "UYYY", instanceId: LOCAL }], LOCAL);
assert(targets.length === 1 && targets[0]!.name === "a" && targets[0]!.durable === `dm_local-UAAA-${"b".repeat(26)}`, `lag is claimed only for our instance's seats, by exact durable — ${JSON.stringify(targets)}`);
assert(hostedLagTargets([ours], undefined).length === 0, "no local instance → no lag claimed");
const { bangNoFolderReason } = await import("../src/hosted.ts");
const bangFar = bangNoFolderReason({ name: "evals", remote: true, personaHere: false, host: "mini.local", localHost: "laptop" });
assert(bangFar === '"evals" is hosted on another machine (mini.local) — !cmd runs only for agents hosted here', `!cmd for another machine's agent says so, naming its host — ${bangFar}`);
assert(bangNoFolderReason({ name: "evals", remote: true, personaHere: false, localHost: "laptop" }) === '"evals" is hosted on another machine — !cmd runs only for agents hosted here', "…and omits the host when its card reports none");
assert(/runs on this host but not under this paw/.test(bangNoFolderReason({ name: "evals", remote: true, personaHere: false, host: "laptop", localHost: "laptop" })), "…never claims \"another machine\" when the card's host is this one");
assert(/^no registered folder for "a"/.test(bangNoFolderReason({ name: "a", remote: false, personaHere: false, localHost: "laptop" })), "open mesh: the old message (every agent is hosted here)");
assert(/^no registered folder for "a"/.test(bangNoFolderReason({ name: "a", remote: true, personaHere: true, localHost: "laptop" })), "remote, persona here but no folder: the registry message, not \"another machine\"");
const { elsewhereOf, elsewhereBang, elsewhereFiles, elsewhereBanner, elsewhereLabel } = await import("../src/hosted.ts");
const tele = elsewhereOf({ teleported: { to: "ssh:mini", cwd: "/Users/a/.paw/repos/o/tp" }, remote: true, personaHere: true, localHost: "laptop" });
assert(tele?.how === "teleported" && elsewhereLabel(tele) === "ssh:mini · /Users/a/.paw/repos/o/tp", "teleported: where + the folder there");
assert(elsewhereLabel(elsewhereOf({ teleported: { to: "ssh:mini" }, remote: true, personaHere: true, localHost: "laptop" })!) === "ssh:mini", "…the host alone when the folder there was never recorded");
assert(elsewhereOf({ teleported: { to: "origin" }, remote: true, personaHere: true, localHost: "laptop" })?.where === "the machine it came from", "a brought-back copy names no fake host");
assert(elsewhereOf({ remote: true, personaHere: false, host: "mini.local", localHost: "laptop" })?.where === "mini", "another machine's agent (no persona here): its card's host, by its first label");
assert(elsewhereOf({ remote: true, personaHere: false, host: "683e51da039598", machine: "fly-agents", localHost: "laptop" })?.where === "fly-agents", "…or by the machine name its card carries (the fly box)");
assert(elsewhereOf({ remote: true, personaHere: false, localHost: "laptop" })?.where === "another machine", "…or 'another machine' when its card reports none");
assert(elsewhereOf({ remote: true, personaHere: false, host: "laptop", localHost: "laptop" }) === undefined, "same host (another paw on this box): its files are here, not elsewhere");
assert(elsewhereOf({ remote: true, personaHere: true, localHost: "laptop" }) === undefined && elsewhereOf({ remote: false, personaHere: false, localHost: "laptop" }) === undefined, "hosted here / open mesh: not elsewhere");
assert(elsewhereBang("tracepaper", tele!) === "!cmd runs on this machine, not on ssh:mini where tracepaper works", "!cmd refusal names where it works");
assert(elsewhereFiles("tracepaper", tele!, ["[Image #1]"]) === "not sent — tracepaper runs on ssh:mini and can't open [Image #1] (a file on this machine)", "a local path to a remote agent is refused");
assert(elsewhereBanner(tele!) === "logs, ctx, !cmd and files are on ssh:mini — from here you message it over the mesh", "chat banner line");
const sRec = { name: "a", folder: "/x", since: 0, cursorSeq: 1, reason: "", instanceId: LOCAL };
assert(standInRefusal({ remote: true, rec: sRec, localInstanceId: LOCAL, personaHere: true }) === undefined, "the host stands in for a record slept by this machine");
assert(/another machine/.test(standInRefusal({ remote: true, rec: { ...sRec, instanceId: "c".repeat(26) }, localInstanceId: LOCAL, personaHere: true }) ?? ""), "…never for one slept from another manager instance");
assert(!!standInRefusal({ remote: true, rec: { ...sRec, instanceId: undefined }, localInstanceId: LOCAL, personaHere: true }), "…nor one that names no instance");
assert(!!standInRefusal({ remote: true, rec: sRec, localInstanceId: LOCAL, personaHere: false }), "…nor one whose persona is not here");
assert(standInRefusal({ remote: false, rec: { ...sRec, instanceId: undefined }, personaHere: false }) === undefined, "open mesh: unchanged");
const fs2 = forwardSubjects("remotetest-s", { owner: DEV_OWNER, actor: "UNEW" }, [`cotal.remotetest-s.inst.local.USTAND.local.US1`, `cotal.remotetest-s.inst.local.UOLD.local.US1`, `cotal.remotetest-s.inst.local.USTAND.local.US2`]);
assert(fs2.length === 2 && fs2.every((s) => s.startsWith("cotal.remotetest-s.inst.local.UNEW.local.US")), "forward subjects: the new seat, once per original sender");

console.log("the stand-in's identity on a remote space");
const { standInEndpointAuth, standInPrincipal } = await import("../src/sleep-dial.ts");
const { isStandIn } = await import("../src/roster.ts");
assert(!isStandIn("remotetest-s", "a", "local.whatever"), "no stand-in minted yet → nothing reads as one");
const sp = standInPrincipal("remotetest-s", "a");
const spPath = join(process.env.PAW_HOME!, "spaces", "remotetest-s", "sleep", "a.standin.nkey");
assert(sp.owner === DEV_OWNER && sp.actor.startsWith("U") && (statSync(spPath).mode & 0o777) === 0o600, "a persisted 0600 nkey of its own (never the agent's seat identity)");
assert(standInPrincipal("remotetest-s", "a").actor === sp.actor, "stable across calls (a re-raised stand-in keeps its DM subject)");
assert(isStandIn("remotetest-s", "a", `local.${sp.actor}`), "the roster recognises the remote stand-in by its nkey");
const sAuth = await standInEndpointAuth("remotetest-s", "a");
assert(!!sAuth.creds && idFromCreds(sAuth.creds) === sp.actor && sAuth.tls === true && !!sAuth.lifecycleUid, "its presence cred is cotal's `agent` for the stand-in nkey, TLS required");
assert(sAuth.kind === "endpoint", "…registered as kind `endpoint` (an authed `agent` presence must prove a provisioned dm_ durable; a stand-in consumes nothing)");
assert(!(credsClaims(sAuth.creds!).nats?.pub?.allow ?? []).some((p) => p.includes(".chat.")), "…with no channel publish rows");
rm.removeRemoteMesh("remotetest-s");

console.log("the CLI refuses a non-local --server with no record, or two --server flags, before it boots or dials anything (#142)");
{
  const { spawnSync } = await import("node:child_process");
  const { existsSync, readdirSync, realpathSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const repo = fileURLToPath(new URL("..", import.meta.url));
  const home = realpathSync(mkdtempSync(join(tmpdir(), "paw-remote-cli-home-")));
  const cotalHome = realpathSync(mkdtempSync(join(tmpdir(), "paw-remote-cli-cotal-")));
  const deadPort = await new Promise<number>((r) => {
    const s = createServer();
    s.listen(0, "127.0.0.1", () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => r(p));
    });
  });
  const env: NodeJS.ProcessEnv = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("PAW_") && !k.startsWith("COTAL_")));
  Object.assign(env, {
    PAW_HOME: home,
    PAW_SPACE: "remotetest-local",
    PAW_RELEASE: "dev",
    PAW_SERVER: `nats://127.0.0.1:${deadPort}`,
    COTAL_HOME: cotalHome,
    COTAL_SKIP_CONNECTOR_SEED: "1",
  });
  const paw = (...args: string[]) => spawnSync(process.execPath, [join(repo, "bin", "paw.mjs"), ...args], { cwd: repo, env, encoding: "utf8", timeout: 60_000 });
  /** Every path under `dir` whose name or (small) contents mention `needle`. */
  const mentions = (dir: string, needle: string): string[] => {
    const hits: string[] = [];
    for (const e of readdirSync(dir, { withFileTypes: true, recursive: true })) {
      const p = join(e.parentPath, e.name);
      if (p.includes(needle)) hits.push(p);
      else if (e.isFile() && statSync(p).size < 1_000_000 && readF(p, "utf8").includes(needle)) hits.push(p);
    }
    return hits;
  };
  const noTrace = (what: string) => {
    assert(!existsSync(join(home, "spaces", "remotetest-w")), `${what}: no $PAW_HOME/spaces/remotetest-w (no lock, mailbox or registry state)`);
    const left = [...mentions(home, "remotetest-w"), ...mentions(cotalHome, "remotetest-w")];
    assert(left.length === 0, `${what}: nothing under PAW_HOME or COTAL_HOME names the space${left.length ? ` — ${left.join(", ")}` : ""}`);
    const ps = spawnSync("pgrep", ["-f", "remotetest-w"], { encoding: "utf8" });
    assert(ps.status === 1 && ps.stdout.trim() === "", `${what}: no process names the space (no mesh, manager, hub or mailbox started)`);
  };
  const remote = "tls://127.0.0.1:9";

  const w = paw("web", "--space", "remotetest-w", "--server", remote, "--no-open");
  assert(w.status === 1 && /has no remote record here/.test(w.stderr) && /paw mesh add remotetest-w --server tls:\/\/127\.0\.0\.1:9 --root/.test(w.stderr), `paw web --server tls://… on an unrecorded space exits 1 with the guard line — ${w.stderr.trim().split("\n")[0]?.slice(0, 120)}`);
  noTrace("paw web");
  const wc = paw("web", "--space", "remotetest-w", "--creds", "/tmp/p.creds", "--no-open");
  assert(wc.status === 1 && /web takes no --creds/.test(wc.stderr) && !wc.stderr.includes("/tmp/p.creds"), `paw web --creds exits 1 with the participant line, never echoing the path — ${wc.stderr.trim().split("\n")[0]?.slice(0, 120)}`);
  noTrace("paw web --creds");
  const c = paw("chat", "--space", "remotetest-w", "--server", remote);
  assert(c.status === 1 && /has no remote record here/.test(c.stderr), `paw chat --server tls://… on an unrecorded space exits 1 with the guard line — ${c.stderr.trim().split("\n")[0]?.slice(0, 120)}`);
  noTrace("paw chat");
  const dup = paw("web", "--space", "remotetest-w", "--server", `nats://127.0.0.1:${deadPort}`, "--server", remote, "--no-open");
  assert(dup.status === 1 && /--server given 2 times/.test(dup.stderr), `paw web with a local --server and then a tls:// one exits 1 at the gate — ${dup.stderr.trim().split("\n")[0]?.slice(0, 120)}`);
  noTrace("paw web --server ×2");
  const plain = paw("web", "--space", "remotetest-w", "--server", "nats://198.51.100.7:4222", "--no-open");
  assert(plain.status === 1 && /is not a local broker/.test(plain.stderr) && /has no remote record here/.test(plain.stderr), `paw web --server nats://<non-loopback> on an unrecorded space exits 1 with the guard line — ${plain.stderr.trim().split("\n")[0]?.slice(0, 120)}`);
  noTrace("paw web --server nats://<non-loopback>");

  // `paw mesh add` writes the record, so its --server must pass the gate (offline: it dials nothing).
  const wroot = realpathSync(mkdtempSync(join(tmpdir(), "paw-remote-cli-signer-")));
  mkdirSync(join(wroot, ".cotal", "auth"), { recursive: true });
  writeFileSync(join(wroot, ".cotal", "auth", "auth.json"), JSON.stringify(stripSpaceAuth(await createSpaceAuth("remotetest-w"))), { mode: 0o600 });
  const m = paw("mesh", "add", "remotetest-w", "--server", remote, "--root", wroot);
  const saved = (() => {
    const prev = process.env.PAW_HOME;
    process.env.PAW_HOME = home;
    try {
      return rm.readRemoteMesh("remotetest-w");
    } finally {
      process.env.PAW_HOME = prev;
    }
  })();
  assert(m.status === 0 && saved?.server === remote, `paw mesh add … --server tls://… still passes the gate and records the space — ${(m.stderr || m.stdout).trim().split("\n")[0]?.slice(0, 120)}`);
  const other = paw("chat", "--space", "remotetest-w", "--server", "tls://127.0.0.1:10");
  assert(other.status === 1 && /is not space "remotetest-w"'s broker \(tls:\/\/127\.0\.0\.1:9\)/.test(other.stderr), `a recorded space with another --server is refused at the gate — ${other.stderr.trim().split("\n")[0]?.slice(0, 120)}`);
  const dupR = paw("chat", "--space", "remotetest-w", "--server", remote, "--server", "tls://127.0.0.1:10");
  assert(dupR.status === 1 && /--server given 2 times/.test(dupR.stderr), `a recorded space with its own --server and then another is refused at the gate — ${dupR.stderr.trim().split("\n")[0]?.slice(0, 120)}`);
  const ps = spawnSync("pgrep", ["-f", "remotetest-w"], { encoding: "utf8" });
  assert(ps.status === 1, "…and nothing was started for it");
  for (const d of [home, cotalHome, wroot]) rmSync(d, { recursive: true, force: true });
}

for (const d of [process.env.PAW_HOME!, process.env.COTAL_HOME!, root, sroot]) rmSync(d, { recursive: true, force: true });
if (failures) {
  console.error(`\ncheck:remote — ${failures} failure(s)`);
  process.exit(1);
}
console.log("\ncheck:remote — all ok");
