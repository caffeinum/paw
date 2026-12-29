/**
 * Acceptance checks for `paw web` (src/web.ts) — the local http+ws daemon on 127.0.0.1 that a browser
 * reads paw's own state through. Hermetic: no mesh, no manager, no live agents, no tty, no browser.
 * Every other paw check runs with nothing else alive and this one must too, so everything real arrives
 * through a stubbed {@link WebDeps} — what is under test is the contract a browser sees, not whether the
 * mesh happens to be up.
 *
 * What these defend, in order of what it costs to get wrong:
 *
 *  1. **Origin and Host.** There is no token (operator's call), so these two are the ONLY thing between
 *     a page you happen to have open and a process that can DM as you. A cross-site fetch always carries
 *     an Origin; DNS rebinding arrives on a hostile Host that resolves to loopback. And CORS does not
 *     cover a WebSocket at all — the browser completes that handshake and hands the page a live feed of
 *     your DMs unless the server refuses the upgrade itself.
 *  2. **The WebSocket framing**, which is hand-rolled — the largest block of code here and the one with
 *     no library behind it. Its failure mode is the nastiest kind: a length read at the wrong width
 *     consumes the wrong number of bytes and leaves the stream MISALIGNED, after which every later frame
 *     is garbage and the feed dies silently rather than erroring. Hence the weight below on length
 *     boundaries, fragments, masking, split reads and the close handshake.
 *  3. **The conversation admits only the human's own mail.** The tap sees the whole space; if channel
 *     traffic or agent↔agent DMs enter the human's stream then everything is unread from day one and the
 *     unread signal is dead before anyone uses it. This is the check that protects the feature.
 *  4. **A busy port fails loud.** Auto-incrementing is the failure that looks like success: the operator
 *     opens the port they asked for, finds this morning's stale daemon, and debugs the wrong process.
 *  5. **The wire shapes**, so the client and the daemon cannot drift apart silently.
 *
 * Run: pnpm check:web
 */
import { connect, createServer, type Socket } from "node:net";
import { request } from "node:http";
import { fileURLToPath } from "node:url";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Conversation,
  Village,
  allowedHost,
  allowedOrigin,
  keyOf,
  parseArgs,
  inviteText,
  serveStatic,
  startWebServer,
} from "../src/web.ts";

const ESC = String.fromCharCode(27);
const NUL = String.fromCharCode(0);

// `/api/read` WRITES the shared inbox cursor, so point PAW_HOME at a temp dir before anything can touch
// the operator's real one. src/cursor.ts resolves it per call, so setting it here is early enough.
process.env.PAW_HOME = mkdtempSync(join(tmpdir(), "paw-web-home-"));

let failures = 0;
function assert(cond: boolean, msg: string): void {
  if (cond) console.log(`  ok  ${msg}`);
  else {
    failures++;
    console.error(`  FAIL  ${msg}`);
  }
}

type Entry = { from: string; text: string; ts: number; dir?: "in" | "out"; to?: string };

/* ── args ─────────────────────────────────────────────────────────────────────────────────────── */

assert(parseArgs([]).port === 7788, "the default port is 7788 — 7799 belongs to `cotal web` and both run at once");
assert(parseArgs(["--port", "9000"]).port === 9000, "--port is honoured");
assert(parseArgs([]).open === true && parseArgs(["--no-open"]).open === false, "--no-open suppresses the browser launch");
for (const bad of [["--port", "0"], ["--port", "70000"], ["--port", "http"], ["--port"], ["--prot", "9000"]]) {
  let threw = false;
  try {
    parseArgs(bad);
  } catch {
    threw = true;
  }
  assert(threw, `\`paw web ${bad.join(" ")}\` fails loud rather than falling back to a default port`);
}
// #142: `cotal web --creds <participant.creds>` habits get a dedicated refusal, never the generic
// unknown-argument line, and never the creds path echoed back.
for (const bad of [["--creds", "/tmp/p.creds"], ["--creds=/tmp/p.creds"], ["--lifecycle-uid", "u1"], ["--lifecycle-uid=u1"], ["--space", "s", "--creds", "/tmp/p.creds"]]) {
  let msg = "";
  try {
    parseArgs(bad);
  } catch (e) {
    msg = (e as Error).message;
  }
  assert(
    /admin observer/.test(msg) && /paw mesh add/.test(msg) && /cotal join/.test(msg) && !/unknown argument/.test(msg),
    `\`paw web ${bad.join(" ")}\` is refused with what paw web needs instead (admin observer, paw mesh add, cotal join)`,
  );
  assert(!msg.includes("/tmp/p.creds"), `…and the refusal never echoes the creds path (${bad[0]})`);
}

/* ── Origin and Host, as pure rules ───────────────────────────────────────────────────────────── */

const P = 7788;
assert(allowedOrigin(`http://127.0.0.1:${P}`, P), "the loopback origin the page is served from is allowed");
assert(allowedOrigin(`http://localhost:${P}`, P), "localhost is the same daemon by another name and is allowed");
assert(allowedOrigin(`http://[::1]:${P}`, P), "the IPv6 loopback spelling is allowed");
assert(allowedOrigin(undefined, P), "a request with NO Origin is allowed — that is curl, not a page");

assert(!allowedOrigin("http://evil.example", P), "an unknown origin is refused");
assert(!allowedOrigin("https://evil.example", P), "https makes no difference to an unknown origin");
// A `startsWith` / `includes` check passes every one of these. They are the bug, not paranoia.
assert(!allowedOrigin(`http://127.0.0.1:${P}.evil.example`, P), "a look-alike HOST beginning with the address is refused");
assert(!allowedOrigin(`http://evil.example/http://127.0.0.1:${P}`, P), "the address appearing in a PATH is refused");
assert(!allowedOrigin(`http://127.0.0.1:${P}@evil.example`, P), "userinfo smuggling the address is refused");
assert(!allowedOrigin(`http://127.0.0.1:${P + 1}`, P), "the right host on the WRONG port is refused — another daemon is not this one");
assert(!allowedOrigin("null", P), "the literal `null` origin (sandboxed iframe, data: URL) is refused, and is not the same as absent");
assert(!allowedOrigin("http://127.0.0.1", P), "a portless loopback origin is refused rather than assumed to mean this port");

assert(allowedHost(`127.0.0.1:${P}`, P) && allowedHost(`localhost:${P}`, P), "a loopback Host is allowed");
assert(allowedHost(`LOCALHOST:${P}`, P), "the Host comparison is case-insensitive, as DNS is");
assert(!allowedHost(undefined, P), "a request with NO Host is refused — every HTTP/1.1 request carries one");
assert(!allowedHost(`paw.evil.example:${P}`, P), "a rebinding Host pointed at loopback is refused");
assert(!allowedHost(`127.0.0.1:${P + 1}`, P), "a loopback Host on the wrong port is refused");

/* ── the conversation admits only the human's own mail ────────────────────────────────────────── */

const ME = "local.humanid";
const parts = (s: string) => [{ kind: "text", text: s }];
const fakeEp = (history: unknown[] = []) =>
  ({
    space: "webcheck",
    card: { id: ME, name: "you" },
    getRoster: () => [{ card: { id: "local.devweb", name: "dev-web" } }],
    dmHistory: async () => history,
  }) as never;

const convo = new Conversation(fakeEp());
const inbound = convo.accept({ id: "m1", from: { id: "local.devweb", name: "dev-web" }, to: ME, ts: 100, parts: parts("on it") } as never);
assert(inbound?.dir === "in" && inbound.from === "dev-web" && inbound.text === "on it", "a DM addressed to you is accepted as incoming");
const outbound = convo.accept({ id: "m2", from: { id: ME, name: "you" }, to: "local.devweb", ts: 200, parts: parts("ship it") } as never);
assert(outbound?.dir === "out" && outbound.to === "dev-web", "your own DM is accepted as outgoing, with the recipient NAMED from the roster");

// THE ONE THAT PROTECTS THE FEATURE. The tap sees the whole space, not just your mail.
assert(
  convo.accept({ id: "m3", from: { id: "local.voice", name: "voice" }, to: "local.via", ts: 300, parts: parts("@via look") } as never) === undefined,
  "a DM between two OTHER agents never enters the human's conversation — otherwise unread is lit forever",
);
assert(
  convo.accept({ id: "m4", from: { id: "local.voice", name: "voice" }, ts: 400, parts: parts("posted to #general") } as never) === undefined,
  "channel traffic never enters the human's conversation",
);
assert(convo.accept(undefined as never) === undefined, "an undefined frame is survived — core does not try/catch the tap handler");
assert(convo.accept({ ts: 500, parts: [] } as never) === undefined, "a control reply carrying no `from` is survived rather than dereferenced");
assert(
  convo.accept({ id: "m1", from: { id: "local.devweb", name: "dev-web" }, to: ME, ts: 100, parts: parts("on it") } as never) === undefined,
  "a re-delivered message id is not accepted twice",
);
assert(convo.entries().length === 2, "only the two entries that are actually yours are held");

// After a fleet restart every agent carries a NEW id, and the roster can lag or be gone: an outgoing
// DM accepted before that id has been seen sending keeps the raw id, and the client's optimistic row
// (matched on the NAME) shows "waiting" forever. The name must land as soon as it is learnable.
const late = new Conversation(fakeEp());
const unnamed = late.accept({ id: "u1", from: { id: ME, name: "you" }, to: "local.newvibe", ts: 600, parts: parts("hey") } as never);
assert(unnamed?.dir === "out" && unnamed.to === "local.newvibe", "an unresolvable recipient stays an id — never guessed");
late.accept({ id: "u2", from: { id: "local.newvibe", name: "vibeos-landing" }, to: ME, ts: 700, parts: parts("hey back") } as never);
assert(late.entries().find((e) => e.dir === "out")?.to === "vibeos-landing", "the id is re-resolved on read once that peer has spoken");
const lateHist = new Conversation(fakeEp([{ id: "h9", from: { id: ME, name: "you" }, to: "local.newvibe", ts: 600, parts: parts("hey") }]));
await lateHist.reconcile();
assert(lateHist.entries()[0]?.to === "local.newvibe", "a reconciled history entry to an unseen id keeps the id");
lateHist.accept({ id: "h10", from: { id: "local.newvibe", name: "vibeos-landing" }, to: ME, ts: 700, parts: parts("yo") } as never);
assert(lateHist.entries()[0]?.to === "vibeos-landing", "a reconciled history entry is re-resolved too, not only the live tail");

/* ── a DM to a sleeping agent lands on its stand-in id, and is shown as that agent's ─────────────── */
{
  // `paw dm queue` / the web composer while queue sleeps resolves to the sleep host's stand-in; the host wakes
  // queue and re-delivers. The stand-in is lowered after, the ledger never records it — and every inbox listed
  // a conversation titled `local.<stand-in nkey>` (2026-12-16).
  const { claimStandInIdentity, standInActor } = await import("../src/sleep-state.ts");
  const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
  const { writeLedger } = await import("../src/peer-ledger.ts");
  const standInEp = (space: string, history: unknown[]) =>
    ({ space, card: { id: ME, name: "you" }, getRoster: () => [], dmHistory: async () => history }) as never;

  const REMOTE = "webcheck-remote";
  writeRemoteMesh({ space: REMOTE, server: "tls://broker.example:4222", root: process.env.PAW_HOME!, ts: new Date(0).toISOString() });
  claimStandInIdentity(REMOTE, "queue", { id: "USTANDINQUEUE", seed: "SFAKESEED" });
  const remote = new Conversation(standInEp(REMOTE, [{ id: "s1", from: { id: ME, name: "you" }, to: "local.USTANDINQUEUE", ts: 1000, parts: parts("smoke it") }]));
  await remote.reconcile();
  assert(remote.entries()[0]?.to === "queue", "remote space: a DM to a stand-in id is named after the agent its persisted stand-in nkey belongs to");
  const live = remote.accept({ id: "s2", from: { id: ME, name: "you" }, to: "local.USTANDINQUEUE", ts: 1100, parts: parts("hey") } as never);
  assert(live?.to === "queue", "remote space: a live-tapped DM to a lowered stand-in is named too");
  const stranger = new Conversation(standInEp(REMOTE, [{ id: "s3", from: { id: ME, name: "you" }, to: "local.UNOBODYKNOWS", ts: 1200, parts: parts("?") }]));
  await stranger.reconcile();
  assert(stranger.entries()[0]?.to === "local.UNOBODYKNOWS", "remote space: an id that is no stand-in of ours and unknown to the ledger stays a raw id");

  const OPEN = "webcheck-open";
  writeLedger(OPEN, { "local.oldqueue": { name: "queue", first: 1, last: 2 } });
  const openId = `local.${standInActor(OPEN, "queue")}`;
  const open = new Conversation(standInEp(OPEN, [{ id: "s4", from: { id: ME, name: "you" }, to: openId, ts: 1300, parts: parts("wake") }]));
  await open.reconcile();
  assert(open.entries()[0]?.to === "queue", "open mesh: a DM to a stand-in's stable actor is named after the agent it hashes from");
  const otherSpace = new Conversation(standInEp(OPEN, [{ id: "s5", from: { id: ME, name: "you" }, to: `local.${standInActor("elsewhere", "queue")}`, ts: 1400, parts: parts("x") }]));
  await otherSpace.reconcile();
  assert(otherSpace.entries()[0]?.to?.startsWith("local.pawsleep_") === true, "open mesh: another space's stand-in actor is not ours to name");
}

/* ── a name lookup that misses does not re-scan the sleep dir; one bad stand-in file breaks nothing else ── */
{
  // Each miss re-read every `*.standin.nkey` (3.9 ms with 200 of them): 1000 DMs to an unknown id held the web
  // daemon's loop for ~4 s. The index is read once and reused until the sleep dir changes.
  const fs = (await import("node:fs")).default;
  const { syncBuiltinESMExports } = await import("node:module");
  const { claimStandInIdentity, sleepPath } = await import("../src/sleep-state.ts");
  const { recipientName } = await import("../src/peer-name.ts");
  const { writeRemoteMesh } = await import("../src/remote-mesh.ts");
  const BIG = "webcheck-many-standins";
  writeRemoteMesh({ space: BIG, server: "tls://broker.example:4222", root: process.env.PAW_HOME!, ts: new Date(0).toISOString() });
  for (let i = 0; i < 200; i++) claimStandInIdentity(BIG, `agent${i}`, { id: `USTANDIN${i}`, seed: `SSEED${i}` });
  assert(claimStandInIdentity(BIG, "agent7", { id: "UOTHER", seed: "SOTHER" }).id === "USTANDIN7", "a second claim returns the stand-in already on disk");
  assert(recipientName(BIG, "local.USTANDIN199") === "agent199", "a persisted stand-in resolves among 200");

  const realReaddir = fs.readdirSync;
  const realRead = fs.readFileSync;
  let reads = 0;
  (fs as { readdirSync: unknown }).readdirSync = (...a: unknown[]) => (reads++, (realReaddir as (...x: unknown[]) => unknown)(...a));
  (fs as { readFileSync: unknown }).readFileSync = (...a: unknown[]) => (reads++, (realRead as (...x: unknown[]) => unknown)(...a));
  syncBuiltinESMExports();
  const t0 = performance.now();
  try {
    for (let i = 0; i < 1000; i++) {
      assert(recipientName(BIG, `local.UNKNOWN${i % 7}`) === undefined, "an unknown id stays unnamed");
      assert(recipientName(BIG, `local.pawsleep_${i % 7}`) === undefined, "an unknown pawsleep_ id stays unnamed");
    }
  } finally {
    (fs as { readdirSync: unknown }).readdirSync = realReaddir;
    (fs as { readFileSync: unknown }).readFileSync = realRead;
    syncBuiltinESMExports();
  }
  const ms = performance.now() - t0;
  assert(reads === 0, `2000 missed lookups re-read the disk ${reads} times — the stand-in index and ledger must be reused while unchanged`);
  assert(ms < 1000, `2000 missed lookups took ${ms.toFixed(0)} ms with 200 stand-in files`);

  claimStandInIdentity(BIG, "latecomer", { id: "USTANDINLATE", seed: "SLATE" });
  assert(recipientName(BIG, "local.USTANDINLATE") === "latecomer", "a stand-in minted after the index was built is found (the dir changed)");

  const bad = join(sleepPath(BIG), "broken.standin.nkey");
  writeFileSync(bad, "{not json");
  const errs: string[] = [];
  const realErr = console.error;
  console.error = (...a: unknown[]) => void errs.push(a.join(" "));
  try {
    assert(recipientName(BIG, "local.USTANDIN3") === "agent3", "one malformed stand-in file does not stop other ids resolving");
    assert(recipientName(BIG, "local.UNOBODY") === undefined, "…nor turn a miss into a throw");
    claimStandInIdentity(BIG, "after-bad", { id: "USTANDINAFTER", seed: "SAFTER" }); // the dir changes → a rebuild
    assert(recipientName(BIG, "local.USTANDINAFTER") === "after-bad", "a rebuilt index still skips the bad file and finds the rest");
  } finally {
    console.error = realErr;
  }
  assert(errs.length === 1 && errs[0]!.includes(bad), `the malformed stand-in file is reported once, by path (got ${JSON.stringify(errs)})`);
}

/* ── a stale-id forward of a DM already held is the same message ─────────────────────────────── */
{
  const { forwardId, forwardNote } = await import("../src/forward-mark.ts");
  const OLD = "local.olddev", NEW = "local.devweb";
  const fwdParts = (s: string) => [{ kind: "text", text: forwardNote(OLD) }, ...parts(s)];
  const c1 = new Conversation(fakeEp());
  c1.accept({ id: "o1", from: { id: ME, name: "you" }, to: OLD, ts: 900, parts: parts("still there?") } as never);
  const dup = c1.accept({ id: forwardId("o1", NEW), from: { id: ME, name: "you" }, to: NEW, ts: 900, parts: fwdParts("still there?") } as never);
  assert(dup === undefined && c1.entries().length === 1, "the forward of a live-tapped DM is dropped — one message, the original kept");
  const c2 = new Conversation(fakeEp([{ id: "o2", from: { id: ME, name: "you" }, to: OLD, ts: 950, parts: parts("ping") }]));
  await c2.reconcile();
  assert(
    c2.accept({ id: forwardId("o2", NEW), from: { id: ME, name: "you" }, to: NEW, ts: 950, parts: fwdParts("ping") } as never) === undefined && c2.entries().length === 1,
    "the forward of a reconciled-history DM is dropped too",
  );
  const c3 = new Conversation(fakeEp());
  const lone = c3.accept({ id: forwardId("o3", ME), from: { id: NEW, name: "dev-web" }, to: ME, ts: 960, parts: fwdParts("done") } as never);
  assert(lone?.text === "done" && lone.forwardedFrom === OLD, "a forward whose original isn't held shows once: the sender's words, marked forwarded, no note");
}

/* ── the Village tracker: DM edges + last-spoken lines from the whole-space tap ─────────────────── */
{
  const ME = "local.humanid";
  const parts = (t: string) => [{ kind: "text", text: t }];
  const v = new Village(ME);
  // agent a DMs agent b — but b's id isn't known yet (nobody has seen b send), so no edge can form.
  v.note({ id: "e1", from: { id: "local.a", name: "alpha" }, to: "local.b", ts: 100, parts: parts("hi b") } as never);
  assert(v.snapshot().edges.length === 0, "village: an edge whose recipient id isn't resolved to a name yet is NOT drawn");
  assert(v.snapshot().last["alpha"]?.text === "hi b", "village: the sender's last-spoken line is recorded");
  // b now sends (resolving its name); a→b becomes drawable on the NEXT a→b frame.
  v.note({ id: "e2", from: { id: "local.b", name: "beta" }, to: "local.a", ts: 110, parts: parts("hi a") } as never);
  assert(v.snapshot().edges.length === 1, "village: a reply from beta resolves the pair and forms one edge");
  v.note({ id: "e3", from: { id: "local.a", name: "alpha" }, to: "local.b", ts: 120, parts: parts("again") } as never);
  const eg = v.snapshot().edges[0];
  assert(eg.count === 2 && eg.a <= eg.b, "village: repeated traffic increments the edge weight; the pair key is name-sorted");
  // a channel post is NOT a pairwise edge, but it still updates the sender's last line.
  v.note({ id: "e4", from: { id: "local.a", name: "alpha" }, channel: "general", ts: 130, parts: parts("posted") } as never);
  assert(v.snapshot().edges.length === 1, "village: a channel post creates no edge");
  assert(v.snapshot().last["alpha"]?.text === "posted", "village: a channel post still updates the sender's last line");
  // an edge to "you" resolves against the human id and labels it HUMAN_PEER-side.
  v.note({ id: "e5", from: { id: "local.a", name: "alpha" }, to: ME, ts: 140, parts: parts("for you") } as never);
  assert(v.snapshot().edges.some((e) => e.a === "you" || e.b === "you"), "village: an agent→you DM forms a you-edge");
  // a re-delivered id doesn't double-count.
  const before = v.snapshot().edges.find((e) => e.a !== "you" && e.b !== "you")!.count;
  v.note({ id: "e3", from: { id: "local.a", name: "alpha" }, to: "local.b", ts: 120, parts: parts("again") } as never);
  assert(v.snapshot().edges.find((e) => e.a !== "you" && e.b !== "you")!.count === before, "village: a re-delivered frame id is not counted twice");
  // the shape guard: a control frame with no `from` is survived, not dereferenced.
  v.note(undefined as never);
  v.note({ ts: 200, parts: [] } as never);
  assert(true, "village: an undefined / from-less frame is survived");
}

// A reconcile replaces the history and drops the live entries it now covers, WITHOUT losing the ones
// that arrived after the read started.
const reconciled = new Conversation(fakeEp([{ id: "h1", from: { id: "local.devweb", name: "dev-web" }, to: ME, ts: 100, parts: parts("on it") }]));
reconciled.accept({ id: "h1", from: { id: "local.devweb", name: "dev-web" }, to: ME, ts: 100, parts: parts("on it") } as never);
reconciled.accept({ id: "h2", from: { id: "local.devweb", name: "dev-web" }, to: ME, ts: 900, parts: parts("done") } as never);
await reconciled.reconcile();
assert(reconciled.entries().length === 2, "a reconcile de-duplicates the overlap instead of doubling it");
assert(reconciled.entries().some((e) => e.text === "done"), "a message newer than the re-read survives the reconcile rather than being dropped");

// The dedupe identity must not be forgeable from message CONTENT: under a space separator these two
// distinct messages collapse to one key and one of them silently disappears from the feed.
assert(keyOf({ from: "a", text: "b c", ts: 1 }) !== keyOf({ from: "a b", text: "c", ts: 1 }), "the dedupe key cannot be forged by putting the separator inside a name");
assert(keyOf({ from: "a", text: "b", ts: 1 }).includes(NUL), "the separator is a NUL — no message body can contain one");

/* ── static serving stays inside the bundle ───────────────────────────────────────────────────── */

const fakeRes = () => {
  const out = { status: 0 };
  return { out, res: { writeHead: (s: number) => void (out.status = s), end: () => {} } as never };
};
{
  const { out, res } = fakeRes();
  serveStatic(undefined, "/", res);
  assert(out.status === 503, "with no client bundle the UI 503s and says so — the API stays up regardless");
}
for (const escape of ["/../../etc/passwd", "/..%2f..%2f..%2fetc%2fpasswd", "/assets/../../../../etc/passwd"]) {
  const { out, res } = fakeRes();
  serveStatic("/nonexistent-root", escape, res);
  assert(out.status === 403, `a path escaping the client root is refused (${escape})`);
}

/* ── a live server, against stubs ─────────────────────────────────────────────────────────────── */

const freePort = async (): Promise<number> =>
  new Promise((resolve, reject) => {
    const s = createServer();
    s.on("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      if (typeof a === "string" || a === null) return reject(new Error("no port"));
      const p = a.port;
      s.close(() => resolve(p));
    });
  });

const conv: Entry[] = [
  { from: "you", text: "start on the queue bug", ts: 100, dir: "out", to: "dev-web" },
  { from: "dev-web", text: "on it", ts: 200, dir: "in" },
  { from: "design-web", text: "mock is up", ts: 400, dir: "in" },
];
const sent: Array<{ to: string; text: string }> = [];
const posted: Array<{ channel: string; text: string }> = [];
const deps = {
  space: "webcheck",
  convo: { entries: () => conv },
  status: async () => ({ rows: [{ name: "dev-web", status: "idle" }], errors: ["inbox lag unknown for via"] }),
  trace: (name: string) => {
    if (name !== "dev-web") throw new Error(`paw: no agent named "${name}"`);
    return [{ kind: "assistant", markdown: "**bold** and `code`" }];
  },
  dm: async (to: string, text: string) => {
    sent.push({ to, text });
    // One agent that cannot be reached, so the partial-failure paths (notably /api/invite) are
    // exercised against a real rejection rather than only the happy case.
    if (to === "boom") throw new Error(`paw: no agent named "boom"`);
    return { name: to };
  },
  post: async (channel: string, text: string) => {
    posted.push({ channel, text });
  },
  bash: async (agent: string, command: string) => {
    if (agent === "ghost") throw new Error(`paw: no agent named "ghost"`);
    const { runBash } = await import("../src/bash.ts");
    return runBash(command, process.cwd());
  },
};

// A client bundle to serve, so static handling is exercised over the real socket too, not only in theory.
const root = mkdtempSync(join(tmpdir(), "paw-web-client-"));
writeFileSync(join(root, "index.html"), "<!doctype html><title>paw</title>");
mkdirSync(join(root, "assets"));
writeFileSync(join(root, "assets", "app.js"), "export const x = 1;\n");

const port = await freePort();
const server = await startWebServer({ ...deps, port, clientRoot: root });
const base = `http://127.0.0.1:${port}`;
const ORIGIN = { Origin: base };
assert(server.port === port, "the server reports the port it actually bound");

// A busy port must THROW. Binding elsewhere is worse than not starting.
let busy: Error | undefined;
try {
  const second = await startWebServer({ ...deps, port });
  await second.close();
} catch (e) {
  busy = e as Error;
}
assert(busy !== undefined, "starting on a port already in use THROWS rather than picking another");
assert(busy !== undefined && busy.message.includes(String(port)), "the busy-port error names the port that was refused");

/* ── the wire shapes ──────────────────────────────────────────────────────────────────────────── */

const statusBody = (await (await fetch(`${base}/api/status`, { headers: ORIGIN })).json()) as { space?: string; rows?: unknown; errors?: unknown };
assert(statusBody.space === "webcheck" && Array.isArray(statusBody.rows), "GET /api/status carries the space and its rows");
assert(
  Array.isArray(statusBody.errors) && (statusBody.errors as string[]).length === 1,
  "the status payload carries errors — an inbox lag paw could not query must not render as a measured zero",
);

const inboxBody = (await (await fetch(`${base}/api/inbox?sent=1`, { headers: ORIGIN })).json()) as { space?: string; cursor?: unknown; messages?: Entry[] };
assert(inboxBody.space === "webcheck" && typeof inboxBody.cursor === "number", "GET /api/inbox carries the space and the shared cursor");
assert((inboxBody.messages ?? []).some((m) => m.dir === "out"), "`sent=1` widens to BOTH directions — half a transcript is not a conversation");

const inboxDefault = (await (await fetch(`${base}/api/inbox`, { headers: ORIGIN })).json()) as { messages?: Entry[] };
assert(
  (inboxDefault.messages ?? []).length > 0 && (inboxDefault.messages ?? []).every((m) => m.dir !== "out"),
  "without `sent` the default stays the INBOX, so the flag is the only thing that widens it",
);
const limited = (await (await fetch(`${base}/api/inbox?limit=1`, { headers: ORIGIN })).json()) as { messages?: Entry[]; unread?: number };
assert(limited.messages?.length === 1 && limited.messages[0].text === "mock is up", "`limit` takes the NEWEST — a truncated tail is the useful half");
for (const bad of ["0", "-1", "1.5", "all"]) {
  assert((await fetch(`${base}/api/inbox?limit=${bad}`, { headers: ORIGIN })).status === 400, `limit=${bad} fails loud rather than being clamped silently`);
}

// `unread` is computed HERE, once, so two surfaces cannot disagree about what you have read.
const fresh0 = (await (await fetch(`${base}/api/inbox`, { headers: ORIGIN })).json()) as { unread?: number; cursor?: number };
assert(fresh0.cursor === 0 && fresh0.unread === 2, "the inbox payload carries `unread`, counting the two incoming messages past a cursor of 0");
assert(limited.unread === 2, "`unread` counts the WHOLE conversation, not the page just sliced — otherwise it is a different number per caller");
assert(
  ((await (await fetch(`${base}/api/inbox?sent=1`, { headers: ORIGIN })).json()) as { unread?: number }).unread === 2,
  "`sent=1` widens the messages but not the count — your own sends are never unread",
);

const before = Date.now();
const traceBody = (await (await fetch(`${base}/api/trace/dev-web`, { headers: ORIGIN })).json()) as { name?: string; blocks?: unknown[]; readAt?: number };
assert(traceBody.name === "dev-web" && Array.isArray(traceBody.blocks), "GET /api/trace/<name> names the agent it walked and carries blocks");
// A trace is a SNAPSHOT and the socket pushes only `message` and `status`, so the pane ages silently
// while the agent keeps working. A stale pane that LOOKS live is worse than no pane — the reader trusts
// it. `readAt` is what lets the client say "as of 19:44" instead of implying "now".
assert(typeof traceBody.readAt === "number" && Number.isFinite(traceBody.readAt), "the trace payload stamps `readAt`, so a snapshot cannot pass itself off as live");
assert((traceBody.readAt ?? 0) >= before && (traceBody.readAt ?? 0) <= Date.now(), "`readAt` is when THIS read happened, not a cached or fabricated time");
// Blocks carry SOURCE, not presentation — the contract check:transcript defends. A browser renders the
// markdown itself; ANSI on the wire means somebody rendered for a terminal on the way out.
assert(!JSON.stringify(traceBody).includes(ESC), "no ANSI escape reaches the trace payload");
const unknownTrace = await fetch(`${base}/api/trace/nobody`, { headers: ORIGIN });
assert(unknownTrace.status === 404, "a trace for an unknown agent fails loud");
assert(
  String(((await unknownTrace.json()) as { error?: string }).error ?? "").includes("nobody"),
  "the underlying message reaches the client verbatim — never an empty block list, which reads as a quiet agent",
);
assert((await fetch(`${base}/api/trace/dev-web?tail=0`, { headers: ORIGIN })).status === 400, "a nonsense tail fails loud");
assert((await fetch(`${base}/api/nope`, { headers: ORIGIN })).status === 404, "an unknown /api/ path 404s rather than falling through to the client shell");

const dmRes = await fetch(`${base}/api/dm`, {
  method: "POST",
  headers: { ...ORIGIN, "content-type": "application/json" },
  body: JSON.stringify({ to: "dev-web", text: "ship it" }),
});
assert(dmRes.status === 200, "POST /api/dm answers 200");
assert(((await dmRes.json()) as { name?: string }).name === "dev-web", "the response carries the RESOLVED agent name, so a folder path shows what it landed on");
assert(sent.length === 1 && sent[0].to === "dev-web" && sent[0].text === "ship it", "the DM reaches the send path verbatim");
assert((await fetch(`${base}/api/dm`, { headers: ORIGIN })).status === 405, "GET /api/dm is refused — a send is not something a link can do");
const hugeDm = await fetch(`${base}/api/dm`, {
  method: "POST",
  headers: { ...ORIGIN, "content-type": "application/json" },
  body: JSON.stringify({ to: "dev-web", text: "x".repeat(2 * 1024 * 1024) }),
});
assert(hugeDm.status === 413 && /too long — the limit is 1024 KB/.test(((await hugeDm.json()) as { error: string }).error), "an over-cap DM answers 413 'too long', not 'body must be JSON'");
assert(sent.length === 1, "the over-cap DM was not sent");
const badDm = await fetch(`${base}/api/dm`, { method: "POST", headers: { ...ORIGIN, "content-type": "application/json" }, body: "{nope" });
assert(badDm.status === 400 && ((await badDm.json()) as { error: string }).error === "paw: body must be JSON {to, text}", "malformed JSON still answers 400 with the body's shape");
for (const body of ["null", "[]", "7", '"x"'])
  for (const path of ["/api/dm", "/api/read"]) {
    const r = await fetch(`${base}${path}`, { method: "POST", headers: { ...ORIGIN, "content-type": "application/json" }, body });
    assert(r.status === 400, `POST ${path} with a JSON ${body} body is a 400, not a 500 (got ${r.status})`);
  }

for (const [label, body] of [
  ["no recipient", { text: "ship it" }],
  ["no text", { to: "dev-web" }],
  ["an empty recipient", { to: "", text: "ship it" }],
  ["whitespace for a recipient", { to: "   ", text: "ship it" }],
  ["whitespace for a message", { to: "dev-web", text: "   " }],
  ["a non-string recipient", { to: 42, text: "ship it" }],
] as const) {
  const r = await fetch(`${base}/api/dm`, { method: "POST", headers: { ...ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) });
  assert(r.status === 400, `POST /api/dm with ${label} fails loud`);
}
assert(
  (await fetch(`${base}/api/dm`, { method: "POST", headers: { ...ORIGIN, "content-type": "application/json" }, body: "not json" })).status === 400,
  "POST /api/dm with a body that isn't JSON fails loud",
);
assert(sent.length === 1, "every rejected DM sent nothing — no fabricated recipient, no empty message");

/* ── marking mail read ────────────────────────────────────────────────────────────────────────────
 * The half that makes `unread` a signal rather than a number that only goes up. The browser DISPLAYS
 * without consuming, so it needs the same explicit verb `paw inbox --mark-read` already has; without it
 * the badge counts up and never down, and you clear it by opening a terminal.
 */
const markRead = (body: string): Promise<Response> =>
  fetch(`${base}/api/read`, { method: "POST", headers: { ...ORIGIN, "content-type": "application/json" }, body });

assert((await fetch(`${base}/api/read`, { headers: ORIGIN })).status === 405, "GET /api/read is refused — marking mail read is not something a link can do");
assert((await markRead("not json")).status === 400, "POST /api/read with a body that isn't JSON fails loud");

// Rejected, never coerced: advanceCursor silently no-ops on a non-number, so a bad `ts` would leave the
// badge stuck with no error anywhere — the exact failure this endpoint exists to fix.
for (const [label, body] of [
  ["no ts at all", "{}"],
  ["a null ts", '{"ts":null}'],
  ["a string ts", '{"ts":"200"}'],
  ["an infinite ts", '{"ts":1e999}'],
  ["a boolean ts", '{"ts":true}'],
] as const) {
  assert((await markRead(body)).status === 400, `POST /api/read with ${label} fails loud rather than coercing`);
}
assert(
  ((await (await fetch(`${base}/api/inbox`, { headers: ORIGIN })).json()) as { cursor?: number }).cursor === 0,
  "every rejected mark left the cursor exactly where it was",
);

// A `ts` ahead of anything paw knows about is the client marking to its WALL CLOCK, which would swallow
// a message that arrived between the render and the request. A legitimate caller cannot trip this: every
// ts it could have displayed came from this server.
const ahead = await markRead(JSON.stringify({ ts: Date.now() }));
assert(ahead.status === 400, "a ts ahead of the newest message paw knows about is refused — mark to what you DISPLAYED, not the clock");
assert(String(((await ahead.json()) as { error?: string }).error ?? "").includes("DISPLAYED"), "the refusal says what to send instead, rather than only that it was wrong");

const marked = await markRead(JSON.stringify({ ts: 200 }));
assert(marked.status === 200, "POST /api/read with the ts of a displayed message answers 200");
assert(((await marked.json()) as { cursor?: number }).cursor === 200, "it returns the RESULTING cursor, so the client re-syncs instead of trusting its own write");
const afterMark = (await (await fetch(`${base}/api/inbox`, { headers: ORIGIN })).json()) as { cursor?: number; unread?: number };
assert(afterMark.cursor === 200 && afterMark.unread === 1, "the badge actually goes DOWN — the whole point of the endpoint");

// FORWARD-ONLY. Two tabs racing must not un-read anything, so a lower ts is a no-op that still reports
// the truth rather than an error: the client asked to mark less than someone already had.
const rewind = await markRead(JSON.stringify({ ts: 100 }));
assert(rewind.status === 200, "marking to an OLDER ts is not an error — another surface simply got there first");
assert(((await rewind.json()) as { cursor?: number }).cursor === 200, "…and the cursor does not rewind, so a racing tab cannot un-read your mail");
assert(
  ((await (await fetch(`${base}/api/inbox`, { headers: ORIGIN })).json()) as { unread?: number }).unread === 1,
  "the count is unchanged after the attempted rewind",
);

assert(((await markRead(JSON.stringify({ ts: 400 }))).status) === 200, "marking to the newest message is allowed");
assert(
  ((await (await fetch(`${base}/api/inbox`, { headers: ORIGIN })).json()) as { unread?: number }).unread === 0,
  "reading everything leaves nothing unread",
);

// State-mutating and unauthenticated, so the Origin check is the only thing standing in front of it.
const evilRead = await fetch(`${base}/api/read`, {
  method: "POST",
  headers: { Origin: "http://evil.example", "content-type": "application/json" },
  body: JSON.stringify({ ts: 100 }),
});
assert(evilRead.status === 403, "POST /api/read from an unknown Origin is refused — a page must not be able to clear your unread mail");

/* ── the client bundle, over the socket ───────────────────────────────────────────────────────── */

const shell = await fetch(`${base}/`, { headers: ORIGIN });
assert(shell.status === 200 && (shell.headers.get("content-type") ?? "").startsWith("text/html"), "/ serves the client shell as html");
const asset = await fetch(`${base}/assets/app.js`, { headers: ORIGIN });
assert(asset.status === 200 && (asset.headers.get("content-type") ?? "").includes("javascript"), "a bundle asset is served with a javascript content-type");
assert((await fetch(`${base}/some/client/route`, { headers: ORIGIN })).status === 200, "an extensionless unknown path falls back to the shell — the client owns its routing");
assert((await fetch(`${base}/assets/missing.js`, { headers: ORIGIN })).status === 404, "a MISSING asset 404s instead of answering html that then fails to parse as JS");

/* ── Origin and Host, on the actual socket ────────────────────────────────────────────────────── */

const evil = { Origin: "http://evil.example" };
for (const [label, res] of [
  ["GET /api/status", await fetch(`${base}/api/status`, { headers: evil })],
  ["GET /api/inbox", await fetch(`${base}/api/inbox`, { headers: evil })],
  ["GET /api/trace", await fetch(`${base}/api/trace/dev-web`, { headers: evil })],
  ["GET /", await fetch(`${base}/`, { headers: evil })],
  [
    "POST /api/dm",
    await fetch(`${base}/api/dm`, {
      method: "POST",
      headers: { ...evil, "content-type": "application/json" },
      body: JSON.stringify({ to: "dev-web", text: "leak" }),
    }),
  ],
] as const) {
  assert(res.status === 403, `${label} from an unknown Origin is refused with 403`);
}
assert(sent.length === 1, "a DM from an unknown Origin never reaches the send path");
// A matching Origin, so ONLY the Host check can catch this one.
assert(
  (await fetch(`${base}/api/inbox`, { headers: { Host: `paw.evil.example:${port}`, Origin: `http://paw.evil.example:${port}` } })).status === 403,
  "a DNS-rebinding Host is refused even when its Origin agrees with itself",
);

/* ── the websocket handshake ──────────────────────────────────────────────────────────────────── */

const upgrade = (headers: Record<string, string>, path = "/ws"): Promise<number> =>
  new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      path,
      headers: { Connection: "Upgrade", Upgrade: "websocket", "Sec-WebSocket-Version": "13", "Sec-WebSocket-Key": "dGhlIHNhbXBsZSBub25jZQ==", ...headers },
    });
    req.on("upgrade", (res, socket) => {
      socket.destroy();
      resolve(res.statusCode ?? 101);
    });
    req.on("response", (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
assert((await upgrade({ Origin: "http://evil.example" })) !== 101, "a WS upgrade from an unknown Origin is refused — CORS does not cover this");
assert((await upgrade({ Origin: base, Host: `paw.evil.example:${port}` })) !== 101, "a WS upgrade on a rebinding Host is refused");
assert((await upgrade({ Origin: base }, "/socket")) !== 101, "a WS upgrade on any path but /ws is refused");
assert((await upgrade({ Origin: base })) === 101, "a WS upgrade from the daemon's own origin succeeds");

/* ── the framing, which is hand-rolled ────────────────────────────────────────────────────────────
 * The failure that matters is not a REJECTED frame, it is a MISPARSED one: read a length at the wrong
 * width and the parser consumes the wrong number of bytes, after which every later frame is garbage and
 * the feed dies without ever erroring. So each case below sends something awkward and then sends a PING
 * — a pong coming back is the proof the stream is still aligned. That is the assertion; the awkward
 * frame is only the setup.
 */

/** A masked client frame, as a browser always sends (RFC 6455 §5.3). */
const clientFrame = (opcode: number, payload: Buffer, fin = true): Buffer => {
  const mask = Buffer.from([0x37, 0xfa, 0x21, 0x3d]);
  const masked = Buffer.from(payload);
  for (let i = 0; i < masked.length; i++) masked[i] ^= mask[i % 4];
  let header: Buffer;
  if (payload.length < 126) header = Buffer.from([(fin ? 0x80 : 0) | opcode, 0x80 | payload.length]);
  else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 0x80 | 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = (fin ? 0x80 : 0) | opcode;
    header[1] = 0x80 | 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  return Buffer.concat([header, mask, masked]);
};

/** Parse whole UNMASKED server frames (§5.1 — a server must never mask). Deliberately a second, separate
 *  implementation: checking the server's encoder with the server's own decoder would agree with itself. */
const parseServerFrames = (buf: Buffer): { frames: Array<{ opcode: number; payload: Buffer }>; rest: Buffer } => {
  const frames: Array<{ opcode: number; payload: Buffer }> = [];
  let b = buf;
  for (;;) {
    if (b.length < 2) break;
    const opcode = b[0] & 0x0f;
    let len = b[1] & 0x7f;
    let offset = 2;
    if (len === 126) {
      if (b.length < 4) break;
      len = b.readUInt16BE(2);
      offset = 4;
    } else if (len === 127) {
      if (b.length < 10) break;
      len = Number(b.readBigUInt64BE(2));
      offset = 10;
    }
    if (b.length < offset + len) break;
    frames.push({ opcode, payload: Buffer.from(b.subarray(offset, offset + len)) });
    b = b.subarray(offset + len);
  }
  return { frames, rest: b };
};

interface RawWs {
  socket: Socket;
  frames: Array<{ opcode: number; payload: Buffer }>;
  closed: boolean;
}
const rawWs = async (): Promise<RawWs> => {
  const socket = connect(port, "127.0.0.1");
  await new Promise<void>((r, j) => {
    socket.once("connect", () => r());
    socket.once("error", j);
  });
  socket.write(
    `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nOrigin: ${base}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
      `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
  );
  const ws: RawWs = { socket, frames: [], closed: false };
  let buf: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  let handshaken = false;
  socket.on("data", (chunk: Buffer) => {
    buf = Buffer.concat([buf, chunk]);
    if (!handshaken) {
      const end = buf.indexOf("\r\n\r\n");
      if (end === -1) return;
      handshaken = true;
      buf = buf.subarray(end + 4);
    }
    const { frames, rest } = parseServerFrames(buf);
    ws.frames.push(...frames);
    buf = rest;
  });
  socket.on("error", () => void (ws.closed = true));
  socket.on("close", () => void (ws.closed = true));
  await new Promise((r) => setTimeout(r, 80)); // let the 101 land
  return ws;
};
const settle = (ms = 140): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Send the awkward thing, then a ping. A pong proves the parser is still aligned. */
const stillAligned = async (ws: RawWs, label: string, ...setup: Buffer[]): Promise<void> => {
  ws.frames.length = 0;
  for (const b of setup) ws.socket.write(b);
  ws.socket.write(clientFrame(0x9, Buffer.from(label)));
  await settle();
  const pong = ws.frames.find((f) => f.opcode === 0xa);
  assert(pong !== undefined && pong.payload.toString() === label, `the parser stays aligned after ${label}`);
};

{
  const ws = await rawWs();
  await stillAligned(ws, "a ping"); // the baseline: does ping/pong work at all
  await stillAligned(ws, "a small masked text frame", clientFrame(0x1, Buffer.from("hello")));
  // 126 is the length-encoding boundary: <126 is inline, 126 means "read 16 more bits". Off by one and
  // the parser eats two payload bytes as a length.
  await stillAligned(ws, "a 125-byte frame", clientFrame(0x1, Buffer.alloc(125, 0x61)));
  await stillAligned(ws, "a 126-byte frame", clientFrame(0x1, Buffer.alloc(126, 0x61)));
  await stillAligned(ws, "a 127-byte frame", clientFrame(0x1, Buffer.alloc(127, 0x61)));
  await stillAligned(ws, "a 65535-byte frame", clientFrame(0x1, Buffer.alloc(65535, 0x61)));
  await stillAligned(ws, "a 65536-byte frame (the 64-bit path)", clientFrame(0x1, Buffer.alloc(65536, 0x61)));
  // A fragmented message: FIN=0 opcode=text, then FIN=1 opcode=continuation. Neither carries anything
  // this API consumes, but both must still be CONSUMED or the remainder is read as a frame header.
  await stillAligned(ws, "a fragmented message", clientFrame(0x1, Buffer.from("he"), false), clientFrame(0x0, Buffer.from("llo"), true));
  await stillAligned(ws, "an unmasked client frame", Buffer.concat([Buffer.from([0x81, 0x05]), Buffer.from("plain")]));
  await stillAligned(ws, "two frames in one write", Buffer.concat([clientFrame(0x1, Buffer.from("a")), clientFrame(0x1, Buffer.from("b"))]));
  await stillAligned(ws, "a ping carrying a body", clientFrame(0x9, Buffer.from("keepalive")).subarray(0, 0), clientFrame(0x1, Buffer.from("x")));

  // TCP is a byte stream: a frame arrives in as many pieces as the network feels like, including splits
  // inside the 2-byte header and inside the 4-byte mask. Anything assuming one read is one frame breaks
  // here and nowhere else.
  const whole = clientFrame(0x1, Buffer.alloc(300, 0x62));
  ws.frames.length = 0;
  for (const cut of [1, 3, 8]) {
    ws.socket.write(whole.subarray(0, cut));
    await settle(20);
    ws.socket.write(whole.subarray(cut));
    await settle(20);
  }
  ws.socket.write(clientFrame(0x9, Buffer.from("split reads")));
  await settle();
  assert(ws.frames.find((f) => f.opcode === 0xa)?.payload.toString() === "split reads", "a frame split mid-header, mid-mask and mid-payload is reassembled");

  // Server→client encoding, across all three length paths.
  for (const size of [10, 200, 70_000]) {
    ws.frames.length = 0;
    server.broadcast({ type: "message", entry: { from: "dev-web", text: "x".repeat(size), ts: 600 } });
    await settle(size > 1000 ? 300 : 140);
    const got = ws.frames.filter((f) => f.opcode === 0x1).map((f) => JSON.parse(f.payload.toString()) as { type: string; entry?: { text?: string } });
    assert(got.length === 1 && got[0].entry?.text?.length === size, `a ${size}-byte payload is framed and arrives whole`);
    assert(got[0]?.type === "message", `a ${size}-byte payload keeps its type tag`);
  }

  // A client announcing more than the server would ever buffer is not a client it serves.
  const huge = Buffer.alloc(10);
  huge[0] = 0x81;
  huge[1] = 0x80 | 127;
  huge.writeBigUInt64BE(BigInt(2) ** BigInt(40), 2);
  ws.socket.write(huge);
  await settle();
  assert(ws.closed || ws.socket.destroyed, "a client announcing an absurd frame length is dropped rather than buffered");
}

// The close handshake: a close from the client is answered with a close, and the socket ends.
{
  const ws = await rawWs();
  ws.frames.length = 0;
  ws.socket.write(clientFrame(0x8, Buffer.alloc(0)));
  await settle();
  assert(ws.frames.some((f) => f.opcode === 0x8), "a client close is answered with a close frame");
  assert(ws.closed, "the socket is ended after the close handshake, not left half-open");
}

// A socket that has gone away must not take the broadcast down with it. This is the one that turns a
// closed laptop lid into a dead feed for every other tab.
{
  const dead = await rawWs();
  const alive = await rawWs();
  dead.socket.destroy();
  await settle();
  alive.frames.length = 0;
  server.broadcast({ type: "status", rows: [], errors: [] });
  await settle();
  assert(alive.frames.some((f) => f.opcode === 0x1), "a broadcast still reaches a live socket after another has died");

  // The last status is replayed to a socket the moment it connects, so a freshly-opened tab renders
  // populated rather than blank until the next tick.
  const fresh = await rawWs();
  await settle();
  const seeded = fresh.frames.filter((f) => f.opcode === 0x1).map((f) => JSON.parse(f.payload.toString()) as { type?: string });
  assert(seeded.some((f) => f.type === "status"), "a newly-connected socket is seeded with the last status");
  // A MESSAGE is not replayed: the authoritative history is /api/inbox, and a replayed message would
  // arrive a second time in a transcript the client already fetched.
  assert(!seeded.some((f) => f.type === "message"), "an old message is NOT replayed on connect — /api/inbox is the history");
  fresh.socket.destroy();
  alive.socket.destroy();
}

// ── optimistic-send reconciliation (web/app/pending.js) ──────────────────────────────────────────
// A pending row that is never retired sits under the real message forever — a duplicate no reload
// clears. The two destinations echo in different shapes, and the channel one was never matched
// (reported live 2026-08-06: every channel post rendered twice, plus a stuck "sending…").
{
  // The client is build-free vanilla JS; `pending.d.ts` states its shape so this suite can import it
  // without loosening the compiler for the project.
  const { isEchoed, survivingPending } = await import("../web/app/pending.js");

  // Exactly the shapes the handlers above return — a DM entry is directed, a channel entry is not.
  const dmEcho = { from: "agent", to: "agent", text: "hi", ts: 1, dir: "out" };
  const chEcho = { from: "you", channel: "team2027", text: "/invite @queue", ts: 2 };

  const dmPending = { to: "agent", text: "hi", state: "sending" };
  const chPending = { to: "#team2027", text: "/invite @queue", state: "sending" };

  assert(isEchoed(dmPending, [dmEcho], []), "pending: a DM is retired once the server echoes it");
  assert(isEchoed(chPending, [], [chEcho]), "pending: a CHANNEL post is retired once the server echoes it (the duplicate bug)");
  // The old predicate's exact failure, asserted so it cannot silently return.
  assert(!isEchoed(chPending, [chEcho], []), "pending: a channel echo in the DM array does NOT count (wrong array)");
  assert(!isEchoed({ to: "#team2027", text: "different", state: "sending" }, [], [chEcho]), "pending: a DIFFERENT text in the same channel is not an echo");
  assert(!isEchoed({ to: "#other", text: "/invite @queue", state: "sending" }, [], [chEcho]), "pending: the same text in ANOTHER channel is not an echo");
  // An agent's own post must never retire the operator's pending row — only `from: "you"` counts.
  assert(!isEchoed(chPending, [], [{ from: "evals", channel: "team2027", text: "/invite @queue", ts: 3 }]), "pending: an AGENT's identical post is not our echo");
  assert(!isEchoed(dmPending, [{ ...dmEcho, dir: undefined }], []), "pending: an inbound DM with the same text is not our echo");

  assert(survivingPending([chPending], [], [chEcho]).length === 0, "pending: an echoed channel row is dropped");
  assert(survivingPending([chPending], [], []).length === 1, "pending: an un-echoed row stays (still in flight)");
  assert(
    survivingPending([{ ...chPending, state: "failed" }], [], [chEcho]).length === 1,
    "pending: a FAILED row survives its own echo — it is the only handle to retry",
  );
}

// ── one read for every channel's members; one DM per send id ─────────────────────────────────────
{
  const { scanBacklogs, BacklogScan, SCAN_RETRY_MS, SendOnce, Channels } = await import("../src/web.ts");
  const calls: Array<{ names: string[]; limit?: number }> = [];
  const msg = (name: string, ts: number) => ({ from: { name }, ts, parts: [] }) as never;
  const ep = {
    multiChannelHistory: async (names: string[], o?: { limit?: number }) => {
      calls.push({ names, limit: o?.limit });
      return [{ channel: "a", seq: 1, msg: msg("x", 5) }, { channel: "b", seq: 2, msg: msg("y", 6) }, { channel: "a", seq: 3, msg: msg("z", 7) }];
    },
  };
  const ch = new Channels();
  await scanBacklogs(ep, ch, ["a", "b", "quiet"]);
  assert(calls.length === 1 && calls[0].names.length === 3 && calls[0].limit === 10_000, "scanBacklogs: ONE bounded read for all channels, never the whole stream");
  assert(JSON.stringify(ch.members()) === JSON.stringify({ a: ["x", "z"], b: ["y"] }) && ch.activity({}).a.unread === 2, "scanBacklogs: authors and stamps land on their own channel");
  await scanBacklogs(ep, ch, []);
  assert(calls.length === 1, "scanBacklogs: nothing new to scan reads nothing");

  let now = 1_000;
  let reads = 0;
  let fail = true;
  const scan = new BacklogScan(async () => {
    reads++;
    if (fail) throw new Error("timeout");
  }, () => now);
  const running = scan.tick(["a"]);
  assert(reads === 1 && scan.tick(["a"]) === running, "BacklogScan: a tick while one runs starts no second read");
  await running;
  void scan.tick(["a"]);
  assert(reads === 1 && /timeout/.test(scan.error ?? ""), "BacklogScan: a failed scan is reported and NOT retried on the next roster tick (the flood)");
  now += SCAN_RETRY_MS;
  fail = false;
  await scan.tick(["a"]);
  await scan.tick(["a"]);
  assert(reads === 2 && scan.error === undefined, "BacklogScan: retried after the wait, then each channel is read once");

  const once = new SendOnce<number>();
  let n = 0;
  const refuse = () => Promise.reject(new Error("down"));
  const err = await once.run("k", refuse).catch((e: Error) => e.message);
  await new Promise((r) => setImmediate(r));
  assert(err === "down" && (await once.run("k", async () => ++n)) === 1, "SendOnce: a refused send is forgotten — its retry really sends");
  assert((await once.run("k", async () => ++n)) === 1, "SendOnce: a landed send is not repeated");
}

// ── /invite ──────────────────────────────────────────────────────────────────────────────────────
// An invite is a REQUEST (cotal has no "add someone else to a channel" — an agent joins itself), so
// what these assert is that paw asks each agent, records only what it actually managed to ask, and
// never swallows a line that merely looks like a command.
{
  const { parseInvite } = await import("../web/app/commands.js");

  assert(parseInvite("/invite @queue")?.names.join() === "queue", "invite: parses a single @name");
  assert(parseInvite("/invite @a @b, c")?.names.join() === "a,b,c", "invite: parses several names, @ and commas optional");
  assert(parseInvite("  /INVITE @Queue  ")?.names.join() === "Queue", "invite: case-insensitive and space-tolerant");
  assert(parseInvite("/invite")?.names.length === 0, "invite: a bare /invite is RECOGNISED with no names (reported as usage, not posted)");
  assert(parseInvite("use /invite to add someone") === undefined, "invite: a mention mid-sentence is an ordinary message");
  assert(parseInvite("/invitation open") === undefined, "invite: a word merely STARTING with /invite is not the command");
  assert(parseInvite("hello") === undefined, "invite: ordinary text is not a command");
  const messy = parseInvite("/invite @bad name!");
  assert(messy?.names.join() === "bad", "invite: keeps only tokens that can actually name an agent");
  assert(messy?.invalid.join() === "name!", "invite: an unusable token is REPORTED, not silently dropped");

  assert(
    inviteText("team2027").includes('cotal_join("team2027")'),
    "invite: the DM names the exact call the agent must make",
  );

  // The endpoint. `dm` is stubbed by the harness, so this asserts paw's OWN behaviour: who gets asked,
  // what the channel is told, and what happens when one agent can't be reached.
  const inv = await fetch(`${base}/api/invite`, {
    method: "POST",
    headers: { ...ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ channel: "team2027", names: ["alpha", "boom", "beta"] }),
  });
  const invBody = (await inv.json()) as { invited?: string[]; failed?: { name: string; error: string }[] };
  assert(inv.status === 200, "invite: a partly-failing invite is still a 200 with a per-name result");
  assert(invBody.invited?.join() === "alpha,beta", "invite: the reachable agents are reported as invited");
  assert(invBody.failed?.length === 1 && invBody.failed[0].name === "boom", "invite: an unreachable agent is reported, and does NOT abort the rest");
  assert(
    posted.some((p) => p.channel === "team2027" && p.text === "invited @alpha, @beta to this channel"),
    "invite: the channel records only the agents actually reached",
  );
  assert(
    !posted.some((p) => p.text.includes("@boom")),
    "invite: an agent we could not DM is never announced as invited",
  );
  assert(sent.filter((d) => d.text.includes("cotal_join")).length === 3, "invite: every named agent is asked (including the one that failed)");

  const bad = await fetch(`${base}/api/invite`, {
    method: "POST",
    headers: { ...ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ channel: "team2027", names: [] }),
  });
  assert(bad.status === 400, "invite: an empty name list is a 400, not a silent no-op");
  const badCh = await fetch(`${base}/api/invite`, {
    method: "POST",
    headers: { ...ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ channel: "../etc", names: ["a"] }),
  });
  assert(badCh.status === 400, "invite: a malformed channel name is rejected");
  assert((await fetch(`${base}/api/invite`, { headers: ORIGIN })).status === 405, "invite: GET is 405 — an invite is not something a link can do");
}

// ── conversation order, stepping, and draft scoping (web/app/conversation.js) ────────────────────
{
  const { orderTargets, stepTarget, draftKey } = await import("../web/app/conversation.js");

  const rows = [{ name: "queue", folder: "/Users/x/queue" }, { name: "evals", folder: "/Users/x/evals" }];
  const channels = ["general", "team2027"];
  const all = orderTargets({ channels, rows });
  assert(all[0] === null, "nav: Activity leads, because it is the row that leads");
  assert(all.join("|") === "|#general|#team2027|queue|evals", "nav: channels then agents, in the order the sidebar renders them");
  // The keyboard order MUST honour the filter, or the selection appears to jump to invisible rows.
  assert(orderTargets({ channels, rows, filter: "team" }).join("|") === "|#team2027", "nav: the sidebar filter applies to the keyboard order too");
  assert(orderTargets({ channels, rows, filter: "/Users/x/queue" }).join("|") === "|queue", "nav: an agent matches on FOLDER as well as name, as the sidebar does");
  assert(orderTargets().length === 1, "nav: with nothing loaded there is still Activity to sit on");

  assert(stepTarget(all, null, 1) === "#general", "step: down from Activity reaches the first channel");
  assert(stepTarget(all, "#general", -1) === null, "step: up returns to Activity");
  assert(stepTarget(all, "#team2027", 1) === "queue", "step: down crosses from channels into agents");
  // Clamped, not wrapped — in a 40-agent list a wrap is indistinguishable from a random jump.
  assert(stepTarget(all, null, -1) === null, "step: up from the top STAYS (clamped, never wraps)");
  assert(stepTarget(all, "evals", 1) === "evals", "step: down from the last row STAYS (clamped, never wraps)");
  // A focus filtered out from under you must not make the keypress a silent no-op.
  assert(stepTarget(orderTargets({ channels, rows, filter: "team" }), "queue", 1) === null, "step: a focus no longer in the list starts from the top");
  assert(stepTarget([], "queue", 1) === "queue", "step: an empty list leaves the focus alone");

  // The "new messages" divider: where the reader left off, frozen when the conversation is opened.
  const { firstUnreadTs } = await import("../web/app/conversation.js");
  const convo2 = [
    { ts: 100, dir: "in" },
    { ts: 200, dir: "out" },
    { ts: 300, dir: "in" },
    { ts: 400, dir: "in" },
  ];
  assert(firstUnreadTs(convo2, 250) === 300, "divider: sits at the first message newer than the cursor");
  assert(firstUnreadTs(convo2, 50) === 100, "divider: with everything unread it sits at the very first message");
  assert(firstUnreadTs(convo2, 400) === undefined, "divider: nothing newer than the cursor means NO divider");
  assert(firstUnreadTs(convo2, 300) === 400, "divider: the boundary is strictly newer — a message AT the cursor is read");
  // Your own sends are not something you need telling to read, and would put the line above your words.
  assert(firstUnreadTs([{ ts: 500, dir: "out" }], 100) === undefined, "divider: an outgoing message never opens the unread run");
  assert(firstUnreadTs([{ ts: 500, dir: "out" }, { ts: 600, dir: "in" }], 100) === 600, "divider: skips your send and marks the reply");
  // Out-of-order input must still yield the EARLIEST unread, or the line lands mid-run.
  assert(firstUnreadTs([{ ts: 900, dir: "in" }, { ts: 700, dir: "in" }], 500) === 700, "divider: takes the earliest unread, not the first seen");
  assert(firstUnreadTs(convo2, undefined) === undefined, "divider: no cursor yet ⇒ no divider (never guessed)");
  assert(firstUnreadTs([], 100) === undefined, "divider: an empty conversation has no divider");

  // ── the per-message read overlay ───────────────────────────────────────────────────────────────
  // The bug this fixes: reading a focused chat cleared nothing, because the shared cursor is ONE
  // timestamp for the whole inbox and advancing it from inside one conversation buries every other
  // agent's older mail. So the badge and the divider stayed on forever (reported 2026-08-07).
  {
    const { messageKey, isUnread, safeCursor } = await import("../web/app/read-state.js");
    const A = { ts: 300, from: "evals", text: "hi", dir: "in" };
    const B = { ts: 200, from: "queue", text: "older", dir: "in" };
    const mine = { ts: 400, from: "you", text: "mine", dir: "out" };

    assert(isUnread(A, 100, new Set()), "read: newer than the cursor and unmarked ⇒ unread");
    assert(!isUnread(A, 100, new Set([messageKey(A)])), "read: marking THIS message clears it, without touching the cursor");
    assert(!isUnread(A, 300, new Set()), "read: at or before the cursor is read");
    assert(!isUnread(mine, 100, new Set()), "read: your own send is never unread");
    // The whole point: clearing one conversation must not clear another's older mail.
    assert(isUnread(B, 100, new Set([messageKey(A)])), "read: reading evals leaves queue's OLDER message unread — the bug in one line");
    assert(messageKey(A) !== messageKey({ ...A, from: "queue" }), "read: identity includes the sender");
    assert(messageKey(A) !== messageKey({ ...A, ts: 301 }), "read: identity includes the timestamp");

    // The shared cursor still moves, but only as far as is provably safe.
    assert(safeCursor([A, B], 100, new Set([messageKey(A)])) === 199, "cursor: advances only to just before the OLDEST still-unread message");
    assert(safeCursor([A, B], 100, new Set([messageKey(A), messageKey(B)])) === 300, "cursor: everything read ⇒ advances to the newest");
    // Even with nothing read here, moving up to just before the oldest unread buries nothing — the
    // cursor is allowed to close a gap, it is only forbidden to pass something unread.
    assert(safeCursor([A, B], 100, new Set()) === 199, "cursor: closes the gap up to the oldest unread, burying nothing");
    assert(safeCursor([A, B], 199, new Set()) === undefined, "cursor: already just before the oldest unread ⇒ no move");
    assert(safeCursor([], 100, new Set()) === undefined, "cursor: nothing past the cursor ⇒ no advance");
    assert(safeCursor([mine], 100, new Set()) === undefined, "cursor: your own sends never move the cursor");

    // The divider obeys the same rule, or it re-opens over mail already read here.
    const conv = [B, A];
    assert(firstUnreadTs(conv, 100) === 200, "divider: without the overlay it marks the oldest unread");
    assert(firstUnreadTs(conv, 100, new Set([messageKey(B)])) === 300, "divider: a locally-read message no longer opens the line");
    assert(firstUnreadTs(conv, 100, new Set([messageKey(A), messageKey(B)])) === undefined, "divider: all read here ⇒ NO divider, even with the cursor held back");
  }

  // Where the divider lands: the line should divide two things you can SEE.
  const { markScrollTop } = await import("../web/app/conversation.js");
  assert(markScrollTop({ markTop: 1000, prevTop: 940 }) === 940, "scroll: a short previous message is shown in FULL above the line");
  // A 40-line reply is normal here; without the clamp the divider is pushed off the bottom, so you
  // scroll to a marker you then cannot see.
  assert(markScrollTop({ markTop: 1000, prevTop: 200 }) === 904, "scroll: a LONG previous message is clamped to the headroom");
  assert(markScrollTop({ markTop: 1000, prevTop: 200, maxHeadroom: 300 }) === 700, "scroll: the headroom is configurable");
  assert(markScrollTop({ markTop: 40 }) === 40, "scroll: no previous message ⇒ no headroom to leave");
  assert(markScrollTop({ markTop: 30, prevTop: 0 }) === 0, "scroll: near the top it lands at the top, never past it");
  assert(markScrollTop({ markTop: 10, prevTop: 500 }) === 10, "scroll: an out-of-order prev never yields a NEGATIVE headroom");
  assert(markScrollTop({ markTop: 0, prevTop: null }) === 0, "scroll: never negative");

  // ── where a jumped-to message lands (jumpScrollTop) ────────────────────────────────────────────
  {
    const { jumpScrollTop } = await import("../web/app/conversation.js");
    // The reported bug: an agent message TALLER than the viewport. Centring starts it off-screen, which
    // reads as the header cutting the text off.
    const tall = jumpScrollTop({ rowTop: 5000, rowHeight: 1200, viewport: 680 });
    assert(tall === 5000 - 12, "jump: a message taller than the viewport starts at its FIRST line, not centred off-screen");
    assert(tall < 5000, "jump: …with a small margin, never flush against the edge");
    // A short message can afford to show what came before it.
    const short = jumpScrollTop({ rowTop: 5000, rowHeight: 60, viewport: 680 });
    assert(short === 5000 - 96, "jump: a SHORT message gets headroom, so you see the message before it");
    // Between the two clamps the headroom tracks the space actually spare: viewport 680 − row 500 = 180,
    // a third of which is 60 — less than the 96 cap, so this is the region where it scales.
    assert(jumpScrollTop({ rowTop: 5000, rowHeight: 500, viewport: 680 }) === 4940, "jump: headroom scales with the space actually spare");
    assert(jumpScrollTop({ rowTop: 5000, rowHeight: 300, viewport: 680 }) === 4904, "jump: …but is CAPPED, so a short message never lands halfway down the screen");
    assert(jumpScrollTop({ rowTop: 10, rowHeight: 60, viewport: 680 }) === 0, "jump: near the top it lands at the top, never negative");
    assert(jumpScrollTop({ rowTop: 500 }) === 488, "jump: with no measurements it still falls back to a margin, not a crash");
  }

  // ── bare urls become links (operator ask, 2026-09-17) ──────────────────────────────────────────
  {
    const { md } = await import("../web/app/md.js");
    const link = md("run: https://2027.dev/r/1 ok");
    assert(link.includes('<a href="https://2027.dev/r/1"') && link.includes(">https://2027.dev/r/1</a>"), "url: a bare url becomes a link labelled with itself");
    const both = md("see [the run](https://2027.dev/r/1) and https://2027.dev/r/2.");
    assert((both.match(/<a /g) ?? []).length === 2 && both.includes(">the run</a>") && both.endsWith(".</p>"), "url: a markdown link keeps its label, the bare one links too, the full stop stays outside");
    assert(!md("`https://in-code.example`").includes("<a "), "url: inside a code span is not linked");
    assert(md("(https://en.wikipedia.org/wiki/Foo_(bar)) x").includes('href="https://en.wikipedia.org/wiki/Foo_(bar)"'), "url: a paren the url opened is kept, the wrapping one is not");
    assert(!md("plain prose, no links").includes("<a "), "url: prose is untouched");
    assert(!md("ftp://x.example file:///etc/passwd javascript:alert(1)").includes("<a "), "url: only http(s) is linked");
  }

  // ── context-window chip (operator ask, 2026-09-17) ─────────────────────────────────────────────
  {
    const { contextChip, fmtTokens } = await import("../web/app/context.js");
    assert(fmtTokens(152_009) === "152k" && fmtTokens(1_000_000) === "1M" && fmtTokens(1_250_000) === "1.3M", "ctx: token counts render at a glance-readable precision");
    assert(contextChip(undefined) === null && contextChip({ tokens: 0 }) === null, "ctx: nothing measured → no chip (never a 0% bar on an agent whose context may be full)");
    const unknown = contextChip({ tokens: 152_009 });
    assert(unknown?.label === "152k ctx" && unknown.level === "unknown", "ctx: an unknown window shows the COUNT and claims no share");
    assert(unknown!.title.includes("no percentage is claimed"), "ctx: …and says why, rather than leaving a bare number");
    const ok = contextChip({ tokens: 200_000, limit: 1_000_000, limitFrom: "observed" });
    assert(ok?.label === "20% ctx" && ok.level === "ok", "ctx: a known window shows the share, uncoloured while there's room");
    assert(contextChip({ tokens: 800_000, limit: 1_000_000 })?.level === "warn", "ctx: 80% warns — before the compaction, not after");
    const high = contextChip({ tokens: 928_258, limit: 1_000_000, limitFrom: "observed" });
    assert(high?.label === "93% ctx" && high.level === "high", "ctx: 93% (the live `evals` row) reads as high");
    assert(high!.title.startsWith("928,258 / 1,000,000 tokens"), "ctx: the absolute count stays available in the tooltip");
    assert(contextChip({ tokens: 150_000, limit: 200_000, limitFrom: "autocompact" })!.title.includes("autocompact"), "ctx: the tooltip names which evidence fixed the window");
  }

  // ── source-faithful newlines in the trace (md({gaps:true})) ────────────────────────────────────
  {
    const { md } = await import("../web/app/md.js");
    // The operator's actual message: paragraphs separated by a blank line, and a fenced block written
    // FLUSH against the line above it. Claude Code reproduces both; paw applied uniform margins.
    const src = ["one.", "", "**two:**", "", "three:", "```", "code", "```", "four.", "", "five."].join("\n");
    const withGaps = md(src, { gaps: true });
    const plain = md(src);

    assert(!plain.includes("mdgap"), "newlines: the CHAT keeps its uniform margins — gaps are opt-in");
    assert((withGaps.match(/mdgap/g) || []).length === 3, "newlines: one gap per BLANK line in the source, no more");
    // The load-bearing half: no blank line in the source ⇒ no gap on screen.
    const flush = withGaps.slice(withGaps.indexOf("three:"));
    assert(!flush.slice(0, flush.indexOf("<pre>")).includes("mdgap"), "newlines: a fence written FLUSH against the paragraph stays flush");
    assert(!withGaps.slice(withGaps.indexOf("</pre>"), withGaps.indexOf("four.")).includes("mdgap"), "newlines: …and the line after it stays flush too");
    assert(withGaps.includes("<p>four.</p>"), "newlines: content is unchanged — this is spacing, not a re-parse");
    assert(md("", { gaps: true }) === "", "newlines: empty in, empty out");
    assert(!md("only one line", { gaps: true }).includes("mdgap"), "newlines: no leading gap before the first block");
  }

  // ── quote reply (web/app/quote.js) ─────────────────────────────────────────────────────────────
  {
    const { quoteText, composeQuote, quotable } = await import("../web/app/quote.js");

    assert(quoteText("one line") === "> one line", "quote: a line is prefixed");
    assert(quoteText("a\nb") === "> a\n> b", "quote: every line is prefixed");
    // The one way this can misrepresent who said what: a bare blank line ENDS a markdown quote, so the
    // rest of the paragraph would render as though YOU wrote it.
    assert(quoteText("a\n\nb") === "> a\n>\n> b", "quote: a BLANK line is quoted too, or the block ends and the rest reads as yours");
    assert(quoteText("   indented") === ">    indented", "quote: leading indentation survives — in a code block it IS the meaning");
    assert(quoteText("trailing   \n\n") === "> trailing", "quote: trailing whitespace goes");
    assert(quoteText("   ") === "" && quoteText(undefined) === "", "quote: nothing to quote ⇒ nothing");
    assert(quoteText("a\r\nb") === "> a\n> b", "quote: CRLF normalises");

    assert(composeQuote("", "hi") === "> hi\n\n", "quote: lands with a blank line under it, so you write below");
    assert(composeQuote("my reply", "hi") === "> hi\n\nmy reply", "quote: an EXISTING draft is kept, below the quote — never destroyed");
    assert(composeQuote("keep me", "  ") === "keep me", "quote: an empty selection leaves the draft exactly as it was");

    assert(quotable({ text: "hello", insideMessage: true }), "quote: a real selection in a message is quotable");
    assert(!quotable({ text: "hello", insideMessage: false }), "quote: a selection OUTSIDE a message is not a quote");
    assert(!quotable({ text: "x", insideMessage: true }), "quote: a stray one-character selection doesn't pop a button at you");
    assert(!quotable({ text: "   ", insideMessage: true }), "quote: whitespace is not a selection");
  }

  // ── the PRs section (web/app/prs.js + git.ts rollup/parse) ─────────────────────────────────────
  {
    const { prGlyph, checkGlyph, diffLabel, shouldRefetch } = await import("../web/app/prs.js");
    const { rollupChecks, parsePr } = await import("../src/git.ts");

    assert(prGlyph({ number: 1, url: "u" }).cls === "open", "pr: a plain PR is open");
    assert(prGlyph({ number: 1, url: "u", isDraft: true }).cls === "draft", "pr: a DRAFT is not 'open' — the point of draft is that it isn't ready");
    assert(prGlyph({ number: 1, url: "u", state: "MERGED", isDraft: true }).cls === "merged", "pr: merged wins over a stale draft flag");
    assert(prGlyph({ number: 1, url: "u", state: "CLOSED" }).cls === "closed", "pr: closed renders closed");

    assert(checkGlyph(undefined) === undefined, "pr: NO checks configured renders nothing — not a spinner that never resolves");
    assert(checkGlyph("fail")?.cls === "fail" && checkGlyph("pass")?.cls === "pass", "pr: check verdicts map to their own glyphs");

    assert(diffLabel({ number: 1, url: "u", additions: 12, deletions: 3 }) === "+12 −3", "pr: +/- renders");
    assert(diffLabel({ number: 1, url: "u", additions: 0, deletions: 0 }) === "+0 −0", "pr: ZERO is a real answer and shows");
    assert(diffLabel({ number: 1, url: "u" }) === "", "pr: UNKNOWN size shows nothing — '+0 −0' would state something false");

    // Rollup: any failure dominates, then pending; an unrecognised state is never called green.
    assert(rollupChecks([{ conclusion: "SUCCESS" }, { conclusion: "SUCCESS" }]) === "pass", "pr: all green ⇒ pass");
    assert(rollupChecks([{ conclusion: "SUCCESS" }, { conclusion: "FAILURE" }]) === "fail", "pr: one FAILURE dominates a wall of green");
    assert(rollupChecks([{ conclusion: "SUCCESS" }, { status: "IN_PROGRESS" }]) === "pending", "pr: something still running ⇒ pending");
    assert(rollupChecks([{ conclusion: "SUCCESS" }, { conclusion: "WHAT_IS_THIS" }]) === "pending", "pr: an UNKNOWN conclusion is pending, never claimed as pass");
    assert(rollupChecks([{ conclusion: "SKIPPED" }]) === "pass", "pr: skipped isn't a failure");
    assert(rollupChecks([]) === undefined && rollupChecks(undefined) === undefined, "pr: no checks at all ⇒ undefined, distinct from pending");

    // The parse is where GitHub's field names meet paw's.
    const parsed = parsePr(JSON.stringify({ number: 7, url: "https://x/7", title: "t", headRefName: "feat/x", additions: 5, deletions: 2, statusCheckRollup: [{ conclusion: "SUCCESS" }] }));
    assert(parsed?.branch === "feat/x" && parsed?.additions === 5 && parsed?.checks === "pass", "pr: parse maps headRefName→branch and rolls the checks up");
    assert(parsePr(JSON.stringify({ title: "no number" })) === undefined, "pr: a payload without number+url is NOT a PR");

    // Fetch pacing: never on the 2s poll, never while folded shut.
    assert(shouldRefetch({ now: 1000 }) === true, "pr: first ask always fetches");
    assert(shouldRefetch({ lastAt: 1000, now: 1000 + 2000 }) === false, "pr: the 2s message poll does NOT drag GitHub with it");
    assert(shouldRefetch({ lastAt: 1000, now: 1000 + 60_000 }) === true, "pr: refetches once the cache could have changed");
    assert(shouldRefetch({ folded: true, lastAt: undefined, now: 9e9 }) === false, "pr: folded shut ⇒ no network for a list nobody can see");
  }

  // ── archiving agents out of the sidebar (web/app/archive.js) ───────────────────────────────────
  {
    const { loadArchive, wokenSince, pruneArchive, partitionRoster } = await import("../web/app/archive.js");
    const rows = [{ name: "research" }, { name: "queue" }, { name: "canary" }];
    const archive = { queue: 1000, canary: 1000 };

    // The rule: archived STAYS archived until that agent says something.
    assert(wokenSince(archive, [{ from: "queue", ts: 900, dir: "in" }]).length === 0, "archive: an OLDER message doesn't wake an archived agent");
    assert(wokenSince(archive, [{ from: "queue", ts: 1500, dir: "in" }])[0] === "queue", "archive: a NEWER message brings it back");
    assert(wokenSince(archive, [{ from: "queue", ts: 1500, dir: "out" }]).length === 0, "archive: YOUR OWN send to an archived agent does NOT un-archive it");
    assert(wokenSince(archive, [{ from: "research", ts: 9999, dir: "in" }]).length === 0, "archive: a message from an UNARCHIVED agent changes nothing");

    const p1 = pruneArchive(archive, [{ from: "queue", ts: 1500, dir: "in" }]);
    assert(p1.changed && p1.archive.queue === undefined && p1.archive.canary === 1000, "archive: prune drops ONLY the woken agent");
    assert(pruneArchive(archive, []).changed === false, "archive: nothing woken ⇒ no write (this runs every 2s)");

    // Partition: what is hidden, and the two cases that must never hide.
    const a = partitionRoster(rows, archive);
    assert(a.visible.length === 1 && a.visible[0].name === "research", "archive: filed agents leave the list");
    assert(a.archived.length === 2, "archive: …and are counted, so nothing disappears silently");
    assert(partitionRoster(rows, archive, { focus: "queue" }).visible.some((r) => r.name === "queue"), "archive: the FOCUSED agent is never hidden from the list that navigates it");
    assert(partitionRoster(rows, archive, { filter: "can" }).visible.length === 3, "archive: a SEARCH overrides the archive — refusing to find what you typed is worse than an untidy list");
    assert(partitionRoster(rows, {}).archived.length === 0, "archive: empty archive hides nothing");

    // Storage is best-effort in ONE direction only.
    globalThis.localStorage = { getItem: () => "}{ not json", setItem() {}, removeItem() {} } as never;
    assert(Object.keys(loadArchive("paw")).length === 0, "archive: corrupt storage reads as EMPTY — a glitch must show too many agents, never hide one");
    globalThis.localStorage = { getItem: () => JSON.stringify({ a: "soon", b: 12 }), setItem() {}, removeItem() {} } as never;
    assert(loadArchive("paw").a === undefined && loadArchive("paw").b === 12, "archive: a non-numeric entry is dropped, not coerced");
  }

  // ── who an outgoing message went TO, in the Activity feed (recipientLabel) ──────────────────────
  {
    const { recipientLabel } = await import("../web/app/conversation.js");
    const roster = ["research", "queue", "paw-folder"];
    assert(recipientLabel("research", roster) === "research", "activity: a roster name renders as itself");
    assert(recipientLabel("canary-env-52", roster) === "canary-env-52", "activity: an OFFLINE agent still looks like a name and is kept whole");
    assert(recipientLabel("", roster) === "", "activity: no recipient ⇒ render nothing, never 'unknown'");
    assert(recipientLabel(undefined, roster) === "", "activity: an absent recipient is not a label");
    // The wire carries an id; paw resolves it to a name only if that id ever SENT. An unresolved id is
    // shortened so it can still be matched against `paw status` — never dressed up as a name.
    const id = "local.UB5BWUNBADLNHEY5T4AA62NLQCOED53FCWSLU7UFCCJN3ZHNJ7AXRELI";
    assert(recipientLabel(id, roster) === "UB5BWUNB…", "activity: an owner.actor id is shortened to its ACTOR, not faked into a name");
    assert(recipientLabel("f415f5d0063c44dcab9ab1b6c8dbab65", roster) === "f415f5d0…", "activity: a bare long id is shortened too");
    assert(recipientLabel("research") === "research", "activity: with no roster, a name-shaped token is still a name");
  }

  // Drafts are per (space, target): one composer, many conversations.
  assert(draftKey("paw", "queue") !== draftKey("paw", "evals"), "draft: two agents never share a draft — that is the bug being fixed");
  assert(draftKey("paw", "#general") !== draftKey("paw", "general"), "draft: a channel and a same-named agent are different conversations");
  assert(draftKey("paw", "queue") !== draftKey("other", "queue"), "draft: two SPACES sharing a browser origin never share a draft");
}

// ── `!cmd` — run in the agent's folder, then hand the agent the result ───────────────────────────
// This is arbitrary code execution reachable from a page. It is consistent with what `paw web` already
// exposes (POST /api/dm against agents that run bypassPermissions), not a new capability — and it
// inherits the same and only defences, asserted above: loopback, exact Origin, Host.
{
  const { parseBang, bashMessage, runBash, shellInvocation, stripRcNoise } = await import("../src/bash.ts");

  // The `!` runner uses the OPERATOR'S shell so their rc (aliases, functions, PATH) loads — reported
  // live 2026-09-09: `!preview` "command not found" under a bare /bin/sh that sources nothing.
  assert(JSON.stringify(shellInvocation("preview", true, "/bin/zsh")) === JSON.stringify({ sh: "/bin/zsh", args: ["-ic", "preview"] }), "zsh runs -ic so .zshrc (aliases/functions) is sourced");
  assert(JSON.stringify(shellInvocation("preview", true, "/usr/local/bin/bash")) === JSON.stringify({ sh: "/usr/local/bin/bash", args: ["-ic", "preview"] }), "bash runs -ic too");
  assert(JSON.stringify(shellInvocation("preview", true, "")) === JSON.stringify({ sh: "/bin/sh", args: ["-c", "preview"] }), "no $SHELL (a stripped daemon) falls back to /bin/sh -c");
  assert(JSON.stringify(shellInvocation("preview", true, "/usr/bin/fish")) === JSON.stringify({ sh: "/bin/sh", args: ["-c", "preview"] }), "an unmodelled shell falls back to /bin/sh -c rather than guessing its rc flags");
  assert(JSON.stringify(shellInvocation("preview", false, "/bin/zsh")) === JSON.stringify({ sh: "/bin/sh", args: ["-c", "preview"] }), "a NON-interactive caller (web daemon, tests) stays on /bin/sh -c even with a zsh $SHELL — no rc hang");

  assert(parseBang("!pwd") === "pwd", "a leading ! is the command form");
  assert(parseBang("!  git log -5  ") === "git log -5", "the command is trimmed");
  assert(parseBang("!echo a | wc -l") === "echo a | wc -l", "pipes survive — a shell is the point");
  // Prose that merely contains a `!` must never run: the failure mode is executing something nobody typed.
  assert(parseBang("that's odd!") === undefined, "a ! mid-sentence is ordinary prose");
  assert(parseBang("!") === undefined, "a bare ! is not a command");
  assert(parseBang("!   ") === undefined, "whitespace after ! is not a command");
  assert(parseBang("hello") === undefined, "ordinary text is not a command");

  // MODE vs RUNNABLE are different questions, and conflating them was the bug: gating the UI on
  // `parseBang` meant a bare `!` typed into an empty box did NOT switch, so the first character of the
  // command was typed in the wrong mode — exactly when you want to know which mode you're in.
  const { isBangMode } = await import("../web/app/bash.js");
  assert(isBangMode("!"), "a bare ! switches the composer the instant it is typed");
  assert(isBangMode("!pwd") && isBangMode("! pwd"), "still in command mode once a command follows");
  assert(!isBangMode(""), "backspacing the ! flips straight back to a message");
  assert(!isBangMode("hello!"), "a ! that isn't leading is prose, in either question");
  assert(parseBang("!") === undefined && isBangMode("!"), "a bare ! is command MODE but not a command to RUN");

  // The message an agent receives: a terminal transcript, fenced so stray backticks can't reflow it.
  const msg = bashMessage({ command: "pwd", cwd: "/tmp/x", output: "/tmp/x\n", code: 0, timedOut: false });
  assert(msg.includes("$ pwd") && msg.includes("/tmp/x"), "the agent is told the command AND its output");
  assert(msg.includes("```console"), "output is fenced");
  assert(bashMessage({ command: "x", cwd: "/w", output: "", code: 3, timedOut: false }).includes("(exit 3)"), "a failing command reports its exit code");
  assert(bashMessage({ command: "x", cwd: "/w", output: "", code: null, timedOut: true }).includes("timed out"), "a killed command says so rather than looking empty");
  assert(bashMessage({ command: "x", cwd: "/w", output: "   ", code: 0, timedOut: false }).includes("(no output)"), "silence is stated, not rendered as an empty fence");

  // A real command, really run — the exit code and stderr are RESULTS, never exceptions.
  const ok = await runBash("echo hello", process.cwd());
  assert(ok.output.trim() === "hello" && ok.code === 0, "runBash captures stdout and a zero exit");
  const bad = await runBash("echo oops >&2; exit 7", process.cwd());
  assert(bad.code === 7 && bad.output.includes("oops"), "a failing command returns its code and stderr instead of throwing");
  const cwdRun = await runBash("pwd", tmpdir());
  assert(cwdRun.output.trim().endsWith(tmpdir().replace(/\/$/, "").split("/").pop() ?? ""), "it runs in the cwd it was given");
  // `code` is a NUMBER on exit and a STRING on spawn failure; reporting the raw value would render
  // "exit ETIMEDOUT".
  const killed = await runBash("sleep 5", process.cwd(), 150);
  assert(killed.timedOut === true && killed.code === null, "a timeout is flagged, and its code is null rather than a string");
  // Detached: the shell runs in its own session with stdin CLOSED, so an rc/command that reads stdin
  // ends instead of hanging on an open pipe.
  const stdinClosed = await runBash("cat; echo after", process.cwd(), 2000);
  assert(stdinClosed.timedOut === false && stdinClosed.output.trim() === "after", "stdin is closed, not an open pipe — `cat` returns at once");
  assert(stripRcNoise("(eval):1: can't change option: zle\nreal error\n(eval):3: can't change option: zle") === "real error", "only the exact zle artifact of an rc sourced without a tty is dropped; other stderr survives");

  // The route: runs, then hands it to the agent. Both halves are reported.
  const ran = await fetch(`${base}/api/bash`, {
    method: "POST",
    headers: { ...ORIGIN, "content-type": "application/json" },
    body: JSON.stringify({ agent: "dev-web", command: "echo hi" }),
  });
  const body = (await ran.json()) as { output?: string; delivered?: boolean; code?: number };
  assert(ran.status === 200 && body.output?.trim() === "hi", "/api/bash returns what the command printed");
  assert(body.delivered === true, "the result was handed to the agent");
  assert(sent.some((d) => d.to === "dev-web" && d.text.includes("$ echo hi")), "the agent got the command AND the output as a message");
  assert((await fetch(`${base}/api/bash`, { headers: ORIGIN })).status === 405, "GET is 405 — running a command is not something a link can do");
  const noCmd = await fetch(`${base}/api/bash`, { method: "POST", headers: { ...ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ agent: "dev-web" }) });
  assert(noCmd.status === 400, "a missing command is a 400, not an empty shell");
  // An unknown agent has no folder, so there is nowhere to run — refused rather than run somewhere else.
  const noAgent = await fetch(`${base}/api/bash`, { method: "POST", headers: { ...ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ agent: "ghost", command: "pwd" }) });
  assert(noAgent.status === 400, "an unknown agent is refused rather than defaulted to some directory");
}

// ── markdown TABLES in the web renderer (web/app/md.js) ──────────────────────────────────────────
// A 21-row results table rendered as a WALL OF PROSE: table rows had no case, so every `| a | b |` line
// fell through to the paragraph branch and got joined with spaces. The terminal got away without table
// support because it is monospace and the raw pipes line up; a proportional font destroys them.
{
  const { md, splitRow, parseAlign } = await import("../web/app/md.js");

  assert(splitRow("| a | b |").join(",") === "a,b", "outer pipes are delimiters, not empty cells");
  assert(splitRow("a | b").join(",") === "a,b", "the pipe-less outer form is equally valid markdown");
  // An escaped pipe belongs INSIDE a cell — splitting on it tears one cell in two and shifts every
  // column after it.
  assert(splitRow("| a \\| b | c |").join(",") === "a | b,c", "an escaped pipe stays in its cell");

  // THIS is what makes a table a table. A line with pipes is ordinary prose without it.
  assert(parseAlign("|---|---|")?.length === 2, "a plain delimiter row is recognised");
  assert(parseAlign("|:--|:-:|--:|")?.join(",") === "left,center,right", "alignment is read per column");
  assert(parseAlign("| a | b |") === undefined, "a content row is not a delimiter row");
  assert(parseAlign("hello - world") === undefined, "prose with a dash is not a delimiter row");
  assert(parseAlign(undefined) === undefined, "no next line ⇒ no table");

  const table = md("| run | status |\n|---|---|\n| d6bb0557 | outdated |\n| 89074e24 | current |");
  assert(table.includes("<table>") && table.includes("<thead>"), "a header + delimiter + rows becomes a real table");
  assert((table.match(/<tr>/g) ?? []).length === 3, "one header row and two body rows");
  assert(table.includes("<th>run</th>") && table.includes("<td>d6bb0557</td>"), "cells land in the right kind of cell");
  assert(table.includes('class="tablewrap"'), "wrapped so a wide table scrolls itself, never the page");
  assert(md("|a|b|\n|:-:|--:|\n|1|2|").includes('style="text-align:center"'), "alignment reaches the markup");
  // Cells are markdown too — the real tables are full of `**bold**` and `code`.
  assert(md("| a |\n|---|\n| **hi** |").includes("<strong>hi</strong>"), "inline markdown renders inside cells");

  // The rules that keep prose safe: pipes alone are NOT a table.
  const prose = md("this | that | the other");
  assert(!prose.includes("<table>") && prose.includes("<p>"), "a sentence containing pipes stays a paragraph");
  // Ragged rows keep every cell: dropping one loses data an agent wrote.
  assert((md("|a|b|\n|---|---|\n|1|2|3|").match(/<td>/g) ?? []).length === 3, "an over-long row keeps all its cells");
  // A table ends at a blank line, and what follows is its own block.
  const after = md("|a|\n|---|\n|1|\n\nafter the table");
  assert(after.includes("</table>") && after.includes("<p>after the table</p>"), "text after a table is not swallowed into it");
  // Escaping still happens first — everything here is text an agent wrote.
  assert(!md("| <img src=x onerror=alert(1)> |\n|---|\n| x |").includes("<img"), "HTML in a cell is escaped, not executed");
}

// ---- tasks (src/tasks.ts + web/app/tasks.js) — parse, sort, glyphs, /task command ----
{
  const { parseTasks, sortTasks, bdEnv } = await import("../src/tasks.ts");
  const { taskGlyph, parseTaskCommand } = await import("../web/app/tasks.js");

  const rows = parseTasks(
    JSON.stringify([
      { id: "beads-a", title: "open one", status: "open", priority: 1 },
      { id: "beads-b", title: "working", status: "in_progress", priority: 3 },
      { id: "beads-c", title: "stuck", status: "blocked", priority: 0 },
      { id: "beads-d", title: "later", status: "someday_new_status" },
      { title: "no id — dropped", status: "open" },
      "garbage row",
    ]),
  );
  assert(rows.map((t) => t.id).join(",") === "beads-b,beads-c,beads-a,beads-d", "tasks: in_progress > blocked > open > unknown-last");
  assert(rows.length === 4, "tasks: malformed rows dropped, list survives");
  let threwOnEnvelope = false;
  try {
    parseTasks(JSON.stringify({ error: "not an array" }));
  } catch {
    threwOnEnvelope = true;
  }
  assert(threwOnEnvelope, "tasks: a non-array envelope throws rather than rendering as empty");
  assert(sortTasks([]).length === 0, "tasks: empty list sorts to empty");
  assert(bdEnv().BEADS_DIR?.endsWith("/.beads") === true, "tasks: bdEnv pins the machine-wide db");
  assert((bdEnv().PATH ?? "").includes("/opt/homebrew/bin"), "tasks: bdEnv backfills tool dirs into PATH");

  assert(taskGlyph("in_progress").glyph === "◐" && taskGlyph("blocked").cls === "blocked", "tasks: known glyphs");
  assert(taskGlyph("brand_new").glyph === "?" && taskGlyph("brand_new").label === "brand_new", "tasks: unknown status renders as itself");

  assert(parseTaskCommand("/task fix the login flow")?.title === "fix the login flow", "tasks: /task parses a title");
  const withDesc = parseTaskCommand("/task fix login -- users bounce at step 2");
  assert(withDesc?.title === "fix login" && withDesc?.description === "users bounce at step 2", "tasks: ` -- ` splits description");
  assert(parseTaskCommand("use /task to file things") === undefined, "tasks: prose mentioning /task still sends");
  const { cycleStatus, deletionPlan, statusGlyph, pasteLines, relTime, treeOrder, taskDepth } = await import("../web/app/taskspad.js");
  {
    const flat = [
      { id: "a", title: "A", status: "open" },
      { id: "c", title: "C", status: "open" },
      { id: "a1", title: "A1", status: "open", parent: "a" },
      { id: "b", title: "B", status: "open", parent: "gone" },
      { id: "a1x", title: "A1X", status: "open", parent: "a1" },
    ];
    const ordered = treeOrder(flat).map((t) => t.id).join(",");
    assert(ordered === "a,a1,a1x,c,b", `treeOrder: children under parents, orphans top-level (got ${ordered})`);
    const sunk = treeOrder([
      { id: "z", status: "closed" },
      { id: "p", status: "open" },
      { id: "p.done", status: "closed", parent: "p" },
      { id: "p.open", status: "open", parent: "p" },
      { id: "q", status: "open" },
    ]).map((t) => t.id).join(",");
    assert(sunk === "p,p.open,p.done,q,z", `treeOrder: closed sink to the bottom at EACH level, order otherwise kept (got ${sunk})`);
    const byId = new Map(flat.map((t) => [t.id, t]));
    assert(taskDepth(flat[0], byId) === 0 && taskDepth(flat[2], byId) === 1 && taskDepth(flat[4], byId) === 2, "taskDepth walks the chain");
    const loopMap = new Map([["x", { id: "x", parent: "y" }], ["y", { id: "y", parent: "x" }]]);
    assert(taskDepth(loopMap.get("x"), loopMap) === 6, "taskDepth: a parent cycle is bounded, not a hang");
  }
  const now = Date.parse("2026-08-25T12:00:00Z");
  assert(relTime("2026-08-25T11:59:30Z", now) === "30s ago" && relTime("2026-08-25T09:00:00Z", now) === "3h ago" && relTime("2026-08-23T12:00:00Z", now) === "2d ago", "taskspad: relTime buckets");
  assert(relTime("garbage", now) === "" && relTime(undefined, now) === "", "taskspad: relTime is empty for garbage, never NaN");
  {
    const rows = parseTasks(JSON.stringify([{ id: "x-1", title: "t", status: "open", created_at: "2026-08-25T09:00:00Z", created_by: "research", updated_at: "2026-08-25T10:00:00Z" }]));
    assert(rows[0].createdAt === "2026-08-25T09:00:00Z" && rows[0].createdBy === "research" && rows[0].updatedAt === "2026-08-25T10:00:00Z", "tasks: metadata fields pass through");
  }
  assert(pasteLines("- Modal evals\r\n• case study\n\n2. Arena launch\n   * indented\n").join("|") === "Modal evals|case study|Arena launch|indented", "taskspad: paste strips bullets/numbers, drops blanks, handles CRLF");
  assert(pasteLines("just one line").join("|") === "just one line", "taskspad: single-line paste is one title");
  assert(pasteLines("  \n\n").length === 0, "taskspad: whitespace paste is nothing");
  const { pasteOutline } = await import("../web/app/taskspad.js");
  {
    const o = pasteOutline("- parent\n\t- child a\n\t- child b\n\t\t- grandchild\n- parent two");
    assert(o.map((x) => `${x.title}:${x.depth}`).join("|") === "parent:0|child a:1|child b:1|grandchild:2|parent two:0", `outline: tabs nest (got ${o.map((x) => x.title + ":" + x.depth).join("|")})`);
    const sp = pasteOutline("alpha\n  beta\n    gamma");
    assert(sp.map((x) => x.depth).join(",") === "0,1,2", "outline: space indents nest by smallest step");
    assert(pasteOutline("  all\n  same\n  indent").every((x) => x.depth === 0), "outline: uniform indent is depth 0 — shallowest line anchors");
  }
  assert(cycleStatus("open") === "in_progress" && cycleStatus("in_progress") === "closed" && cycleStatus("closed") === "open", "taskspad: bullet cycles open→prog→done→open");
  assert(cycleStatus("blocked") === "open" && cycleStatus("deferred") === "open", "taskspad: blocked/deferred cycle back to open, never a dead end");
  assert(deletionPlan(true) === "close" && deletionPlan(false) === "drop", "taskspad: synced rows CLOSE (shared list), unsynced rows drop");
  assert(statusGlyph("in_progress") === "◐" && statusGlyph("weird") === "?", "taskspad: glyphs incl. unknown-as-?");
  assert(parseTaskCommand("/task") === undefined && parseTaskCommand("/task   ") === undefined, "tasks: bare /task is not a task");
  const { agentTasks } = await import("../web/app/tasks.js");
  const pool = [{ id: "1", assignee: "research" }, { id: "2", createdBy: "Research" }, { id: "3", assignee: "evals", createdBy: "aleks" }, { id: "4" }];
  assert(agentTasks(pool, "research").map((t) => t.id).join(",") === "1,2", "agentTasks: assigned-to OR filed-by, case-insensitive");
  assert(agentTasks(pool, "").length === 0 && agentTasks(pool, "nobody").length === 0, "agentTasks: no name / unknown name → nothing, never everything");
}

// ---- board (web/app/board.js) — pure column bucketing + initials ----
{
  const { columnsFor, initials, COLUMNS } = await import("../web/app/board.js");
  const cols = columnsFor([
    { id: "a", status: "open" },
    { id: "b", status: "in_progress" },
    { id: "c", status: "blocked" },
    { id: "d", status: "someday_new" },
  ]);
  assert(cols.map((c) => c.id).join(",") === COLUMNS.map((c) => c.id).join(","), "board: columns in workflow order");
  assert(cols[0].tasks.map((t) => t.id).join(",") === "a,d", "board: unknown status lands in To do, never vanishes");
  assert(cols[1].tasks.length === 1 && cols[2].tasks.length === 1 && cols[3].tasks.length === 0, "board: buckets by status; Done starts empty");
  assert(initials("Aleksey Bykhun") === "AB" && initials("research") === "RE" && initials("") === "", "board: initials");
  const { childrenOf } = await import("../web/app/board.js");
  const nested = columnsFor([
    { id: "p", status: "open" },
    { id: "p.1", status: "open", parent: "p" },
    { id: "p.2", status: "closed", parent: "p" },
    { id: "o", status: "in_progress", parent: "gone" },
  ]);
  assert(nested[0].tasks.map((t) => t.id).join(",") === "p", "board: children ride inside the parent's card, not as cards");
  assert(nested[1].tasks.map((t) => t.id).join(",") === "o", "board: an orphan (parent not on the board) is still a card");
  assert(childrenOf([{ id: "p" }, { id: "p.1", parent: "p" }, { id: "x", parent: "q" }], "p").map((t) => t.id).join(",") === "p.1", "board: childrenOf is direct children only");
  const { parseComments } = await import("../src/tasks.ts");
  const cs = parseComments(JSON.stringify([{ author: "research", text: "on it", created_at: "2026-08-26T03:57:13Z" }, { text: "anon" }, "junk"]));
  assert(cs.length === 2 && cs[0].author === "research" && cs[1].author === "?" && cs[1].createdAt === "", "tasks: parseComments tolerant per row, author never fabricated as a name");
  {
    const { parseTasks: parseT } = await import("../src/tasks.ts");
    const [mr] = parseT(JSON.stringify([{ id: "x-1", title: "review", status: "open", issue_type: "merge-request", external_ref: "https://github.com/o/r/pull/7" }]));
    assert(mr.type === "merge-request" && mr.externalRef === "https://github.com/o/r/pull/7", "tasks: merge-request type + external ref pass through");
    const { prChipHtml } = await import("../web/app/taskspad.js");
    assert(prChipHtml({ type: "task" }) === "", "prChip: a plain task gets no chip");
    assert(prChipHtml({ type: "merge-request", externalRef: "https://x/pull/1" }).includes("↗ PR"), "prChip: unresolved PR still links");
    const chip = prChipHtml({ type: "merge-request", externalRef: "u", pr: { url: "https://github.com/o/r/pull/7", number: 7, state: "MERGED", checks: "pass" } });
    assert(chip.includes("⧉ #7") && chip.includes("ck pass") && chip.includes('href="https://github.com/o/r/pull/7"'), "prChip: merged + passing renders the PRs-sidebar vocabulary");
    assert(prChipHtml({ type: "merge-request", externalRef: "u", pr: { url: "u", number: 1, state: "OPEN", isDraft: true } }).includes("◌ #1"), "prChip: draft glyph");
    const { taskPrRows } = await import("../src/tasks.ts");
    const rows = taskPrRows([
      { id: "b-1", title: "review", status: "open", type: "merge-request", externalRef: "u", pr: { url: "https://github.com/o/r/pull/9", number: 9 }, assignee: "research" },
      { id: "b-2", title: "unresolved", status: "open", type: "merge-request", externalRef: "u2" },
      { id: "b-3", title: "plain", status: "open", pr: { url: "x", number: 1 } },
    ] as never);
    assert(rows.length === 1 && rows[0].task === "b-1" && rows[0].agent === "research" && rows[0].pr.number === 9, "taskPrRows: only merge-request beads WITH a resolved PR, labelled by assignee, carrying the bead id");
    const { sortTasks: sortT, isOpen } = await import("../src/tasks.ts");
    const ordered = sortT([
      { id: "c", title: "", status: "closed" },
      { id: "o", title: "", status: "open" },
      { id: "p", title: "", status: "in_progress" },
    ] as never).map((x) => x.id).join(",");
    assert(ordered === "p,o,c", `tasks: closed sorts LAST (got ${ordered})`);
    assert(!isOpen({ status: "closed" } as never) && isOpen({ status: "blocked" } as never), "tasks: isOpen");
    assert(taskPrRows([{ id: "b-9", title: "", status: "closed", type: "merge-request", externalRef: "u", pr: { url: "u9", number: 9 } }] as never).length === 0, "taskPrRows: a closed review bead leaves the PRs sidebar");
    const [cl] = parseT(JSON.stringify([{ id: "x", title: "t", status: "closed", closed_at: "2026-08-26T01:00:00Z", close_reason: "shipped" }]));
    assert(cl.closedAt === "2026-08-26T01:00:00Z" && cl.closeReason === "shipped", "tasks: closed_at/close_reason pass through");
  }
  let bad = false; try { parseComments("{}"); } catch { bad = true; }
  assert(bad, "tasks: parseComments rejects a non-array envelope");
  const { parseExportComments } = await import("../src/tasks.ts");
  const ex = parseExportComments([JSON.stringify({ id: "a", comments: [{ author: "x", text: "one", created_at: "2026-10-05T00:00:00Z" }] }), JSON.stringify({ id: "b", comments: [] }), JSON.stringify({ id: "c" }), ""].join("\n"));
  assert(ex.size === 1 && ex.get("a")![0].text === "one" && ex.get("a")![0].author === "x", "tasks: parseExportComments keys threads by bead id, skips beads without comments");
  let badEx = false; try { parseExportComments("{not json"); } catch { badEx = true; }
  assert(badEx, "tasks: parseExportComments fails loud on a line it can't read");
}

// ---- editlist (web/app/editlist.js) — the shared editable-row contract ----
{
  const { keyAction } = await import("../web/app/editlist.js");
  const mid = { offset: 2, len: 5, collapsed: true };
  const start = { offset: 0, len: 5, collapsed: true };
  const end = { offset: 5, len: 5, collapsed: true };
  assert(keyAction("Enter", "abc", mid) === "new-sibling", "editlist: Enter = new sibling");
  assert(keyAction("Backspace", "", start) === "remove" && keyAction("Backspace", "abc", start) === "prev-end" && keyAction("Backspace", "abc", mid) === "none", "editlist: backspace removes only an EMPTY row; at start of text it walks up");
  assert(keyAction("ArrowLeft", "abc", start) === "prev-end" && keyAction("ArrowLeft", "abc", mid) === "none", "editlist: ← crosses only at the start");
  assert(keyAction("ArrowRight", "abc", end) === "next-start" && keyAction("ArrowRight", "abc", mid) === "none", "editlist: → crosses only at the end");
  assert(keyAction("ArrowUp", "abc", mid) === "up" && keyAction("ArrowDown", "abc", mid) === "down", "editlist: arrows move rows");
  assert(keyAction("Tab", "abc", mid) === "indent" && keyAction("Tab", "abc", mid, true) === "outdent", "editlist: tab/shift-tab");
  assert(keyAction("a", "abc", mid) === "none", "editlist: typing is none");
}

// ---- /api/prs: worktree expansion (pure over fake git) ----
{
  const { expandAgentWorktrees } = await import("../src/web.ts");
  const fake = {
    toplevel: (d: string) => (d.startsWith("/repo") ? "/repo" : undefined),
    worktrees: (root: string) => (root === "/repo" ? [{ path: "/repo", branch: "main" }, { path: "/repo-wt-a", branch: "feat/a" }, { path: "/repo-wt-b" }] : []),
  };
  const x = expandAgentWorktrees([{ name: "a1", folder: "/repo" }, { name: "a2", folder: "/repo-wt-a" }, { name: "plain", folder: "/just/a/folder" }], fake);
  assert(x.map((t) => t.folder).join(",") === "/repo,/repo-wt-a,/repo-wt-b", `prs: every worktree of the repo, once (got ${x.map((t) => t.folder).join(",")})`);
  assert(x.every((t) => t.agent === "a1"), "prs: the first agent in the repo labels its worktrees; the second adds none");
  assert(!x.some((t) => t.folder.startsWith("/just")), "prs: a plain folder (no repo) is skipped");
  const boom = expandAgentWorktrees([{ name: "x", folder: "/repo" }], { toplevel: () => { throw new Error("git gone"); }, worktrees: () => [] });
  assert(boom.length === 0, "prs: one bad repo yields nothing rather than failing the sweep");
  assert(x[1].root === "/repo" && x[1].branch === "feat/a" && x[2].branch === undefined, "prs: each worktree carries its repo root and branch (detached = none)");

  // One GitHub call per REPO, never per worktree (beads-bx3mx).
  const G = await import("../src/git.ts");
  const prs = [
    { number: 9, url: "u9", state: "CLOSED", branch: "feat/a", headOwner: "o" },
    { number: 12, url: "u12", state: "OPEN", branch: "feat/a", headOwner: "o" },
    { number: 15, url: "u15", state: "OPEN", branch: "feat/a", headOwner: "forker" },
    { number: 3, url: "u3", state: "MERGED", branch: "old", headOwner: "o" },
  ];
  assert(G.pickBranchPr(prs, "feat/a", "o")?.number === 12, "prs: the repo's own OPEN head wins over a closed one and a fork's newer one");
  assert(G.pickBranchPr(prs, "old", "O")?.state === "MERGED", "prs: a merged PR still matches its branch (the own-folder row shows it)");
  assert(G.pickBranchPr(prs, "nope", "o") === undefined && !("headOwner" in (G.pickBranchPr(prs, "old", "o") ?? {})), "prs: no PR for an unmatched branch; headOwner never leaks to the UI");
  const calls: string[] = [];
  const many = await G.prInfoForWorktrees(
    [
      ...Array.from({ length: 50 }, (_, i) => ({ folder: `/r/wt${i}`, root: "/r", branch: i === 7 ? "feat/a" : `agent-${i}` })),
      { folder: "/r/detached", root: "/r" },
      { folder: "/off", root: "/off" },
      { folder: "/s", root: "/s", branch: "old" },
    ],
    (root) => (root === "/r" ? "o/r" : root === "/s" ? "o/s" : undefined),
    async (slug) => { calls.push(slug); return prs; },
  );
  assert(calls.join(",") === "o/r,o/s", `prs: 53 worktrees in 2 GitHub repos = 2 calls (got ${calls.join(",")})`);
  assert(many.get("/r/wt7")?.number === 12 && many.get("/r/wt0") === undefined && many.get("/r/detached") === undefined && many.get("/off") === undefined && many.get("/s")?.number === 3, "prs: matched by branch; detached and off-GitHub ask nothing");
  const parsed = G.parseRepoPrs(JSON.stringify({ data: { repository: { recent: { nodes: [{ number: 4, url: "u4", headRefName: "b" }] }, open: { nodes: [{ number: 4, url: "u4", state: "OPEN", isDraft: true, headRefName: "b", additions: 1, deletions: 0, headRepositoryOwner: { login: "o" }, commits: { nodes: [{ commit: { statusCheckRollup: { state: "FAILURE" } } }] } }, { number: 5, url: "u5", headRefName: "c", commits: { nodes: [{ commit: { statusCheckRollup: null } }] } }] } } } }));
  assert(parsed.length === 2, "prs: a PR in both the open and the recent list counts once (the open copy)");
  assert(parsed[0].branch === "b" && parsed[0].checks === "fail" && parsed[0].headOwner === "o" && parsed[0].deletions === 0 && parsed[1].checks === undefined, "prs: the batched reply parses (rollup state → checks; no rollup = no checks)");
  assert(G.rollupState("SUCCESS") === "pass" && G.rollupState("ERROR") === "fail" && G.rollupState("EXPECTED") === "pending" && G.rollupState("WHAT") === "pending", "prs: rollup state maps; unknown is never green");
  let threw = false;
  try { G.parseRepoPrs(JSON.stringify({ data: { repository: null } })); } catch { threw = true; }
  assert(threw, "prs: a reply without pullRequests fails loud, never 'no PRs'");
  const { keepSidebarPr } = await import("../src/web.ts");
  assert(keepSidebarPr("OPEN", false) && keepSidebarPr("MERGED", true) && !keepSidebarPr("MERGED", false) && !keepSidebarPr("CLOSED", false) && !keepSidebarPr(undefined, false), "prs: sibling worktrees only when OPEN; the agent's own folder always");
}

// ── companies (src/company.ts + web/app/company-model.js; docs/notes/company-spec.md §0) ─────────
{
  const co = await import("../src/company.ts");
  const T = (o: Record<string, unknown>) => ({ id: "x", title: "t", status: "open", ...o }) as import("../src/tasks.ts").Task;

  assert(co.slugify("vibeOS Labs!") === "vibeos-labs" && co.slugify("  --  ") === "", "company: slugify lowercases, dashes, trims — empty when nothing usable");
  assert(co.SLUG_RE.test("test-co") && !co.SLUG_RE.test("-x") && !co.SLUG_RE.test("Test"), "company: slug rule");
  assert(JSON.stringify(co.companyMetadata("test-co", ["A", "B"])) === JSON.stringify({ company: "test-co", org: { A: {}, B: {} } }), "company: metadata = {company, org:{agent:{}}} — the operator is NOT written in");

  const root = T({ id: "e1", title: "Test Co", assignee: "A", description: "ship it", metadata: { company: "test-co", org: { A: {}, B: {} } }, labels: ["company:test-co"] });
  const c = co.companyFromTask(root)!;
  assert(c.slug === "test-co" && c.epic === "e1" && c.lead === "A" && c.mission === "ship it" && c.members.join() === "A,B" && !c.problem, "company: epic with metadata.company → the company (lead = assignee, mission = description)");
  assert(co.companyFromTask(T({ labels: ["company:test-co"] })) === undefined, "company: a child with only the inherited LABEL is not a company root");
  assert(/org\["A"\]/.test(co.companyFromTask(T({ metadata: { company: "x", org: { A: "ceo" } } }))!.problem ?? ""), "company: a malformed org entry comes back WITH a problem in words");
  assert(!!co.companyFromTask(T({ metadata: { company: "x" } }))!.problem, "company: missing org is a problem, not an empty roster");

  const known = new Set(["A", "B"]);
  const base = { name: "Test Co", slug: "test-co", members: ["A", "B"], lead: "A" };
  assert(co.validateCompany(base, known, new Set()) === undefined, "company: a valid /new submission passes");
  assert(/already exists/.test(co.validateCompany(base, known, new Set(["test-co"])) ?? ""), "company: a taken slug is refused");
  assert(/no agent named "D"/.test(co.validateCompany({ ...base, members: ["A", "D"] }, known, new Set()) ?? ""), "company: an unknown agent is refused");
  assert(/lead/.test(co.validateCompany({ ...base, lead: "Z" }, known, new Set()) ?? ""), "company: the lead must be one of the picked agents");
  assert(/twice/.test(co.validateCompany({ ...base, members: ["A", "A"] }, known, new Set()) ?? ""), "company: a duplicate pick is refused");

  const issue = T({ id: "e1.1", parent: "e1", labels: ["company:test-co"], assignee: "B" });
  const stray = T({ id: "e1.1.1", parent: "e1.1", assignee: "B" });
  const issues = co.companyIssues(c, [root, issue], [root, issue, stray, T({ id: "o1" })]);
  assert(!issues.some((i) => i.id === "e1") && issues.length === 2, "company: the epic is not its own bead; outsiders stay out");
  assert(issues.find((i) => i.id === "e1.1.1")?.unlabelled === true, "company: an unlabelled descendant is IN, flagged");

  const ops = [
    T({ id: "op1", assignee: "aleks" }),
    T({ id: "w1", assignee: "B", waitsOn: ["op1"] }),
    T({ id: "w2", assignee: "B", waitsOn: ["opDone"] }),
    T({ id: "opDone", assignee: "aleks", status: "closed" }),
    T({ id: "w3", assignee: "B", waitsOn: ["x9"] }),
  ];
  const y = co.onYou(ops, "aleks");
  assert(y.count === 2 && y.assigned.join() === "op1" && y.waiting.length === 1 && y.waiting[0].id === "w1" && y.waiting[0].blocker === "op1", "company: on you = open beads assigned to the operator + beads waiting on one");
  assert(co.onYou(ops.map((t) => (t.id === "op1" ? { ...t, status: "closed" } : t)), "aleks").count === 0, "company: closing the operator bead clears it — no further write");

  const brief = co.companyBrief(c, "aleks");
  assert(brief.includes("#test-co is the Test Co company") && brief.includes("Lead (CEO): A") && brief.includes("Do not DM aleks for status") && brief.includes(`bd create "<decision needed>" --parent e1 -a aleks`) && brief.includes("bd dep add <waiting-id> <that-id>"), "company: the brief carries the reporting + escalation rules");
  assert(co.assignmentText("Test Co", "e1.1", "I").startsWith("Test Co: you've been assigned e1.1 — I."), "company: the assignment DM");
  const { parseTasks } = await import("../src/tasks.ts");
  const parsed = parseTasks(JSON.stringify([{ id: "a", title: "t", status: "open", dependencies: [{ issue_id: "a", depends_on_id: "p", type: "parent-child" }, { issue_id: "a", depends_on_id: "b", type: "blocks" }], metadata: { company: "x" } }]));
  assert(parsed[0].waitsOn?.join() === "b" && parsed[0].metadata?.company === "x", "tasks: parseTasks passes `blocks` deps (only) and metadata through");
  const dg = await import("../src/dialog.ts");
  const P = (text: string) => [{ kind: "text", text }] as never;
  const raw = [
    { id: "1", from: { id: "me.x", name: "paw-web" }, to: "a.1", ts: 1, parts: P("op→alpha") },
    { id: "2", from: { id: "a.1", name: "alpha" }, to: "b.2", ts: 2, parts: P("alpha→beta") },
    { id: "3", from: { id: "b.2", name: "beta" }, to: "a.1", ts: 3, parts: P("beta→alpha") },
    { id: "4", from: { id: "b.2", name: "beta" }, to: "c.3", ts: 4, parts: P("beta→gamma") },
    { id: "2", from: { id: "a.1", name: "alpha" }, to: "b.2", ts: 2, parts: P("alpha→beta") },
  ];
  const names = dg.namesFrom(raw, "me.x");
  const dms = dg.dialogDms(raw, "alpha", names, "me.x");
  assert(dms.map((e) => `${e.from}>${e.to}`).join() === "you>alpha,alpha>beta,beta>alpha", "dialog: DMs both ways INCLUDING agent↔agent, the operator as 'you', deduped, others' DMs out");
  assert(dg.dialogDms([{ id: "9", from: { id: "a.1", name: "alpha" }, to: "zz.9", ts: 1, parts: P("x") }], "alpha", names, "me.x")[0].to === "zz.9", "dialog: an unresolved recipient stays its id — never a guessed name");
  const posts = dg.dialogChannel([{ from: "alpha", text: "hi", ts: 1 }, { from: "beta", text: "@alpha look", ts: 2 }, { from: "beta", text: "@alphabet no", ts: 3 }, { from: "beta", text: "unrelated", ts: 4 }], "alpha", "test-co");
  assert(posts.map((p) => p.ts).join() === "1,2" && posts.every((p) => p.channel === "test-co"), "dialog: channel posts BY the agent or @mentioning it (not a longer name)");
  const tail = new dg.DialogTail();
  tail.accept(undefined);
  tail.accept({ from: { id: "a.1", name: "alpha" }, channel: "general", id: "c1", ts: 1, parts: P("x") } as never);
  tail.accept({ from: { id: "a.1", name: "alpha" }, to: "b.2", id: "d1", ts: 2, parts: P("x") } as never);
  tail.accept({ from: { id: "a.1", name: "alpha" }, to: "b.2", id: "d1", ts: 2, parts: P("x") } as never);
  assert(tail.tail().length === 1 && tail.names.get("a.1") === "alpha", "dialog: the live tail keeps DMs only, once, and survives control frames");
  console.log("✓ company model (server)");
}

{
  const m = await import("../web/app/company-model.js");
  const members = [
    { name: "A", live: true, busy: false, state: "idle", known: true },
    { name: "B", live: false, busy: false, state: "offline", known: true },
  ];
  const I = (o: Record<string, unknown>) => ({ status: "open", title: "x", updatedAt: "2026-10-03T11:00:00Z", ...o }) as import("../web/app/company-model.js").CoBead;
  const issues = [I({ id: "a1", assignee: "A", status: "in_progress" }), I({ id: "a2", assignee: "A", status: "closed" }), I({ id: "b1", assignee: "B" }), I({ id: "g1", assignee: "ghost" }), I({ id: "u1" }), I({ id: "y1", assignee: "aleks" })];
  const onYou = { assigned: ["y1"], waiting: [{ id: "b1", blocker: "y1" }] };
  const groups = m.groupByAgent(members, issues, "aleks", onYou);
  assert(groups.map((g) => g.key).join() === "you,agent:A,agent:B,other:ghost,unassigned", "company UI: You first, then members (server order), stray assignees, Unassigned last");
  assert(groups[0].open.map((b) => b.id).join() === "y1" && groups[0].waiting!.map((w) => `${w.bead.id}<${w.blocker.id}`).join() === "b1<y1", "company UI: You holds its beads + 'waiting on you' with the blocker");
  assert(groups[1].open.length === 1 && groups[1].done.length === 1, "company UI: done splits out (the page collapses it)");
  assert(groups.reduce((n, g) => n + g.open.length + g.done.length, 0) === issues.length, "company UI: every bead lands in exactly ONE holder group (waiting is a reference, not a move)");
  assert(!m.groupByAgent(members, [I({ id: "z", assignee: "A" })]).some((g) => g.kind === "unassigned"), "company UI: no Unassigned group when nothing is unassigned");
  const st = m.groupByStatus(issues, new Set(["y1", "b1"]));
  const blocked = st.find((c) => c.key === "blocked")!;
  assert(blocked.beads.map((b) => b.id).sort().join() === "b1,y1" && blocked.beads.every((b) => b.onYou), "company UI: by status — beads on you sit in Blocked, tagged");
  assert(st.reduce((n, c) => n + c.beads.length, 0) === issues.length && st.map((c) => c.name).join() === "In progress,Blocked,To do,Done", "company UI: by status — four groups, every bead once");
  assert(m.staleThreads([{ id: "a", comments: 2 }, { id: "b" }, { id: "c", comments: 1 }], { a: [1, 2], c: [] }).join() === "c" && m.staleThreads([{ id: "a", comments: 1 }], undefined).join() === "a", "company UI: a thread is stale when bd's count differs from what's cached (absent count = 0)");
  const P = (o: Record<string, unknown>) => m.presence({ live: true, mesh: "idle", ...o }).kind;
  assert(P({ mesh: "working" }) === "working" && P({ busy: true }) === "working" && P({}) === "idle" && P({ live: false, mesh: "asleep" }) === "asleep" && P({ live: false, mesh: "offline" }) === "offline" && m.presence(undefined).kind === "unknown", "company UI: presence — working (said or inferred) / idle / asleep / offline / unknown");
  assert(P({ live: true, mesh: "offline", busy: true }) === "offline" && /in Bash/.test(m.presence({ live: true, mesh: "idle", busy: true, tool: { name: "Bash" } }).title), "company UI: presence — an offline row is never 'working'; the running tool is in the title");
  assert(m.parseView("status") === "status" && m.parseView("columns") === "agent" && m.parseView(undefined) === "agent", "company UI: view preference — default By agent, stale value falls back");
  assert(m.leadOf({ members: ["A", "B"], lead: "B" }) === "B" && m.leadOf({ members: ["A", "B"], lead: "Z" }) === "A" && m.leadOf({ members: [] }) === undefined, "company UI: /new lead = the chosen one while picked, else the first picked");
  assert(m.newCompanyProblems({ name: "X", slug: "x", members: ["A"] }, new Set()).length === 0 && m.newCompanyProblems({ name: "X", slug: "x", members: ["A"] }, new Set(["x"]))[0].includes("already exists"), "company UI: /new problems");
  assert(m.parseMention("@beta please look") ?.to === "beta" && m.parseMention("no tag") === undefined, "company UI: @agent at the start = comment + DM");
  const home = m.parsePath("/company/vibeos") as import("../web/app/company-model.js").CompanyLoc;
  const tasks = m.parsePath("/company/vibeos/vibeos-pm") as import("../web/app/company-model.js").CompanyLoc;
  const dlg = m.parsePath("/company/vibeos/vibeos-pm/dialog") as import("../web/app/company-model.js").CompanyLoc;
  const trc = m.parsePath("/company/vibeos/vibeos-pm/trace") as import("../web/app/company-model.js").CompanyLoc;
  assert(home.level === "home" && home.slug === "vibeos" && !home.agent, "company UI: /company/<slug> = home (level 0)");
  const act = m.parsePath("/company/vibeos/vibeos-pm/activity") as import("../web/app/company-model.js").CompanyLoc;
  const cht = m.parsePath("/company/vibeos/vibeos-pm/chat") as import("../web/app/company-model.js").CompanyLoc;
  const chan = m.parsePath("/company/vibeos/channel") as import("../web/app/company-model.js").CompanyLoc;
  assert(tasks.level === "tasks" && tasks.agent === "vibeos-pm" && act.level === "activity" && cht.level === "chat" && trc.level === "trace", "company UI: /company/<slug>/<agent>[/activity|/chat|/trace]");
  assert(dlg.level === "activity" && m.companyPath(dlg) === "/company/vibeos/vibeos-pm/activity", "company UI: an old /dialog link is Activity, and its canonical path is /activity");
  assert(chan.level === "channel" && !chan.agent && m.companyPath(chan) === "/company/vibeos/channel" && m.shellLevel("channel") && m.shellLevel("chat") && !m.shellLevel("tasks"), "company UI: /company/<slug>/channel = the company channel, painted by the shell");
  assert(m.parsePath("/new")?.page === "new" && m.parsePath("/") === undefined && m.parsePath("/company/x/y/z") === undefined, "company UI: /new; anything else isn't a company path");
  assert([home, tasks, act, cht, trc, chan].every((l) => m.parsePath(m.companyPath(l))!.page === "company" && m.companyPath(m.parsePath(m.companyPath(l)) as typeof l) === m.companyPath(l)), "company UI: companyPath is parsePath's inverse");
  const MS = (o: Record<string, unknown>) => ({ status: "open", title: "x", ...o }) as import("../web/app/company-model.js").CoBead & { parent?: string; type?: string };
  const tree = [
    MS({ id: "m1", parent: "E", type: "epic", title: "Launch" }),
    MS({ id: "m1.1", parent: "m1", status: "closed" }),
    MS({ id: "m1.2", parent: "m1" }),
    MS({ id: "m1.2.1", parent: "m1.2", status: "closed" }),
    MS({ id: "m2", parent: "E", type: "epic", title: "Docs", labels: ["goal"] }),
    MS({ id: "loose", parent: "E" }),
  ];
  const mss = m.milestones(tree, "E");
  assert(mss.length === 3 && mss.find((x) => x.id === "m1")!.done === 2 && mss.find((x) => x.id === "m1")!.total === 3, "company UI: milestone = epic under the company epic; done/total over the WHOLE subtree");
  assert(mss.find((x) => x.id === "m2")!.total === 0 && mss[mss.length - 1].id === undefined && mss[mss.length - 1].title === "No milestone", "company UI: an empty milestone is 0/0; loose beads land in a final 'No milestone' row");
  assert(m.milestoneOf(tree[3], new Map(tree.map((t) => [t.id, t])), "E")?.id === "m1" && m.milestoneOf(tree[5], new Map(tree.map((t) => [t.id, t])), "E") === undefined, "company UI: milestoneOf walks up to the nearest milestone");
  assert(m.workBeads(tree, "E").every((t) => t.id !== "m1" && t.id !== "m2"), "company UI: Work lists beads, not the milestones themselves");
  const pr = m.prUrls(
    { externalRef: "https://github.com/a/b/pull/12", description: "see https://github.com/a/b/pull/12/files and https://github.com/c/d/pull/3." },
    [{ text: "follow-up: https://github.com/c/d/pull/4" }, { text: "no link" }],
  );
  assert(pr.join() === "https://github.com/a/b/pull/12,https://github.com/c/d/pull/3,https://github.com/c/d/pull/4", "company UI: linked PRs = external_ref, then description + comment PR URLs, normalised and deduped");
  assert(m.prUrls({ externalRef: "gh-9", description: "https://github.com/a/b/issues/1" }).length === 0, "company UI: non-PR refs and issue links aren't PRs");
  const now0 = Date.parse("2026-10-05T12:00:00Z");
  assert(m.shortAge(now0 - 3 * 86_400_000, now0) === "3d" && m.shortAge(now0 - 2 * 3_600_000, now0) === "2h" && m.shortAge(now0 - 30_000, now0) === "now" && m.shortAge(NaN, now0) === "", "company UI: short row ages");
  assert(m.rowMeta({ createdAt: "2026-10-02T12:00:00Z", createdBy: "evals", assignee: "aleks" }, now0).text === "from evals · 3d", "company UI: a row says who filed it (when that isn't its holder) and how old it is");
  assert(m.rowMeta({ createdAt: "2026-10-05T10:00:00Z", createdBy: "beta", assignee: "beta" }, now0).text === "2h", "company UI: an agent's own bead shows just its age");
  // setup failures: retry ONLY what failed; a gone folder isn't retried
  const su = m.setupFrom({ failed: [{ name: "a", error: "x" }, { name: "g", error: "g's folder /tmp/g no longer exists", gone: true }], kickoffError: "kickoff post: boom" })!;
  assert(m.setupFrom({ failed: [] }) === undefined && su.failed.length === 2 && !!su.kickoff && !su.card, "setup: nothing failed → no banner; otherwise the failed steps + members");
  const plan = m.retryPlan(su);
  assert(plan.names.join() === "a" && plan.kickoff && !plan.card, "setup: retry = the failed (not gone) members + the failed steps only");
  const after = m.mergeRetry(su, plan, { failed: [] });
  assert(after!.failed.map((f) => f.name).join() === "g" && !after!.kickoff, "setup: a successful retry clears what it redid; the gone member stays (it needs 'remove')");
  const still = m.mergeRetry(su, plan, { failed: [{ name: "a", error: "again" }], kickoffError: "kickoff post: boom2" });
  assert(still!.failed.find((f) => f.name === "a")!.error === "again" && still!.kickoff === "kickoff post: boom2", "setup: a failing retry keeps its NEW error");
  assert(m.mergeRetry(after, m.retryPlan(after), {}) !== undefined && m.mergeRetry({ failed: [] }, { names: [], card: false, kickoff: false }, {}) === undefined, "setup: an empty state clears the banner");
  console.log("✓ company model (client)");
}

// ── company routes over a FAKE service (no bd, no mesh) ──────────────────────────────────────────
{
  const { HttpError } = await import("../src/company-service.ts");
  const calls: unknown[][] = [];
  const fake = {
    companies: async () => [{ slug: "t", onYou: 0 }],
    create: async (input: unknown) => (calls.push(["create", input]), { slug: "t", epic: "e1", invited: ["A"], failed: [] }),
    page: async (slug: string) => {
      if (slug === "nope") throw new HttpError(404, 'no company "nope"');
      return { company: { slug } };
    },
    comments: async (slug: string) => (calls.push(["comments", slug]), { comments: { "e1.1": [{ author: "A", text: "hi", createdAt: "2026-10-05T00:00:00Z" }] } }),
    op: async (slug: string, body: unknown) => (calls.push(["op", slug, body]), { ok: true }),
  };
  const cport = await freePort();
  const cserver = await startWebServer({ ...deps, port: cport, clientRoot: root, company: fake as never });
  const cbase = `http://127.0.0.1:${cport}`;
  const H = { Origin: cbase, "content-type": "application/json" };
  const list = (await fetch(`${cbase}/api/companies`, { headers: H }).then((r) => r.json())) as { companies: Array<{ slug: string }> };
  assert(list.companies[0].slug === "t", "company route: GET /api/companies lists");
  const made = (await fetch(`${cbase}/api/companies`, { method: "POST", headers: H, body: JSON.stringify({ name: " T ", slug: "t", members: [" A ", "B"], lead: "A" }) }).then((r) => r.json())) as { epic: string };
  const input = calls.find((x) => x[0] === "create")![1] as { name: string; members: string[]; lead: string };
  assert(made.epic === "e1" && input.name === "T" && input.members.join() === "A,B" && input.lead === "A", "company route: POST /api/companies trims and passes the lead");
  const junk = await fetch(`${cbase}/api/companies`, { method: "POST", headers: H, body: JSON.stringify({ name: "T", slug: "t", members: [{ name: "A" }], lead: "A" }) });
  assert(junk.status === 400, "company route: members that aren't names are refused, not coerced");
  const nf = await fetch(`${cbase}/api/company/nope`, { headers: H });
  assert(nf.status === 404 && /no company "nope"/.test(((await nf.json()) as { error: string }).error), "company route: an unknown slug is a 404 in words");
  assert((await fetch(`${cbase}/api/company/Bad%20Slug`, { headers: H })).status === 400, "company route: a non-slug is refused before the service runs");
  await fetch(`${cbase}/api/company/t`, { method: "POST", headers: H, body: JSON.stringify({ op: "issue-create", title: "x", assignee: "B" }) });
  assert(calls.some((x) => x[0] === "op" && x[1] === "t"), "company route: POST /api/company/<slug> reaches the op");
  const cm = (await fetch(`${cbase}/api/company/t/comments`, { headers: H }).then((r) => r.json())) as { comments: Record<string, Array<{ text: string }>> };
  assert(cm.comments["e1.1"][0].text === "hi" && calls.some((x) => x[0] === "comments" && x[1] === "t"), "company route: GET /api/company/<slug>/comments returns the company's threads by bead id");
  assert((await fetch(`${cbase}/api/company/t/comments`, { method: "POST", headers: H, body: "{}" })).status === 405, "company route: comments is read-only");
  assert((await fetch(`${cbase}/api/company/Bad%20Slug/comments`, { headers: H })).status === 400, "company route: comments checks the slug too");
  assert((await fetch(`${cbase}/api/companies`, { method: "POST", headers: { ...H, Origin: "http://evil.example" }, body: "{}" })).status === 403, "company route: the exact-Origin check still guards the new routes");
  const shellRes = await fetch(`${cbase}/company/t`, { headers: { Origin: cbase } });
  assert(shellRes.status === 200 && (shellRes.headers.get("content-type") ?? "").includes("html"), "company route: /company/<slug> falls back to the SPA shell");
  const { readFileSync } = await import("node:fs");
  const realShell = readFileSync(new URL("../web/app/index.html", import.meta.url), "utf8");
  assert(realShell.includes('src="/app.js"') && !/src="\.\//.test(realShell), "company route: the real shell loads /app.js ABSOLUTELY (./app.js under /company/x would 404)");
  await cserver.close();
  // a fresh port: fetch's keep-alive pool still holds a socket to the closed server on cport (ECONNRESET)
  const pport = await freePort();
  const plain = await startWebServer({ ...deps, port: pport, clientRoot: root });
  const pbase = `http://127.0.0.1:${pport}`;
  assert((await fetch(`${pbase}/api/companies`, { headers: { ...H, Origin: pbase } })).status === 501, "company route: a server without the service answers 501, not an empty list");
  await plain.close();
  // a company slug may not hijack an existing channel (refused before any bd call)
  const { companyService } = await import("../src/company-service.ts");
  const never = async () => { throw new Error("must not be reached"); };
  const svc = companyService({ operator: "aleks", rows: never as never, dm: never, post: never, seedChannel: never, invite: never as never, channels: () => ["team2027"] });
  for (const slug of ["general", "team2027"]) {
    let err: { status?: number; message?: string } | undefined;
    try { await svc.create({ name: "X", slug, members: ["a"], lead: "a" }); } catch (e) { err = e as typeof err; }
    assert(err?.status === 409 && /already a channel/.test(err.message ?? ""), `company: slug "${slug}" can't hijack an existing channel (409 in words)`);
  }
  // dotted agent names in client-routed paths must get the shell, not a JSON 404
  const sport = await freePort();
  const sserver = await startWebServer({ ...deps, port: sport, clientRoot: root });
  const dotted = await fetch(`http://127.0.0.1:${sport}/company/x/my.agent/dialog`, { headers: { Origin: `http://127.0.0.1:${sport}` } });
  const asset = await fetch(`http://127.0.0.1:${sport}/missing.js`, { headers: { Origin: `http://127.0.0.1:${sport}` } });
  assert(dotted.status === 200 && (dotted.headers.get("content-type") ?? "").includes("html"), "company route: /company/x/my.agent/dialog (a dotted agent) serves the shell on reload");
  assert(asset.status === 404, "a missing ASSET still 404s (the extension rule holds outside /company and /new)");
  const badPr = await fetch(`http://127.0.0.1:${sport}/api/pr-info?url=${encodeURIComponent("https://evil.example/x")}`, { headers: { Origin: `http://127.0.0.1:${sport}` } });
  assert(badPr.status === 400, "/api/pr-info only takes GitHub pull-request URLs (not a generic fetcher)");
  await sserver.close();
  console.log("✓ company routes");
}

/* ── the Office view embeds the space's agent-office: /api/office + the real shell ────────────────── */
{
  const real = fileURLToPath(new URL("../web/app/", import.meta.url));
  const oport = await freePort();
  let embed: import("../src/office-link.ts").OfficeEmbed = { space: "s", connected: false, command: "paw office connect --space s --url <agent-office url> --join-key <joinKey> --owner-key <ownerKey>" };
  const oserver = await startWebServer({ ...deps, port: oport, clientRoot: real, office: () => embed });
  const ob = `http://127.0.0.1:${oport}`;
  const get = (p: string, origin = ob) => fetch(`${ob}${p}`, { headers: { Origin: origin } });
  const shellHtml = await (await get("/?at=office")).text();
  assert(shellHtml.includes('id="office"') && shellHtml.includes('id="officeRow"'), "office: /?at=office serves the shell with the #office pane and its sidebar row");
  const app = await (await get("/app.js")).text();
  assert(app.includes('q.get("at") === "office"') && app.includes('api("/api/office")') && app.includes("<iframe"), "office: ?at=office routes to the view, which embeds the viewer from /api/office");
  const none = (await (await get("/api/office")).json()) as { connected: boolean; command: string };
  assert(none.connected === false && /paw office connect --space s/.test(none.command), "office: no link → connected:false with the exact connect command");
  embed = { space: "s", connected: true, office: "abcdefghijkm", url: "http://127.0.0.1:9", src: "http://127.0.0.1:9/o/abcdefghijkm#k=x", readOnly: false };
  const linked = (await (await get("/api/office")).json()) as { connected: boolean; src: string };
  assert(linked.connected === true && linked.src.endsWith("#k=x"), "office: a link → the viewer src");
  assert((await get("/api/office", "http://evil.example")).status === 403, "office: the viewer key is never served cross-origin");
  await oserver.close();
  const plain = await startWebServer({ ...deps, port: await freePort(), clientRoot: real });
  assert((await fetch(`http://127.0.0.1:${plain.port}/api/office`, { headers: { Origin: `http://127.0.0.1:${plain.port}` } })).status === 501, "office: a server without the link reader answers 501");
  await plain.close();
  console.log("✓ office embed");
}

/* ── manager reconnect backoff (src/web.ts Backoff) ───────────────────────────────────────────────── */
{
  const { Backoff } = await import("../src/web.ts");
  const b = new Backoff(10_000, 300_000);
  assert(b.ready(0), "backoff: ready before any failure");
  const waits = [1, 2, 3, 4, 5, 6, 7].map(() => b.failed(0));
  assert(waits.join() === "10000,20000,40000,80000,160000,300000,300000", `backoff: 10s doubling, capped at 5min (${waits.join()})`);
  assert(!b.ready(299_999) && b.ready(300_000), "backoff: not ready until the wait has elapsed");
  b.succeeded();
  assert(b.ready(0) && b.failed(0) === 10_000, "backoff: a success resets it to the base interval");
  console.log("✓ reconnect backoff");
}

/* ── roster read retries once (src/web.ts retryOnce) ──────────────────────────────────────────────── */
{
  const { retryOnce } = await import("../src/web.ts");
  const log: string[] = [];
  const flaky = (fails: number) => {
    let n = 0;
    return async (): Promise<string> => {
      log.push(`try${++n}`);
      if (n <= fails) throw new Error(`deadline-exceeded #${n}`);
      return "rows";
    };
  };
  const reset = async (): Promise<void> => void log.push("reset");
  assert((await retryOnce(flaky(0), reset)) === "rows" && log.join() === "try1", `retryOnce: a first success neither resets nor retries (${log.join()})`);
  log.length = 0;
  assert((await retryOnce(flaky(1), reset)) === "rows" && log.join() === "try1,reset,try2", `retryOnce: one blip resets the handle and the retry's rows win (${log.join()})`);
  log.length = 0;
  const err = await retryOnce(flaky(2), reset).then(() => undefined, (e: Error) => e.message);
  assert(err === "deadline-exceeded #2" && log.join() === "try1,reset,try2", `retryOnce: two failures surface the second error, no third try (${err}; ${log.join()})`);
  console.log("✓ roster retry once");
}

/* ── incremental DM reconcile (src/feed.ts DmWindow) ──────────────────────────────────────────────── */
{
  const { DmWindow, conversationEntries, dmRow } = await import("../src/feed.ts");
  const stream: Array<Record<string, unknown>> = [];
  let n = 0;
  const push = (k: number): void => {
    for (let i = 0; i < k; i++, n++) {
      const mine = n % 3 === 0;
      stream.push(
        mine
          ? { id: `d${n}`, from: { id: n % 2 ? ME : "local.devweb", name: n % 2 ? "you" : "dev-web" }, to: n % 2 ? "local.devweb" : ME, ts: 1000 + n, parts: parts(`m${n}`) }
          : { id: `d${n}`, from: { id: "local.voice", name: "voice" }, to: "local.via", ts: 1000 + n, parts: parts(`x${n}`) },
      );
    }
  };
  const asked: number[] = [];
  // cotal's contract: the NEWEST `limit` rows, oldest-first.
  const read = async (limit: number) => {
    asked.push(limit);
    return stream.slice(-limit) as never[];
  };
  const CAP = 200;
  const win = new DmWindow(read, ME, CAP, 8);
  const full = () => conversationEntries((stream.slice(-CAP) as never[]).map((m) => dmRow(m, ME)), ME, "webcheck", { withSent: true });
  const same = (label: string): void => {
    const got = conversationEntries(win.all(), ME, "webcheck", { withSent: true });
    assert(JSON.stringify(got) === JSON.stringify(full()) && win.all().map((r) => r.id).join() === stream.slice(-CAP).map((m) => m.id).join(), `DmWindow: ${label} — identical to a full read`);
  };
  push(150);
  await win.refresh();
  assert(asked.join() === "200", "DmWindow: the first refresh is the full read (cap)");
  same("first load");
  asked.length = 0;
  push(3);
  assert((await win.refresh()) === 3 && asked.join() === "8", "DmWindow: a few new DMs cost ONE small page, not the whole history");
  same("3 new");
  asked.length = 0;
  assert((await win.refresh()) === 0 && asked.join() === "8", "DmWindow: nothing new → one small page, zero rows");
  asked.length = 0;
  push(50);
  await win.refresh();
  assert(asked.join() === "8,32,128", "DmWindow: a burst bigger than the page widens ×4 until it overlaps what is held");
  same("a 50-DM burst, trimmed to the cap");
  asked.length = 0;
  push(400);
  await win.refresh();
  assert(asked.at(-1) === CAP, "DmWindow: a gap wider than the cap falls back to the full read");
  same("a gap wider than the cap");
  stream.length = 0;
  push(5);
  await win.refresh();
  same("a stream that was reset (short page = its whole content)");
  stream.push({ from: { id: "local.devweb", name: "dev-web" }, to: ME, ts: 9e9, parts: parts("no id") });
  let threw = "";
  try {
    await win.refresh();
  } catch (e) {
    threw = (e as Error).message;
  }
  assert(/has no id/.test(threw), "DmWindow: a row without an id fails loud — never guessed into place");

  // And through Conversation: the second reconcile asks for a small page, not FETCH_CAP.
  const limits: number[] = [];
  const hist = [{ id: "h1", from: { id: "local.devweb", name: "dev-web" }, to: ME, ts: 100, parts: parts("on it") }];
  const inc = new Conversation({ ...(fakeEp() as object), dmHistory: async (o: { limit: number }) => (limits.push(o.limit), hist.slice(-o.limit)) } as never);
  await inc.reconcile();
  hist.push({ id: "h2", from: { id: ME, name: "you" }, to: "local.devweb", ts: 200, parts: parts("thanks") });
  await inc.reconcile();
  const es = inc.entries();
  assert(limits[0] === 10_000 && limits[1] === 64, `Conversation.reconcile reads the backlog once, then incrementally (limits ${limits.join()})`);
  assert(es.length === 2 && es[1].dir === "out" && es[1].to === "dev-web", "Conversation: the incremental reconcile picks up the new DM, recipient named");
  console.log("✓ incremental DM reconcile");
}

/* ── idle parking: loops run only while a browser is connected (src/feed.ts pausableLoop) ────────── */
{
  const { pausableLoop } = await import("../src/feed.ts");
  let ticks = 0;
  let release: () => void = () => {};
  const loop = pausableLoop(
    () => {
      ticks++;
      return new Promise<void>((r) => (release = r));
    },
    40,
    () => {},
  );
  await settle(100);
  assert(ticks === 0 && !loop.active(), "a pausable loop is created PARKED — nothing ticks until resume()");
  loop.resume();
  assert(ticks === 1 && loop.active(), "resume() ticks IMMEDIATELY (the first client gets a fresh read, not one up to a tick old)");
  await settle(100);
  assert(ticks === 1, "a tick still in flight is never started twice (the re-entrancy guard holds)");
  const joined = loop.runNow();
  release();
  await joined;
  assert(ticks === 1, "runNow() during a tick joins it rather than starting a second");
  loop.pause();
  const before = ticks;
  await settle(150);
  assert(ticks === before && !loop.active(), "pause() stops the interval");
  const now = loop.runNow();
  release();
  await now;
  assert(ticks === before + 1 && !loop.active(), "runNow() while parked runs one tick and stays parked");
  loop.resume();
  loop.resume();
  release();
  await settle(10);
  loop.pause();
  release();
  assert(ticks === before + 2, "a second resume() while active is a no-op (no extra immediate tick)");

  // The server reports the socket count on every change — that is what parks/wakes `paw web`'s loops.
  const counts: number[] = [];
  let freshened = 0;
  const gport = await freePort();
  const gserver = await startWebServer({ ...deps, port: gport, clientRoot: root, onClients: (n) => counts.push(n), freshen: async () => void freshened++ });
  const open = async (): Promise<Socket> => {
    const s = connect(gport, "127.0.0.1");
    await new Promise<void>((r, j) => {
      s.once("connect", () => r());
      s.once("error", j);
    });
    s.write(
      `GET /ws HTTP/1.1\r\nHost: 127.0.0.1:${gport}\r\nOrigin: http://127.0.0.1:${gport}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
        `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n`,
    );
    await settle(80);
    return s;
  };
  assert(gserver.clientCount() === 0 && counts.length === 0, "no socket → count 0, and nothing reported yet");
  const a = await open();
  const b = await open();
  assert(gserver.clientCount() === 2 && counts.join() === "1,2", "each connect is reported (1, then 2)");
  a.destroy();
  await settle();
  assert(counts.join() === "1,2,1", `a disconnect is reported (${counts.join()})`);
  b.end();
  await settle();
  assert(gserver.clientCount() === 0 && counts.at(-1) === 0, "the LAST socket leaving reports 0 — the daemon parks its loops");
  await fetch(`http://127.0.0.1:${gport}/api/inbox`, { headers: { Origin: `http://127.0.0.1:${gport}` } });
  assert(freshened === 1, "/api/inbox awaits freshen() first (a parked daemon re-reads a stale conversation for a poll-only reader)");
  await gserver.close();
  console.log("✓ idle parking");
}

// ---- the phone's beads feed (src/beads-feed.ts + web/app/m-model.js) ----
{
  const { buildFeed, beadCard, askVerb, BEAD_ID, FEED_CAP } = await import("../src/beads-feed.ts");
  const { parseTasks } = await import("../src/tasks.ts");
  const MM = await import("../web/app/m-model.js");
  const NOW = Date.parse("2026-12-17T12:00:00Z");
  const h = (n: number): string => new Date(NOW - n * 3_600_000).toISOString();
  const bead = (id: string, o: Record<string, unknown>) => ({ id, title: `title ${id}`, status: "open", priority: 2, issue_type: "task", created_by: "qa", created_at: h(200), updated_at: h(100), ...o });
  const blocks = (on: string) => ({ dependencies: [{ issue_id: "x", depends_on_id: on, type: "blocks" }] });
  const tasks = parseTasks(
    JSON.stringify([
      bead("b-mine", { assignee: "aleks", updated_at: h(5) }),
      bead("b-old-commented", { assignee: "aleks", updated_at: h(50), comment_count: 2 }),
      bead("b-new-uncommented", { assignee: "aleks", updated_at: h(3) }),
      bead("b-decide", { title: "Decide: ship it or not", assignee: "canary", status: "in_progress", updated_at: h(30) }),
      bead("b-decision-type", { title: "Which queue wins", issue_type: "decision", assignee: "canary", updated_at: h(31) }),
      bead("b-blocked", { assignee: "infra", status: "blocked", updated_at: h(40) }),
      bead("b-blocked-on-agent", { assignee: "infra", status: "blocked", updated_at: h(6), ...blocks("b-work") }),
      bead("b-waits-on-ask", { assignee: "emulate", status: "blocked", updated_at: h(7), ...blocks("b-mine") }),
      bead("b-work", { assignee: "ux", status: "in_progress", updated_at: h(2) }),
      bead("b-stale-work", { assignee: "ux", status: "in_progress", updated_at: h(100) }),
      bead("b-open-other", { assignee: "qa", updated_at: h(1) }),
      bead("b-deferred", { assignee: "aleks", status: "deferred", updated_at: h(1) }),
      bead("b-done-recent", { assignee: "qa", status: "closed", closed_at: h(2), updated_at: h(2) }),
      bead("b-done-earlier", { assignee: "qa", status: "closed", closed_at: h(9), updated_at: h(1) }),
      bead("b-count-only", { assignee: "aleks", updated_at: h(60), comment_count: 5 }),
      bead("b-stale-ask", { title: "Decide: an old question", assignee: "aleks", updated_at: h(24 * 8) }),
      bead("b-waits-on-stale", { assignee: "emulate", status: "blocked", updated_at: h(9), ...blocks("b-stale-ask") }),
      bead("b-done-old", { assignee: "qa", status: "closed", closed_at: h(24 * 8), updated_at: h(24 * 8) }),
    ]),
  );
  const comments = new Map([
    [
      "b-old-commented",
      [
        { author: "evals-intern", text: "first", createdAt: h(4) },
        { author: "qa", text: "qa 12-17: second, newest", createdAt: h(1) },
      ],
    ],
    [
      // A clock-skewed writer: bd's order (oldest first) puts the NEWEST comment in the middle.
      "b-mine",
      [
        { author: "qa", text: "older", createdAt: h(8) },
        { author: "canary", text: "skewed newest", createdAt: h(6) },
        { author: "ux", text: "middle", createdAt: h(7) },
      ],
    ],
    ["b-count-only", [{ author: "qa", text: "one of five", createdAt: h(61) }]],
  ]);
  const feed = buildFeed(tasks, comments, "aleks", { now: NOW, workspace: "~/.beads" });
  const ids = (rows: Array<{ id: string }>): string => rows.map((r) => r.id).join(",");
  const needs = new Set(feed.needsYou.map((r) => r.id));

  assert(feed.needsYou[0]?.id === "b-old-commented", `activity sort: an older updated_at with a newer comment sorts first (got ${ids(feed.needsYou)})`);
  assert(feed.needsYou[0]?.activityAt === h(1), "activityAt = the newest comment when it beats updated_at");
  assert(ids(feed.needsYou).indexOf("b-new-uncommented") < ids(feed.needsYou).indexOf("b-mine"), "activity sort holds for plain updated_at too");
  assert(needs.has("b-mine") && needs.has("b-new-uncommented"), "needs you: assigned to the operator");
  assert(needs.has("b-decide") && feed.needsYou.find((r) => r.id === "b-decide")?.verb === "Decide", "needs you: a 'Decide:' title, verb carried");
  assert(needs.has("b-blocked"), "needs you: blocked with nothing in bd in its way (a person blocks it)");
  assert(!needs.has("b-blocked-on-agent"), "not needs you: blocked on another agent's open bead");
  assert(needs.has("b-waits-on-ask") && feed.needsYou.find((r) => r.id === "b-waits-on-ask")?.waitsOnYou?.[0] === "b-mine", "needs you: waits on the operator's own open ask (named)");
  assert(!needs.has("b-deferred") && !needs.has("b-open-other") && !needs.has("b-done-recent"), "not needs you: deferred, someone else's open bead, closed");
  assert(feed.needsYou.find((r) => r.id === "b-mine")?.verb === "Asks", "a plain ask reads 'Asks'");
  assert(!needs.has("b-stale-ask") && !feed.active.some((r) => r.id === "b-stale-ask"), "not needs you: an ask with no activity in 7 days stays off the phone");
  assert(needs.has("b-waits-on-stale"), "needs you: a fresh bead waiting on a stale open ask still counts");
  assert(ids(feed.active) === "b-work,b-blocked-on-agent", `active: in progress / blocked within 72h, by activity (got ${ids(feed.active)})`);
  assert(ids(feed.done) === "b-done-recent,b-done-earlier", `done: closed rows only within 7 days, newest close first (got ${ids(feed.done)})`);
  assert(needs.has("b-decision-type") && feed.needsYou.find((r) => r.id === "b-decision-type")?.verb === "Decide", "needs you: a bead of type decision, read as 'Decide'");
  assert(feed.needsYou.find((r) => r.id === "b-mine")?.latest?.text === "skewed newest", "row latest = the newest comment by TIME, not bd's last");
  assert(feed.needsYou.find((r) => r.id === "b-count-only")?.commentCount === 5, "commentCount: bd's count when the export thread is shorter");
  assert(feed.needsYouTotal === feed.needsYou.length && feed.total === tasks.length && feed.workspace === "~/.beads" && feed.me === "aleks", "totals, workspace and me ride along");
  {
    const r = feed.needsYou[0];
    const keys = ["id", "title", "status", "priority", "type", "assignee", "createdBy", "activityAt", "commentCount", "latest"] as const;
    assert(keys.every((k) => r[k] !== undefined), `row fields present (${keys.filter((k) => r[k] === undefined).join(",") || "all"})`);
    assert(r.latest?.by === "qa" && r.latest.text.startsWith("qa 12-17") && r.commentCount === 2, "row latest = the newest comment, count from the thread");
  }
  {
    let threw = false;
    try {
      buildFeed(tasks, comments, "", { now: NOW, workspace: "x" });
    } catch {
      threw = true;
    }
    assert(threw, "buildFeed with no operator name throws (never guesses who 'you' is)");
  }
  assert(askVerb("Approve: 4 more runs").verb === "Approve" && askVerb("Approve: 4 more runs").rest === "4 more runs" && askVerb("Decidedly not").verb === "Asks", "askVerb: Decide/Approve prefixes only, whole word");
  assert(BEAD_ID.test("beads-55ibv.2") && !BEAD_ID.test("--json") && !BEAD_ID.test("a/b") && !BEAD_ID.test(""), "BEAD_ID: a bead id, never a flag or a path");

  // The card: EVERY comment, ascending — bd's order can't be trusted to be time order.
  const thread = Array.from({ length: 8 }, (_, i) => ({ author: i % 2 ? "qa" : "canary", text: `c${i}`, createdAt: h(20 - i) }));
  const shuffled = [thread[3], thread[0], thread[7], thread[1], thread[5], thread[2], thread[6], thread[4]];
  const shown = JSON.stringify([
    {
      ...bead("beads-55ibv.2", { assignee: "canary", status: "in_progress", description: "the proposal", labels: ["cf:x", "company:2027"], external_ref: "https://github.com/a/b/pull/1" }),
      dependencies: [
        { id: "beads-55ibv", title: "parent", status: "open", dependency_type: "parent-child" },
        { id: "beads-ubouq", title: "ask", status: "open", dependency_type: "blocks" },
      ],
    },
  ]);
  const card = beadCard(shown, shuffled);
  assert(card.comments.length === 8, `card: every comment (${card.comments.length}/8)`);
  assert(card.comments.map((c) => c.text).join(",") === "c0,c1,c2,c3,c4,c5,c6,c7", `card: comments ascending (got ${card.comments.map((c) => c.text).join(",")})`);
  assert(card.parent === "beads-55ibv" && card.deps.length === 1 && card.deps[0].id === "beads-ubouq" && card.deps[0].kind === "blocks", "card: parent split from the deps");
  assert(card.labels.join(",") === "company:2027" && card.externalRef === "https://github.com/a/b/pull/1" && card.description === "the proposal", "card: labels without cf:*, external ref, description");
  assert(card.activityAt === h(13), "card: activityAt = the newest comment");
  {
    let threw = false;
    try {
      beadCard(JSON.stringify([{ nope: 1 }]), []);
    } catch {
      threw = true;
    }
    assert(threw, "card: a bd show answer without a bead throws");
  }
  const msgs = MM.cardMessages(card);
  assert(msgs.length === 9 && msgs[0].sub === "filed the bead" && msgs[0].author === "qa" && msgs[8].text === "c7", "cardMessages: the description first, then every comment in order");

  // m-model: the feed's rows and what a row opened in place shows.
  assert(
    MM.ringOf({ status: "open", verb: "Asks" }) === "need" && MM.ringOf({ status: "in_progress", verb: "Decide" }) === "need" && MM.ringOf({ status: "in_progress" }) === "prog" && MM.ringOf({ status: "closed" }) === "done" && MM.ringOf({ status: "open" }) === "open",
    "ringOf: an ask is 'need' whatever its status, else in progress / done / open",
  );
  assert(MM.ringOf({ status: "blocked" }) === "block" && MM.ringOf({ status: "blocked", verb: "Asks" }) === "block", "ringOf: blocked keeps its own ring, on needs-you rows too");
  assert(
    MM.stateWord({ status: "in_progress", verb: "Asks" }) === "Needs you" && MM.stateWord({ status: "blocked", verb: "Asks" }) === "Blocked" && MM.stateWord({ status: "in_progress" }) === "In progress",
    "stateWord: the word says what the ring shows",
  );
  assert(
    MM.rowTitle({ verb: "Asks", title: "Swap the app" }) === "Swap the app" && MM.rowTitle({ verb: "Decide", title: "Which queue wins" }) === "Decide: Which queue wins" && MM.rowTitle({ verb: "Approve", title: "Approve prod run" }) === "Approve prod run" && MM.rowTitle({ title: "x" }) === "x",
    "rowTitle: the verb only where the title lacks it, never 'Asks'",
  );
  {
    const is = (got: string, want: string, what: string): void => assert(got === want, `excerpt: ${what} (got ${JSON.stringify(got)})`);
    is(MM.excerpt("One `line` with SOME_KEY_NAME."), "One `line` with SOME_KEY_NAME.", "a short line is itself");
    is(MM.excerpt("Needs:\n- **one** thing\n- two\n## Then\nthree"), "Needs: one thing two Then three", "lists, headings and bold run into one paragraph");
    is(MM.excerpt("Rename `src/**/*.ts` and compute 2**8"), "Rename `src/**/*.ts` and compute 2**8", "a glob in code and a lone ** are content, not emphasis");
    is(MM.excerpt("**Rename `src/**/*.ts`** now"), "Rename `src/**/*.ts` now", "bold around a glob in code loses only the bold");
    is(MM.excerpt(`${"a".repeat(60)} first. ${"word ".repeat(30)}`, 100), `${"a".repeat(60)} first.\u00a0…`, "cut at a sentence end in the second half");
    const words = MM.excerpt("Hi. " + "word ".repeat(40), 100);
    assert(words.length <= 102 && / word\u00a0…$/.test(words), `excerpt: else between words, not at an early full stop (got ${JSON.stringify(words)})`);
    is(MM.excerpt("run `one two three four`", 14), "run `one two`\u00a0…", "a cut inside code closes the code");
    is(MM.excerpt("x".repeat(300), 100), `${"x".repeat(100)}\u00a0…`, "one unbroken run is cut at max");
    is(MM.excerpt(undefined), "", "no text is empty");
  }
  {
    const tl = MM.timeline(card);
    assert(tl.items.map((m: { text: string }) => m.text).join(",") === "c5,c6,c7" && tl.earlier === 5, `timeline: the newest 3, oldest of them first, and how many came before (got ${JSON.stringify(tl)})`);
    const closed = MM.timeline({ ...card, comments: card.comments.slice(0, 1), closeReason: "shipped", closedAt: h(1) });
    assert(closed.items.map((m: { text: string }) => m.text).join(",") === "c0,shipped" && closed.earlier === 0, "timeline: the close reason is the last entry, the description never one");
    const row = { waitsOn: ["b-a", "b-b"], waitsOnYou: ["b-b"] };
    assert(JSON.stringify(MM.waitsFor(row).map((w: { id: string; yours: boolean }) => [w.id, w.yours])) === '[["b-a",false],["b-b",true]]', "waitsFor: the feed's ids before the card loads, your own asks marked");
    const deps = [{ id: "b-b", title: "ask", status: "open", kind: "blocks" }, { id: "b-c", status: "closed", kind: "blocks" }, { id: "b-d", status: "open", kind: "related" }];
    assert(JSON.stringify(MM.waitsFor(row, { ...card, deps })) === '[{"id":"b-b","title":"ask","yours":true}]', "waitsFor: from the card, only open blockers, with titles");
    assert(MM.waitsFor({}).length === 0, "waitsFor: a bead that waits on nothing");
  }

  // m-model: the seen-state and the segment badge.
  const seen = MM.baselineSeen(feed);
  assert(MM.beadsBadge(feed, seen) === 0, "badge: the first feed is the baseline (0 unseen)");
  const later = buildFeed(
    tasks,
    new Map([...comments, ["b-mine", [{ author: "emulate", text: "ping", createdAt: h(0.5) }]], ["b-work", [{ author: "ux", text: "progress", createdAt: h(0.4) }]]]),
    "aleks",
    { now: NOW, workspace: "~/.beads" },
  );
  assert(MM.beadsBadge(later, seen) === 1, `badge: counts only unseen NEEDS-YOU rows — a new comment on an active row does not (got ${MM.beadsBadge(later, seen)})`);
  const mine = later.needsYou.find((r: { id: string }) => r.id === "b-mine");
  assert(MM.isUnseen(mine, seen) && MM.unseenCount(mine, seen) === 1, "the commented ask is unseen with 1 new comment");
  const after = MM.markSeen(seen, mine);
  assert(MM.beadsBadge(later, after) === 0 && !MM.isUnseen(mine, after), "opening it marks it seen");
  assert(MM.beadsBadge(later, {}) === later.needsYou.length, "a row never seen is unseen");
  {
    // Past the cap: 250 needs-you rows, the feed carries the newest FEED_CAP. Closing one of them slides
    // #201 in — untouched, so it must not count as new (the phantom unseen badge).
    const many = Array.from({ length: 250 }, (_, i) => bead(`b-ask${String(i).padStart(3, "0")}`, { assignee: "aleks", updated_at: h(10 + i / 2) }));
    const big = buildFeed(parseTasks(JSON.stringify(many)), new Map(), "aleks", { now: NOW, workspace: "w" });
    assert(big.needsYou.length === FEED_CAP && big.needsYouTotal === 250, `cap: ${FEED_CAP} rows sent, the real total kept (${big.needsYou.length}/${big.needsYouTotal})`);
    const base = MM.baselineSeen(big);
    const closedOne = many.map((b, i) => (i === 0 ? { ...b, status: "closed", closed_at: h(0.1) } : b));
    const next = buildFeed(parseTasks(JSON.stringify(closedOne)), new Map(), "aleks", { now: NOW + 60_000, workspace: "w" });
    assert(next.needsYou.some((r: { id: string }) => r.id === "b-ask200") && MM.beadsBadge(next, base) === 0, `badge: a row sliding in past the cap with no new activity is not new (got ${MM.beadsBadge(next, base)})`);
    const touched = many.map((b, i) => (i === 230 ? { ...b, updated_at: new Date(NOW + 30_000).toISOString() } : b));
    const t2 = buildFeed(parseTasks(JSON.stringify(touched)), new Map(), "aleks", { now: NOW + 60_000, workspace: "w" });
    assert(MM.beadsBadge(t2, base) === 1 && MM.unseenCount(t2.needsYou[0], base) === 1, "badge: a never-sent row with NEW activity is new, with a red 1 (no comments)");
  }
  {
    // Marking seen from the card (fresher than the feed row) sticks; the feed row never moves it back.
    const row = later.needsYou.find((r: { id: string }) => r.id === "b-mine")!;
    const fromCard = MM.markSeen(seen, { id: row.id, activityAt: new Date(NOW + 30_000).toISOString(), commentCount: row.commentCount + 1 });
    const again = MM.markSeen(fromCard, { ...row, commentCount: 99 });
    assert(again.beads[row.id].at === fromCard.beads[row.id].at && again.beads[row.id].n === 99, "markSeen: never moves an entry back in time");
    const withComment = { ...row, activityAt: new Date(NOW + 30_000).toISOString(), commentCount: row.commentCount + 1 };
    assert(!MM.isUnseen(withComment, fromCard), "a comment read on the card is not unseen on the next feed");
  }
  {
    // pruneSeen: entries for beads off the feed go once `since` covers them; on-feed entries stay.
    const s0 = { since: h(10), beads: { gone: { at: h(20), n: 1 }, opened: { at: h(1), n: 2 }, "b-mine": { at: h(30), n: 0 } } };
    const p = MM.pruneSeen(s0, later);
    assert(!("gone" in p.beads) && "opened" in p.beads && "b-mine" in p.beads && p.since === s0.since, `pruneSeen: drops only covered off-feed entries (kept ${Object.keys(p.beads).join(",")})`);
    assert(MM.pruneSeen(p, later) === p, "pruneSeen: nothing to drop → the same object (no write)");
    const flood = { since: h(1000), beads: Object.fromEntries(Array.from({ length: MM.SEEN_KEEP + 5 }, (_, i) => [`x${i}`, { at: h(i), n: 0 }])) };
    const pf = MM.pruneSeen(flood, later);
    assert(Object.keys(pf.beads).length === MM.SEEN_KEEP && "x0" in pf.beads && !(`x${MM.SEEN_KEEP + 4}` in pf.beads), "pruneSeen: past SEEN_KEEP off-feed entries, the oldest go");
  }
  assert(MM.ago(new Date(NOW - 10_000).toISOString(), NOW) === "just now" && MM.ago(h(3), NOW) === "3h ago", "ago: 'just now', never 'now ago'");
  {
    let msg = "";
    try {
      buildFeed(parseTasks(JSON.stringify([bead("b-bad-time", { updated_at: "yesterday-ish" })])), new Map(), "aleks", { now: NOW, workspace: "w" });
    } catch (e) {
      msg = (e as Error).message;
    }
    assert(/b-bad-time.*unreadable time/.test(msg), `an unparseable updated_at throws naming the bead (got "${msg}")`);
  }
  assert(MM.relTime(h(0.4), NOW) === "24m" && MM.relTime(h(3), NOW) === "3h" && MM.relTime(h(50), NOW) === "2d" && MM.relTime(new Date(NOW).toISOString(), NOW) === "now", "relTime: m / h / d / now");
  assert(MM.shortId("beads-55ibv.2") === "55ibv.2" && MM.agentLabel("beads-ptzn5", "beads-") === "ptzn5" && MM.agentLabel("evals-intern", "beads-") === "evals-intern", "short ids; a hired agent named after its bead reads short");
  assert(MM.stripAuthor("qa", "qa 12-17: done") === "done" && MM.stripAuthor("qa", "qa: done") === "done" && MM.stripAuthor("qa", "quality: x") === "quality: x", "stripAuthor drops only the author's own signature");
  assert(MM.agentOf({ verb: "Asks", assignee: "aleks", createdBy: "qa" }, "aleks") === "qa" && MM.agentOf({ verb: "Decide", assignee: "canary", createdBy: "qa" }, "aleks") === "canary" && MM.agentOf({ assignee: "ux", createdBy: "qa" }, "aleks") === "ux", "agentOf: an ask names who asks; work names its assignee");
  assert(MM.doneToday({ done: [{ closedAt: new Date(NOW - 60_000).toISOString() }, { closedAt: h(48) }] }, NOW).length === 1, "doneToday: only today's");
  console.log("✓ beads feed");
}

await server.close();
assert((await fetch(`${base}/api/status`, { headers: ORIGIN }).then(() => false).catch(() => true)) === true, "close() actually stops answering");

if (failures > 0) {
  console.error(`\n${failures} paw web check(s) failed`);
  process.exit(1);
}
console.log("\nall paw web checks passed 🐾");


// ── channels as agent folders (web/app/channels.js) ──────────────────────────────────────────────
{
  const { channelMembersFor, sortMembers, toggleOpen, loadOpen, GENERAL } = await import("../web/app/channels.js");
  const rows = [{ name: "research", mesh: "idle" }, { name: "aws", mesh: "offline" }, { name: "paw-folder", mesh: "working" }];
  const members = { team2027: ["research", "aleks", "aws"], quiet: [] };
  const g = channelMembersFor(GENERAL, members, rows);
  assert(g.length === 3 && g.every((m) => m.agent), "#general lists the whole roster as agents (every paw persona subscribes to it)");
  const t = channelMembersFor("team2027", members, rows);
  assert(t.length === 3, "another channel lists exactly the authors seen there");
  assert(t.find((m) => m.name === "aleks")?.agent === false, "a non-roster author (a human) is shown but not as an agent");
  assert(t.find((m) => m.name === "research")?.live === true && t.find((m) => m.name === "aws")?.live === false, "liveness comes from the roster row");
  assert(channelMembersFor("quiet", members, rows).length === 0, "a channel with no traffic has no members — an absence, not a claim");
  assert(channelMembersFor("unknown", undefined, rows).length === 0, "no members map at all → empty, never a throw");
  const sorted = sortMembers(t).map((m) => m.name);
  assert(sorted.join(",") === "research,aws,aleks", "live agents, then offline agents, then non-agents; alphabetical within");
  let open: Record<string, true> = {};
  open = toggleOpen(open, "team2027");
  assert(open.team2027 === true, "toggle opens");
  open = toggleOpen(open, "team2027");
  assert(open.team2027 === undefined, "toggle again closes (key removed, not set false)");
  // corrupt storage reads as nothing open
  globalThis.localStorage = { getItem: () => "not json", setItem: () => {} } as unknown as Storage;
  assert(Object.keys(loadOpen("paw")).length === 0, "a corrupt open-state value reads as nothing open");
  globalThis.localStorage = { getItem: () => JSON.stringify(["a"]), setItem: () => {} } as unknown as Storage;
  assert(Object.keys(loadOpen("paw")).length === 0, "an array where an object is expected reads as nothing open");
  console.log("✓ channels as agent folders");
}


// ── search (src/search.ts) ────────────────────────────────────────────────────────────────────────
{
  const { snippet, searchEntries, recordText } = await import("../src/search.ts");
  assert(snippet("the quick brown fox jumps over the lazy dog", "brown", 20).includes("brown"), "snippet keeps the match whole");
  assert(snippet("aaaa PELICAN bbbb", "pelican").includes("PELICAN"), "snippet matches case-insensitively and returns original casing");
  assert(snippet("x".repeat(500), "nomatch", 40) === "x".repeat(40) + "…", "no match → the head of the text, cut and marked, never empty");
  assert(snippet("a\n\n  b   c", "b") === "a b c", "whitespace is flattened for a one-line snippet");
  const entries: import("../src/feed.ts").Entry[] = [
    { from: "research", text: "deploy is green", ts: 1, dir: "in" },
    { from: "you", to: "queue", text: "please redeploy v119", ts: 2, dir: "out" },
    { from: "harbor", text: "nothing here", ts: 3, dir: "in" },
  ];
  const hits = searchEntries(entries, "deploy");
  assert(hits.length === 2, "two messages mention deploy");
  assert(hits[0].ts === 2 && hits[0].target === "queue", "an OUTGOING hit opens the agent it went TO, newest first");
  assert(hits[1].target === "research", "an incoming hit opens the agent it came from");
  assert(searchEntries(entries, "").length === 0, "an empty query matches nothing, never everything");
  const rec = { type: "assistant", timestamp: "2026-09-01T00:00:00Z", message: { role: "assistant", content: [{ type: "text", text: "sent PELICAN" }, { type: "tool_use", name: "Bash", input: { cmd: "PELICAN" } }] } };
  const rt = recordText(rec);
  assert(rt.role === "assistant" && rt.text === "sent PELICAN" && rt.ts === Date.parse("2026-09-01T00:00:00Z"), "recordText takes only the TEXT blocks, with role and ts");
  assert(recordText({ type: "user", message: { role: "user", content: "hello" } }).text === "hello", "a string content is text");
  assert(recordText({ type: "system" }).text === "" && recordText(null).text === "", "meta/invalid records yield no text");
  console.log("✓ search helpers");
}


// ── channel unread (web/app/channels.js + Channels.activity) ─────────────────────────────────────
{
  const { loadSeen, markSeen, channelUnread } = await import("../web/app/channels.js");
  let seen: Record<string, number> = {};
  seen = markSeen(seen, "team2027", 100);
  assert(seen.team2027 === 100, "markSeen records the stamp");
  assert(markSeen(seen, "team2027", 50) === seen, "a stale (older) stamp never moves seen backwards");
  assert(markSeen(seen, "team2027", NaN) === seen, "a non-number stamp is ignored");
  assert(channelUnread({ team2027: { latest: 120, unread: 3 } }, "team2027") === 3, "the server's count is what renders");
  assert(channelUnread({}, "quiet") === 0 && channelUnread(undefined, "quiet") === 0, "unknown to the server → 0, never lit");
  globalThis.localStorage = { getItem: () => JSON.stringify({ a: 5, b: "x", c: null }), setItem: () => {} } as unknown as Storage;
  const l = loadSeen("paw");
  assert(l.a === 5 && !("b" in l) && !("c" in l), "loadSeen keeps only finite numbers");
  globalThis.localStorage = { getItem: () => "[]", setItem: () => {} } as unknown as Storage;
  assert(Object.keys(loadSeen("paw")).length === 0, "an array reads as nothing seen");
  const { Channels } = await import("../src/web.ts");
  const c = new Channels();
  c.noteStamps("x", [10, 20, 30, 20]);
  c.noteStamps("x", [40]);
  const act = c.activity({ x: 20 });
  assert(act.x.latest === 40 && act.x.unread === 2, "activity counts stamps strictly after seen (30, 40) and reports the newest");
  assert(c.activity({}).x.unread === 4, "never looked → everything counts");
  assert(c.activity({ x: 40 }).x.unread === 0, "looked at the newest → nothing unread");
  console.log("✓ channel unread");
}

/* ── the Village view: folder-tree build + segments + cross-repo (client, web/app/village.js) ──── */
{
  const { segmentsFor, buildTree, crossRepo, placement, stationLabel } = await import("../web/app/village.js");
  assert(JSON.stringify(segmentsFor({ name: "x", folder: "/Users/aleks/Github/team2027/evals" })) === JSON.stringify(["Github", "team2027", "evals"]), "segmentsFor strips the home prefix to the folder chain");
  assert(JSON.stringify(segmentsFor({ name: "w", unregistered: { agent: "codex" } })) === JSON.stringify(["· workers"]), "a cotal_spawn peer with no folder lives under · workers");
  assert(JSON.stringify(segmentsFor({ name: "wt", folder: "/Users/aleks/.superconductor/worktrees/evals/sc-x", git: { repo: "team2027/evals", worktree: true, mainPath: "/Users/aleks/Github/team2027/evals" } })) === JSON.stringify(["Github", "team2027", "evals"]), "a worktree is placed under its repo's MAIN folder, not where it physically sits");
  const tree = buildTree([
    { name: "research", folder: "/Users/aleks/Github/team2027", mesh: "idle", live: true },
    { name: "evals", folder: "/Users/aleks/Github/team2027/evals", mesh: "idle", live: true },
    { name: "aw", folder: "/Users/aleks/Github/team2027/evals/.claude/worktrees", mesh: "idle", live: true },
    { name: "land", folder: "/Users/aleks/Github/caffeinum/vibeos-landing", mesh: "working", live: true },
  ]);
  const gh = tree.children.get("Github")!;
  // a superconductor worktree of team2027/evals nests under Github/team2027/evals (not a separate branch)
  const treeWt = buildTree([{ name: "wt", folder: "/Users/aleks/.superconductor/worktrees/evals/sc-x", mesh: "idle", live: true, git: { repo: "team2027/evals", worktree: true, mainPath: "/Users/aleks/Github/team2027/evals" } }]);
  // a lone chain compresses to one node (`Github/team2027/evals`) holding the agent
  const wtNode = [...treeWt.children.values()][0];
  assert(wtNode && wtNode.name.endsWith("evals") && wtNode.agents.some((a: { name: string }) => a.name === "wt"), "a worktree agent is a leaf of its repo node");
  // a git-less superconductor worktree resolves to its repo by the `worktrees/<name>/` path segment,
  // matched against another agent that DOES report team2027/evals (operator, 2026-09-09).
  const treeInfer = buildTree([
    { name: "evals", folder: "/Users/aleks/Github/team2027/evals", mesh: "idle", live: true, git: { repo: "team2027/evals" } },
    { name: "scw", folder: "/Users/aleks/.superconductor/worktrees/evals/sc-frozen-x", mesh: "idle", live: true },
  ]);
  const inferNode = [...treeInfer.children.values()][0];
  assert(inferNode && inferNode.agents.some((a: { name: string }) => a.name === "scw"), "a git-less worktree is inferred into its repo by the worktrees/<name> path");
  assert(gh && gh.children.has("team2027") && gh.children.has("caffeinum"), "buildTree nests repos under the Github owner folders");
  const t27 = gh.children.get("team2027")!;
  assert(t27.agents.some((a: { name: string }) => a.name === "research"), "an agent at the folder root is a leaf of that node");
  const evals = t27.children.get("evals")!;
  // .claude/worktrees is a lone agent-less chain → compressed onto one node holding `aw`
  assert(evals.children.size === 1 && [...evals.children.values()][0].name.includes("worktrees") && [...evals.children.values()][0].agents[0].name === "aw", "single-child chains compress (.claude/worktrees → one hop)");
  // caffeinum/vibeos-landing is a lone chain under caffeinum with the agent at the leaf
  const caf = gh.children.get("caffeinum")!;
  const landAgent = caf.agents[0] ?? [...caf.children.values()][0]?.agents[0];
  assert(landAgent?.name === "land", "a repo folder holds its agent as a leaf");
  // cross-repo: research(team2027) ↔ land(caffeinum) crosses; research ↔ evals (same team2027) does not
  const rows = [
    { name: "research", folder: "/Users/aleks/Github/team2027" },
    { name: "evals", folder: "/Users/aleks/Github/team2027/evals" },
    { name: "land", folder: "/Users/aleks/Github/caffeinum/vibeos-landing" },
  ];
  const ap = { research: {}, evals: {}, land: {}, you: {} };
  const cross = crossRepo(([["research", "land"], ["research", "evals"], ["research", "you"]] as Array<[string, string]>).map(([a, b]) => ({ a, b, count: 1 })), ap, rows);
  assert((cross.get("land") || 0) > 0 && (cross.get("you") || 0) > 0, "crossRepo flags an agent talking to another repo and to you");
  assert(!cross.has("evals"), "same-owner traffic (team2027 ↔ team2027) is NOT a cross-repo interchange");
  // placement persistence: a known name keeps its rank, a fresh one is appended.
  const store: Record<string, string> = {};
  globalThis.localStorage = { getItem: (k: string) => store[k] ?? null, setItem: (k: string, v: string) => { store[k] = v; } } as unknown as Storage;
  const r1 = placement("paw", ["b", "a"]);
  assert(r1("a") < r1("b"), "first placement seeds the name-sorted order (a before b)");
  const r2 = placement("paw", ["a", "b", "c"]);
  assert(r2("a") === r1("a") && r2("b") === r1("b") && r2("c") > r2("b"), "a new agent is APPENDED — existing slots never move");
  assert(stationLabel("you") === "you" && stationLabel("research") === "research", "no branch → just the name");
  assert(stationLabel("research", "main") === "research · main", "a checkout's branch sits on the station");
  assert(stationLabel("wt", "feat/x", true) === "wt · ⑂ feat/x", "a worktree is marked so it doesn't look like the main checkout");
  const treeBr = buildTree([{ name: "research", folder: "/Users/aleks/Github/team2027", mesh: "idle", live: true, git: { repo: "team2027", branch: "main", worktree: false } }]);
  assert([...treeBr.children.values()][0].agents[0].branch === "main", "buildTree carries the branch onto the leaf");
  console.log("✓ village tree");
}

/* ── the ⌘K palette ranking (web/app/palette.js) ────────────────────────────────────────────────── */
{
  const { rankItems } = await import("../web/app/palette.js");
  const items = [
    { target: "research", label: "research", kind: "agent" as const },
    { target: "re", label: "re", kind: "agent" as const },
    { target: "#general", label: "#general", kind: "channel" as const },
    { target: "aws", label: "aws", kind: "agent" as const },
    { target: "rearrange", label: "rearrange", kind: "agent" as const },
  ];
  assert(rankItems(items, "").length === 5, "an empty query returns everything, order untouched");
  const r = rankItems(items, "re").map((i) => i.label);
  assert(r[0] === "re", "an EXACT match ranks first");
  assert(r[1] === "research" && r[2] === "rearrange", "then PREFIX matches, shorter first");
  assert(!r.includes("aws"), "a non-match is dropped");
  assert(rankItems(items, "gen").map((i) => i.label).includes("#general"), "a channel matches by its label including the #");
  assert(rankItems(items, "zzz").length === 0, "no match → empty list (the palette shows 'no match')");
  console.log("✓ palette ranking");
}
