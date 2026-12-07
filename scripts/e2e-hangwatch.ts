/**
 * END-TO-END (not in CI): the keeper's hang watch against a real, ISOLATED mesh + manager that this script
 * starts itself and then FREEZES (SIGSTOP) — the shape of team2027's 11-day hang: a live process whose
 * control rail never answers. No claude agent is spawned. The only signals sent go to the manager of the
 * isolated test space, which this script started and checks is under its own temp PAW_HOME first.
 *
 *   PAW_HOME=$(realpath $(mktemp -d)) PAW_SPACE=test-$$ PAW_RELEASE=dev node scripts/e2e-hangwatch.ts
 *
 *   1 `paw status` brings up mesh + manager; a real sweep finds it answering (no record)
 *   2 SIGSTOP the test manager: a real sweep's probe says `silent` inside the cap, a streak starts
 *   3 the streak's nine earlier minutes are seeded (the clock is the only thing faked): the next real sweep
 *     REPORTS once — the log line + one notification naming `paw restart --full --space <s>` + one REAL mesh
 *     DM from the peer `keeper` to the space's human peer (read back with `paw inbox --json`); another sweep
 *     does not repeat any of them
 *   4 the readers: `paw status --problems --json` shows ONE manager-hung row without waiting on the hung ps;
 *     `paw doctor` names the keeper's streak; a verb that needs the manager fails with the keeper's fact
 *   5 SIGCONT: a real sweep says ONE recovery line, the record is gone, `--problems` reads the space again
 *   6 the manager's pid never changed — nothing was restarted
 *   7 teardown (also on failure): SIGCONT, `paw down`, purgeTestSpace
 *
 * The notification is captured, not shown; PAW_E2E_NOTIFY=1 shows the real one (osascript).
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const home = process.env.PAW_HOME ?? "";
const space = process.env.PAW_SPACE ?? "";
if (!home || !space.startsWith("test-") || process.env.PAW_RELEASE !== "dev") throw new Error("isolated run only: PAW_HOME=$(realpath $(mktemp -d)) PAW_SPACE=test-$$ PAW_RELEASE=dev");
if (realpathSync(home) !== home) throw new Error(`PAW_HOME must be a realpath (cotal refuses a symlinked home): ${home} → ${realpathSync(home)}`);
if (home === join(homedir(), ".paw")) throw new Error("PAW_HOME is the operator's ~/.paw — refusing");

const REPO = fileURLToPath(new URL("..", import.meta.url));
const paw = (...args: string[]) => {
  const t0 = Date.now();
  const r = spawnSync(process.execPath, [join(REPO, "bin", "paw.mjs"), ...args], { encoding: "utf8", env: process.env, timeout: 180_000 });
  return { ...r, ms: Date.now() - t0 };
};

// Every paw process installs the broker guard before anything dials (bin/paw.ts): paw's patched cotal retries read
// their waits from it, and without it the probe's own ps fails "paw patch: no broker guard in this process".
await import("../src/broker-guard-nats.ts");
const H = await import("../src/hang-state.ts");
const W = await import("../src/hangwatch.ts");
const L = await import("../src/lifecycle.ts");

let fails = 0;
const ok = (cond: boolean, msg: string) => {
  console.log(`${cond ? "✓" : "✗"} ${msg}`);
  if (!cond) fails++;
};

const logs: string[] = [];
const notes: string[] = [];
const sweep = () =>
  W.hangwatchSweep({
    load: () => 0, // the starvation rule is hermetic (check:hangwatch); here the host's load must not decide the run
    log: (l) => (logs.push(l), console.log(`    [keeper] ${l}`)),
    ...(process.env.PAW_E2E_NOTIFY === "1" ? {} : { notify: (t: string, b: string) => void notes.push(`${t} | ${b}`) }),
  }).then((rs) => rs.find((r) => r.space === space));

let frozen: number[] = [];
const signal = (sig: "SIGSTOP" | "SIGCONT") => {
  for (const pid of frozen) process.kill(pid, sig);
};

try {
  const up = paw("status");
  ok(up.status === 0, `paw status brought the isolated space up (${up.stderr.trim().split("\n").at(-1)})`);
  const mine = W.ownManagers(space, home);
  ok(mine.ours.length >= 1 && mine.unknown.length === 0, `the test manager is this home's (pids ${mine.ours.join(", ")})`);
  if (!mine.ours.length) throw new Error("no test manager to freeze");
  const pidsBefore = [...mine.ours].sort().join();

  const r1 = await sweep();
  ok(r1?.verdict?.kind === "answered" && H.readHangState(space) === undefined, `1 a live manager answers the keeper (${JSON.stringify(r1?.verdict)})`);

  frozen = mine.ours;
  signal("SIGSTOP");
  const t0 = Date.now();
  const r2 = await sweep();
  const took = Date.now() - t0;
  ok(r2?.verdict?.kind === "silent" && took < W.PROBE_CAP_MS + 2_000, `2 a frozen manager: silent in ${Math.round(took / 1000)}s (cap ${W.PROBE_CAP_MS / 1000}s) — ${JSON.stringify(r2?.verdict)}`);
  const s2 = H.readHangState(space);
  ok(s2?.misses === 1 && s2.pids.join() === [...frozen].sort((a, b) => a - b).join() && logs.some((l) => l.includes(`${space}'s manager`) && l.includes("didn't answer its control rail")), "  the streak started and was logged, no notification");
  ok(notes.length === 0, "  a streak's start notifies nobody");

  // The streak so far, as if the keeper had ticked once a minute for the last 10 minutes.
  const now = Date.now();
  H.writeHangState({ ...s2!, since: now - 10 * 60_000, misses: 9, calmMisses: 9 });
  const r3 = await sweep();
  const alert = logs.find((l) => l.startsWith(`paw keeper: ✕ ${space}:`));
  ok(r3?.events.some((e) => e.kind === "alert") === true && !!alert && alert.includes(`paw restart --full --space ${space}`) && alert.includes("Nothing was restarted"), `3 reported: ${alert}`);
  ok(process.env.PAW_E2E_NOTIFY === "1" || (notes.length === 1 && notes[0]!.includes(`paw restart --full --space ${space}`)), `  one notification: ${notes[0] ?? "(shown on the desktop)"}`);
  const reached = logs.find((l) => /the report reached .* on the mesh/.test(l));
  ok(reached === 'paw keeper: the report reached you on the mesh (as "keeper")', `  mesh, to the human peer only (never the manager's endpoint): ${reached ?? logs.filter((l) => /mesh/.test(l)).join(" | ")}`);
  type Inbox = { messages: Array<{ from?: string; text?: string }> };
  const inbox = () => (JSON.parse(paw("inbox", "--json").stdout) as Inbox).messages.filter((m) => m.from === "keeper");
  const dms = inbox();
  ok(dms.length === 1 && (dms[0]!.text ?? "").includes(`paw restart --full --space ${space}`) && (dms[0]!.text ?? "").includes("isn't answering"), `  the human peer's inbox holds it: ${dms[0]?.text ?? JSON.stringify(dms)}`);
  await sweep();
  ok(logs.filter((l) => l.startsWith(`paw keeper: ✕ ${space}:`)).length === 1 && notes.length <= 1 && inbox().length === 1, "  the next tick does not repeat it (log, notification, mesh)");

  const pj = paw("status", "--problems", "--json");
  const j = JSON.parse(pj.stdout) as { spaces: Array<{ space: string; read: string }>; problems: Array<{ reason: string; name: string; fact: string; actions: Array<{ cmd: string; key?: string }> }> };
  const row = j.problems.find((p) => p.reason === "manager-hung");
  ok(j.spaces.find((s) => s.space === space)?.read === "manager-hung" && j.problems.length === 1 && row?.actions.length === 1 && row.actions[0]!.cmd.startsWith(`paw restart --full --space ${space}`) && row.actions[0]!.key === undefined && pj.ms < 15_000, `4 --problems: one manager-hung row in ${pj.ms}ms — ${row?.fact}`);
  const pt = paw("status", "--problems");
  ok(pt.stdout.includes(`${space} (space)`) && pt.stdout.includes(`paw restart --full --space ${space}`), `  the one-shot text names the space and the command`);
  const doc = paw("doctor", "--space", space);
  const docLine = doc.stdout.split("\n").find((l) => l.includes("keeper: no answer for"));
  ok(!!docLine, `  paw doctor: ${docLine?.trim() ?? doc.stdout.trim()}`);
  const plain = paw("status");
  ok(plain.status !== 0 && /isn't answering — paw won't start a second one/.test(plain.stderr) && plain.stderr.includes("the keeper: manager pid") && plain.stderr.includes(`paw restart --full --space ${space}`), `  ensure()'s error carries the keeper's fact: ${plain.stderr.trim().split("\n").find((l) => l.includes("isn't answering"))}`);

  signal("SIGCONT");
  frozen = [];
  const r5 = await sweep();
  ok(r5?.verdict?.kind === "answered" && r5.events.some((e) => e.kind === "ended") && logs.some((l) => l.includes("answers again")) && H.readHangState(space) === undefined, `5 thawed: ${logs.find((l) => l.includes("answers again"))}`);
  const endDm = inbox().find((m) => (m.text ?? "").includes("answers again"));
  ok(!!endDm && logs.includes('paw keeper: its end reached you on the mesh (as "keeper")'), `  its end reached the mesh too: ${endDm?.text}`);
  const back = JSON.parse(paw("status", "--problems", "--json").stdout) as { spaces: Array<{ space: string; read: string }> };
  ok(back.spaces.find((s) => s.space === space)?.read === "ok", "  --problems reads the space again");

  const after = W.ownManagers(space, home).ours.sort().join();
  ok(after === pidsBefore, `6 the manager is the same process (${after}) — nothing was restarted`);
  ok(!L.managerProcs(space).some((p) => !mine.ours.includes(p)), "  and no second manager was started");
} finally {
  signal("SIGCONT");
  paw("down");
  const { purgeTestSpace } = await import("../src/prune.ts");
  const { pawServer } = await import("../src/server.ts");
  await purgeTestSpace(space, pawServer(space)).catch((e: Error) => console.error(`teardown: ${e.message}`));
}
if (fails) {
  console.error(`\n${fails} e2e-hangwatch check(s) failed`);
  process.exit(1);
}
console.log("\ne2e-hangwatch ok");
process.exit(0);
