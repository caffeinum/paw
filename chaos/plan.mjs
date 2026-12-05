// The whole run, materialised up front from a seed: every workload step with its offset, every fault with
// its window and parameters, every stub boot knob, every nonce. Nothing random is drawn at runtime: the
// workload driver, the host fault driver and the observer only EXECUTE this plan. Same (seed, duration,
// only, profile) → byte-identical plan.json.
//
// Offsets (`at`) are ms from T0, the start of the chaos window (after setup and warm-up of the fleet).

export const BEHAVIOURS = {
  B1: "B1-dm-delivered-once-or-honest-no",
  B2: "B2-replies-reach-my-inbox-once",
  B3: "B3-chat-lines-once-in-order",
  B4: "B4-wake-is-honest-single-and-continuing",
  B5: "B5-restart-revives-exactly-the-running-fleet",
  B6: "B6-nothing-touches-a-live-agent-uninvited",
  B7: "B7-silent-link-drop-self-heals",
  B8: "B8-hung-manager-reported-never-touched",
  B9: "B9-named-space-is-the-space",
  B10: "B10-cron-fires-once-and-the-tick-ends",
};

const S = 1000;
const M = 60 * S;

// xoshiro128** seeded through splitmix32 — tiny, deterministic, no deps.
function rng(seed) {
  let x = seed >>> 0;
  const split = () => {
    x = (x + 0x9e3779b9) >>> 0;
    let z = x;
    z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
    z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
    return (z ^ (z >>> 16)) >>> 0;
  };
  const s = [split(), split(), split(), split()];
  const rotl = (v, k) => ((v << k) | (v >>> (32 - k))) >>> 0;
  const next = () => {
    const r = Math.imul(rotl(Math.imul(s[1], 5) >>> 0, 7), 9) >>> 0;
    const t = (s[1] << 9) >>> 0;
    s[2] ^= s[0];
    s[3] ^= s[1];
    s[1] ^= s[2];
    s[0] ^= s[3];
    s[2] ^= t;
    s[3] = rotl(s[3], 11);
    return r;
  };
  const f = () => next() / 4294967296;
  return {
    f,
    int: (lo, hi) => lo + Math.floor(f() * (hi - lo + 1)),
    pick: (a) => a[Math.floor(f() * a.length)],
    exp: (mean) => -Math.log(1 - f()) * mean,
    shuffle: (a) => {
      const b = [...a];
      for (let i = b.length - 1; i > 0; i--) {
        const j = Math.floor(f() * (i + 1));
        [b[i], b[j]] = [b[j], b[i]];
      }
      return b;
    },
  };
}

export function parseDuration(v) {
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)?$/.exec(String(v).trim());
  if (!m) throw new Error(`chaos: bad duration "${v}" (e.g. 20m, 300s)`);
  const n = Number(m[1]);
  return Math.round(n * { ms: 1, s: S, m: M, h: 60 * M }[m[2] ?? "m"]);
}

/** Exclusive windows the scheduler keeps faults out of. */
class Timeline {
  constructor() {
    this.blocks = [];
  }
  add(name, from, to, tags) {
    this.blocks.push({ name, from, to, tags });
  }
  clear(from, to, tag) {
    return !this.blocks.some((b) => b.tags.includes(tag) && from < b.to && to > b.from);
  }
}

export function makePlan({ seed, durationMs, only = [], profile = "ci" }) {
  if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new Error(`chaos: seed must be a u32, got ${seed}`);
  if (durationMs < 4 * M) throw new Error("chaos: the chaos window needs at least 4m");
  const R = rng(seed);
  const D = durationMs;
  const full = D >= 18 * M;
  const want = (b) => only.length === 0 || only.includes(b);
  let nonceN = 0;
  const nonce = () => `n${seed.toString(36)}${(nonceN++).toString(36).padStart(4, "0")}${R.int(0, 35 ** 2).toString(36).padStart(2, "0")}`;
  let stepN = 0;
  const steps = []; // executed inside paw-host by workload/driver.mjs
  const host = []; // executed by run.mjs on the runner (docker / toxiproxy)
  const observer = [];
  const status = {};
  const notRun = (b, why) => (status[b] = `not run: ${why}`);
  const step = (s) => {
    const o = { id: `w${stepN++}`, ...s };
    steps.push(o);
    return o;
  };
  const hostFault = (f) => {
    const o = { id: `f${host.length}`, ...f };
    host.push(o);
    return o;
  };
  const obs = (o) => observer.push({ id: `o${observer.length}`, ...o });

  const quiet = []; // windows no workload CLI may start in (a revived mailbox would spoil B2's dead-mailbox window)
  // ── fleet ──────────────────────────────────────────────────────────────────────────────────────────────
  const small = profile === "local";
  const beta = small ? ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "c1", "twin", "solo"] : ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8", "c1", "c2", "twin", "solo"];
  const alpha = small ? ["twin"] : ["twin", "solo"];
  const canaries = beta.filter((n) => /^c\d$/.test(n));
  const dmTargets = ["s1", "s2", "twin", "solo"];
  const stubs = {};
  for (const c of canaries) stubs[`beta/${c}`] = { chatter: { channel: "chaos-canary", bytes: 16384, everyMs: 1000 } };
  if (want("B1")) beta.push("w1");
  const setup = {
    spaces: { alpha, beta },
    stopped: [["beta", "s7"], ...(want("B1") ? [["beta", "w1"]] : [])],
    asleep: [["beta", "s8"]],
    keeperSpace: "beta",
  };

  const tl = new Timeline();
  const WARM = 60 * S;
  const settleBase = 8 * M;

  // ── B7: silent link drop (iptables DROP paw-host ⇄ toxiproxy) ─────────────────────────────────────────
  let b7;
  if (want("B7")) {
    const dropAt = full ? WARM : D - 150 * S;
    b7 = { dropAt, dropUntil: dropAt + 150 * S, recoverBy: dropAt + 150 * S + 6 * M };
    tl.add("b7-quiet", dropAt - 5 * S, b7.recoverBy, ["net", "restart"]);
    // the fleet is reconnecting until ~150s after the heal: a B4 wake there would test B7, not the wake
    tl.add("b7-reconnect", dropAt - 5 * S, b7.dropUntil + 150 * S, ["b7"]);
    tl.add("b7-drop", dropAt - 5 * S, b7.dropUntil + 60 * S, ["chat"]);
    step({ at: dropAt, kind: "iptables", op: "drop", pin: canaries, behaviour: "B7", fault: { fid: "b7-drop", fault: "iptables-drop", target: "paw-host→toxiproxy", until: b7.dropUntil } });
    // the heal lifts the blanket DROP; the canaries' own links (the agents' cotal MCP connections, the incident's
    // seat) that were up when it began stay black-holed for the rest of the run (a NAT that forgot them), so a
    // canary comes back only by noticing its dead link and redialing
    step({ at: b7.dropUntil, kind: "iptables", op: "undrop", behaviour: "B7", fault: { fid: "b7-drop" } });
    for (let t = dropAt + 10 * S; t < b7.dropUntil; t += 10 * S) step({ at: t, kind: "ss", behaviour: "B7" });
    for (let t = Math.max(10 * S, dropAt - 60 * S); t < b7.recoverBy; t += 10 * S) for (const c of canaries) obs({ at: t, op: "probe", space: "beta", target: c, nonce: nonce(), behaviour: "B7" });
    for (let t = Math.max(15 * S, dropAt - 60 * S); t < b7.recoverBy; t += 30 * S) step({ at: t, kind: "cli", lane: "b7", behaviour: "B7", argv: ["dm", "c1", `${nonce()} echo`, "--space", "beta"], nonceFromArgv: 2, intent: "dm", target: ["beta", "c1"] });
    // every other agent works again too (not only the canaries whose old flows stay dead), and a reply sent after
    // the heal reaches `paw inbox` (the mailbox / "you" side of the path)
    const others = beta.filter((n) => ["s1", "s2", "s3", "s4", "s5", "s6", "twin", "solo"].includes(n));
    for (let t = b7.dropUntil + 30 * S; t < b7.recoverBy; t += 30 * S) others.forEach((a, k) => obs({ at: t + k * 500, op: "probe", space: "beta", target: a, nonce: nonce(), behaviour: "B7", afterHeal: true }));
    const lr = nonce();
    // to s1: s2 and s6 take B6's 2-5 min busy turns, which would hold the reply back for a reason that isn't B7's
    step({ at: b7.dropUntil + 90 * S, kind: "cli", lane: "b7", behaviour: "B7", argv: ["dm", "s1", `${lr} echo after 5`, "--space", "beta"], nonce: lr, intent: "dm", target: ["beta", "s1"], lateReply: true, healReply: true, timeoutMs: 2 * M });
    step({ at: b7.recoverBy - 20 * S, kind: "cli", lane: "probe", behaviour: "B7", argv: ["inbox", "--space", "beta", "--json", "--history", "--limit", "500"], intent: "read", healRead: true });
  } else notRun("B7", "filtered out");

  // ── alpha freeze: B8 (hang report) + B9 (named space) ──────────────────────────────────────────────────
  let freeze;
  if (want("B8") || want("B9") || want("B4") || want("B6")) {
    if (full) freeze = { from: 240 * S, until: 240 * S + (want("B8") ? 14 * M : 130 * S) };
    else freeze = { from: WARM - 30 * S, until: WARM + 100 * S };
    if (freeze) {
      step({ at: freeze.from, kind: "signal", sig: "SIGSTOP", target: { proc: "manager", space: "alpha" }, behaviour: "B8", fault: { fid: "alpha-freeze", fault: "sigstop-manager", target: "alpha manager", until: freeze.until } });
      step({ at: freeze.until, kind: "signal", sig: "SIGCONT", target: { proc: "manager", space: "alpha" }, behaviour: "B8", fault: { fid: "alpha-freeze", end: true } });
      tl.add("freeze", freeze.from, freeze.until, ["restart-alpha"]);
    }
  }
  if (!full) {
    notRun("B8", "needs a chaos window of 18m+ (hang watch: ≥10 min of silence)");
    notRun("B10", "needs a chaos window of 18m+ (keeper pause + one-shot retry cadence)");
  }

  // keeper loop: `paw global` back to back with a 30s gap, paused 3 min inside the freeze (B8 + B10)
  const keeper = { space: setup.keeperSpace, gapMs: 30 * S, pauses: full && (want("B8") || want("B10")) ? [{ from: 600 * S, until: 780 * S, fault: true, behaviour: "B10" }] : [] };
  if (full && (want("B8") || want("B10"))) {
    // a broker outage across the cron one-shot's due time: total broker-unreachable time inside the freeze ≤ 90s
    hostFault({ at: 820 * S, fault: "nats-down", downMs: 75 * S, behaviour: "B10" });
    // Its aftermath (905-1035s: B6's 840s burst waits the outage out, every client redials at the broker guard's 60s
    // cap) takes lane faults like any other window. Round 3 kept the lane out of it ("settle", 8c00d35/0d3a55d) because
    // every dm there met "space beta is busy" — paw's weakness, fixed in paw since (a dm to a live agent takes no lock);
    // shielding it bought green (review of PR #171).
    tl.add("b10-broker", 815 * S, 905 * S, ["net", "fault", "hard"]);
    // two ticks at the same moment, and one SIGKILLed mid-run
    step({ at: 960 * S, kind: "keeper-burst", behaviour: "B10" });
    step({ at: 1020 * S, kind: "keeper-kill", afterMs: 3 * S, behaviour: "B10" });
  }
  if (full && want("B10")) {
    const tag = nonce();
    const due = 850 * S;
    step({ at: 30 * S, kind: "cli", lane: "setup", behaviour: "B10", argv: ["cron", "add", "s2#beta", "* * * * *", `CRON-R ${tag}`], intent: "cron-add" });
    const oneTag = nonce();
    // `--in` is minutes from the moment the command runs
    // the one-shot goes to s2 (B10's own agent), not s3: s3 is in B4's wake pool, and a never-join round on it at 915s
    // left CRON-1 undelivered through the whole retry window (4242 round 3b)
    step({ at: due - 14 * M, kind: "cli", lane: "setup", behaviour: "B10", argv: ["cron", "add", "s2#beta", "--in", "14m", `CRON-1 ${oneTag}`], intent: "cron-add" });
    for (let t = 2 * M; t < D + settleBase; t += 2 * M) step({ at: t, kind: "cli", lane: "probe", behaviour: "B10", argv: ["cron", "ls", "--all", "--space", "beta"], intent: "read" });
    status.B10 = "run";
    Object.assign(setup, { cron: { recurring: { agent: "s2", tag }, oneShot: { agent: "s2", tag: oneTag, dueAt: due } } });
  }
  if (full && want("B8")) {
    status.B8 = "run";
    for (let t = freeze.from + 30 * S; t < freeze.until + 4 * M; t += 45 * S)
      step({ at: t, kind: "cli", lane: "probe", behaviour: "B8", argv: ["status", "--problems", "--space", "alpha", "--json"], intent: "read", timeoutMs: 60 * S });
    for (let t = freeze.from + 2 * M; t < freeze.until + 3 * M; t += 3 * M) step({ at: t, kind: "cli", lane: "probe", behaviour: "B8", argv: ["inbox", "--space", "alpha", "--json", "--history", "--limit", "200"], intent: "read" });
    step({ at: freeze.from + 5 * M, kind: "cli", lane: "probe", behaviour: "B8", argv: ["dm", "twin", `${nonce()} echo`, "--space", "alpha", "--wait-for", "25"], nonceFromArgv: 2, intent: "dm", target: ["alpha", "twin"], timeoutMs: 150 * S });
  }

  // ── B9: verbs naming beta while PAW_SPACE=alpha is frozen ──────────────────────────────────────────────
  let b9End = 0;
  if (freeze && want("B9")) {
    status.B9 = "run";
    const t0 = freeze.from + 20 * S;
    const span = Math.min(freeze.until - t0 - 20 * S, 4 * M); // done before B5's first restart (~615s)
    const verbs = [
      () => ({ argv: ["dm", "twin#beta", `${nonce()} echo`], nonceFromArgv: 2, intent: "dm", target: ["beta", "twin"], space: "beta" }),
      () => ({ argv: ["restart", "twin", "--space", "beta"], intent: "restart", target: ["beta", "twin"], space: "beta", action: { intent: "restart", space: "beta", agent: "twin" } }),
      () => ({ argv: ["stop", "solo#beta"], intent: "stop", target: ["beta", "solo"], space: "beta", action: { intent: "stop", space: "beta", agent: "solo" } }),
      () => ({ argv: ["start", "--space", "beta"], intent: "start", space: "beta", action: { intent: "start", space: "beta", agent: "*" } }),
      () => ({ argv: ["status", "--space", "beta", "--json"], intent: "read", space: "beta" }),
      () => ({ argv: ["dm", "twin", `${nonce()} echo`, "--wait-for", "20"], nonceFromArgv: 2, intent: "dm", target: ["alpha", "twin"], space: "alpha" }),
      () => ({ argv: ["status"], env: { PAW_SPACE: "" }, intent: "empty-space", space: "" }),
      () => ({ argv: ["status", "--space", ""], intent: "empty-space", space: "" }),
    ];
    const n = 2;
    for (let round = 0; round < n; round++)
      verbs.forEach((v, i) => {
        const s = step({ at: t0 + Math.floor((span / n) * round) + i * 12 * S + R.int(0, 4) * S, kind: "cli", lane: "b9", behaviour: "B9", timeoutMs: 150 * S, ...v() });
        b9End = Math.max(b9End, s.at + 90 * S);
      });
  } else if (!status.B9) notRun("B9", "filtered out");

  // a dm while the space's manager is hung (alive, not answering): paw must not start a second manager — it
  // waits for it or says it isn't answering. Judged by B4 (a wake stays single) and B6 (never two managers).
  let hang;
  if (freeze && (want("B4") || want("B6"))) {
    hang = { from: freeze.from, until: freeze.until, space: "alpha", agent: "twin", dms: [] };
    for (const dt of [15 * S, 40 * S]) {
      const s = step({ at: freeze.from + dt, kind: "cli", lane: "hang", behaviour: want("B4") ? "B4" : "B6", argv: ["dm", "twin", `${nonce()} echo`, "--space", "alpha"], nonceFromArgv: 2, intent: "dm", target: ["alpha", "twin"], hungManager: true, timeoutMs: 4 * M });
      hang.dms.push(s.id);
    }
    // once it answers again, the same verb gets through
    const s = step({ at: freeze.until + 20 * S, kind: "cli", lane: "hang", behaviour: want("B4") ? "B4" : "B6", argv: ["dm", "twin", `${nonce()} echo`, "--space", "alpha"], nonceFromArgv: 2, intent: "dm", target: ["alpha", "twin"], afterHang: true, timeoutMs: 4 * M });
    hang.after = s.id;
  }

  // ── beta chaos window ─────────────────────────────────────────────────────────────────────────────────
  const chaosFrom = full ? 570 * S : WARM;
  const chaosTo = D;

  // B5: two full restarts (one transient fault, one held past its retries then recovered)
  const B5_TAIL = 10 * S;
  // r2's held outage outlasts every wait the restart makes (its despawn's timeouts + a 90s mesh wait per step): at 150s
  // the restart waited it out and exited 0, so the failure path never ran (1010885373 round 3b, B5 vacuous)
  const FAILURE_OUTAGE_S = 240;
  let restarts = [];
  if (want("B5")) {
    const want2 = [
      { name: "r1", len: 3 * M, variant: "transient" },
      { name: "r2", len: 390 * S, variant: "failure" },
    ];
    // the full run: r1 at the first slot past B7's quiet window and B9's beta verbs, clear of the B10 broker
    // outage; r2 at the end of the beta window, running into the settle phase — the lanes get the middle
    const anchors = full ? [Math.max(chaosFrom, b9End) + 45 * S + R.int(0, 10) * S, D - 40 * S + R.int(0, 10) * S] : [chaosFrom + 20 * S, chaosFrom + 20 * S + 4 * M + 30 * S];
    want2.forEach((r, i) => {
      let at = anchors[i];
      // the judging window's last probes stay clear of network faults (B10's broker outage starts at 815s: r1 ends
      // before it). A longer tail pushed r1 past the outage into a 15-minute-old JetStream store: its own 8s broker
      // restart then kept the revived seats' presence writes held 70s+ and the revival took 319s (round 2 validation)
      while (full && at + r.len <= D + settleBase && !(tl.clear(at - 40 * S, at + r.len, "restart") && tl.clear(at - 40 * S, at + r.len + B5_TAIL, "net"))) at += 5 * S;
      if (at + r.len > (full ? D + settleBase : chaosTo + settleBase) || !tl.clear(at - 40 * S, at + r.len, "restart")) return;
      restarts.push({ ...r, at });
      tl.add(r.name, at - 40 * S, at + r.len, ["chat", "restart", "net", "fault"]);
      tl.add(`${r.name}-toxi`, at - 2 * S, at + (r.variant === "transient" ? 45 : FAILURE_OUTAGE_S + 5) * S, ["toxi"]);
    });
    if (restarts.length < 2) {
      notRun("B5", "the chaos window can't fit both restart variants (transient + held failure)");
      restarts = [];
    } else status.B5 = "run";
  } else notRun("B5", "filtered out");

  const running = ["s1", "s2", "s3", "s4", "s5", "s6"];
  const muted = R.shuffle(["s4", "s5", "s6"]).slice(0, 2);
  for (const r of restarts) {
    // before: mark s1's id, RECALL everyone running (the baseline the revival must continue)
    obs({ at: r.at - 35 * S, op: "mark-id", space: "beta", target: "s1", label: `${r.name}-s1`, behaviour: "B5" });
    obs({ at: r.at - 34 * S, op: "probe", space: "beta", target: "s1", nonce: nonce(), behaviour: "B5", restart: r.name, phase: "before" });
    for (const a of running) obs({ at: r.at - 30 * S + running.indexOf(a) * 500, op: "probe", space: "beta", target: a, nonce: nonce(), text: null, recall: true, behaviour: "B5", restart: r.name, phase: "before" });
    if (r.name === "r1") for (const m of muted) (stubs[`beta/${m}`] ??= {}).meshMuteAt = r.at - 20 * S; // its MCP child dies: presence lapses while the process runs
    const restartStep = step({ at: r.at, kind: "cli", lane: "b5", behaviour: "B5", argv: ["restart", "--full", "--space", "beta"], intent: "restart", space: "beta", action: { intent: "restart", space: "beta", agent: "*" }, timeoutMs: 6 * M, restart: r.name });
    if (r.variant === "transient") {
      hostFault({ at: r.at + 1 * S, fault: "toxic", toxic: { type: "latency", attributes: { latency: 5000, jitter: 0 } }, durationMs: 40 * S, behaviour: "B5" });
      hostFault({ at: r.at + 3 * S, fault: "toxic", toxic: { type: "timeout", attributes: { timeout: 0 } }, durationMs: 20 * S, behaviour: "B5" });
      hostFault({ at: r.at + 5 * S, fault: "nats-down", downMs: 8 * S, behaviour: "B5" });
    } else {
      hostFault({ at: r.at + 1 * S, fault: "proxy-disable", durationMs: FAILURE_OUTAGE_S * S, behaviour: "B5", held: true });
      step({ at: r.at + (FAILURE_OUTAGE_S + 20) * S, kind: "cli", lane: "b5", behaviour: "B5", argv: ["restart", "--full", "--space", "beta"], intent: "restart", space: "beta", action: { intent: "restart", space: "beta", agent: "*" }, timeoutMs: 6 * M, restart: `${r.name}-recover`, recoverOf: restartStep.id });
    }
    // during the bounce: DMs to running stubs by name, and to s1's OLD id
    for (let k = 0; k < 3; k++) {
      const a = running[(k + 1) % running.length];
      step({ at: r.at + 8 * S + k * 6 * S, kind: "cli", lane: "b5", behaviour: "B5", argv: ["dm", a, `${nonce()} echo`, "--space", "beta", "--wait-for", "120"], nonceFromArgv: 2, intent: "dm", target: ["beta", a], timeoutMs: 4 * M });
    }
    obs({ at: r.at + 12 * S, op: "dm-marked", space: "beta", label: `${r.name}-s1`, target: "s1", nonce: nonce(), behaviour: "B5", oldId: true });
    // after: status + probes + RECALLs within the 3 min bound
    const after = r.variant === "transient" ? r.at + 150 * S : r.at + (FAILURE_OUTAGE_S + 140) * S;
    step({ at: after, kind: "cli", lane: "probe", behaviour: "B5", argv: ["status", "--space", "beta", "--json"], intent: "read", restart: r.name, phase: "after" });
    for (const a of running) obs({ at: after + 2 * S + running.indexOf(a) * 500, op: "probe", space: "beta", target: a, nonce: nonce(), recall: true, behaviour: "B5", restart: r.name, phase: "after" });
    for (const a of ["s7", "s8"]) step({ at: after + 5 * S, kind: "note", behaviour: "B5", note: "stays-down", target: ["beta", a] });
  }

  // B3: two chat sessions of ~4 min, never overlapping a restart (or B7's quiet window)
  const chats = [];
  if (want("B3")) {
    const len = 4 * M;
    const cands = [];
    const chatFrom = full && b7 ? b7.dropUntil + 60 * S : chaosFrom;
    for (let t = chatFrom; t + len <= chaosTo; t += 15 * S) if (tl.clear(t, t + len + 20 * S, "chat")) cands.push(t);
    for (const t of cands) {
      if (chats.length >= 2) break;
      if (chats.some((c) => t < c.at + len + 10 * S)) continue;
      chats.push({ at: t, len });
    }
    if (chats.length === 0) notRun("B3", "no 4-minute window free of restarts");
    else status.B3 = "run";
    chats.forEach((c, i) => {
      const lines = [];
      let t = 0;
      for (let n = 1; t < len - 25 * S; n++) {
        lines.push({ dt: n <= 3 ? 0 : t, text: `L${n}:${nonce()}`, early: n <= 3 });
        t += 200 + Math.floor(R.f() * 2800);
      }
      step({ at: c.at, kind: "chat", lane: "b3", behaviour: "B3", session: `chat${i + 1}`, target: "s1", space: "beta", lines, retryP: 0.5, quitAt: len - 10 * S, seed: R.int(0, 0xffff) });
      tl.add(`chat${i + 1}`, c.at, c.at + len, ["chat-on"]);
      const faults = [
        { fault: "toxic", toxic: { type: "latency", attributes: { latency: R.int(1000, 4000), jitter: 500 } }, durationMs: 40 * S },
        { fault: "reset-bursts", everyMs: 15 * S, durationMs: 60 * S },
        { fault: "toxic", toxic: { type: "timeout", attributes: { timeout: 0 } }, durationMs: 20 * S },
      ];
      // each fault slides to the first clear slot inside the session (fixed offsets left every session faultless once
      // B10's outage went "net": round 3b, B3 vacuous on 4242), in a seeded order, as many as fit with 20s between; a
      // fault with no slot is left out. Round 3 kept one per session in a full run, the shortest — every seed got the
      // same 20s timeout toxic at 905s and latency / reset-bursts never reached chat (review of PR #171).
      let ft = c.at + 30 * S;
      for (const f of R.shuffle(faults)) {
        const clearAt = (x) => tl.clear(x, x + f.durationMs, "net") && tl.clear(x - 2 * S, x + f.durationMs + 5 * S, "sigstop");
        let at = ft;
        while (at + f.durationMs <= c.at + len - 30 * S && !clearAt(at)) at += 5 * S;
        if (at + f.durationMs > c.at + len - 30 * S) continue;
        hostFault({ at, ...f, behaviour: "B3" });
        tl.add(`chatfault-${at}`, at, at + f.durationMs, ["fault"]);
        tl.add(`chatfault-toxi-${at}`, at - 2 * S, at + f.durationMs + 5 * S, ["toxi"]);
        ft = at + f.durationMs + 20 * S;
      }
    });
  } else notRun("B3", "filtered out");

  // B1/B2/B6 fault lane: one of every class, then seeded repeats, placed (first fit) after B4's rounds,
  // skipping exclusive windows
  const lane = [];
  // (not nats-down: two of them carry an outage reply each, and holding both 45s off every restart window left seeds
  // 123 and 31337 no slot for B1's nats-down class)
  const B2_REPLY_FAULTS = new Set(["mailbox-kill", "mailbox-stop"]);
  // B6's bursts every 3 min run two smart restarts and a cold start each: a mailbox fault while they run is their
  // restarts (and every ensure()) racing B2's dead mailbox — round 2's first kill at 905s, inside the 840s burst's
  // restarts that had waited out B10's outage, every seed. A mailbox fault starts 60s+ after a burst and ends 10s+
  // before the next (smart restarts on a working link take seconds; ones that met a fault are kept away by the "net"
  // tag around B10's outage). 90s left seeds 123 and 31337 no slot for B1's nats-down.
  const burstTimes = want("B6") ? Array.from({ length: Math.max(0, Math.ceil((chaosTo - 30 * S - (chaosFrom + 90 * S)) / (3 * M))) }, (_, k) => chaosFrom + 90 * S + k * 3 * M) : [];
  const MAILBOX_FAULTS = new Set(["mailbox-kill", "mailbox-stop"]);
  // Network faults may meet a burst: a proxy-disable kept 50s/80s clear of them (0c4e3be, fdac015) only because its dms
  // met "space beta is busy" behind the burst's restarts — paw's weakness, fixed in paw (review of PR #171).
  const clearOfBursts = (c, at, len) => !MAILBOX_FAULTS.has(c.fault) || !burstTimes.some((b) => b > at - 60 * S && b < at + len + 10 * S);
  // The outages no dm outlives inside its budget. B2's outage reply rides a dm sent 40s before each nats-down, which must
  // reach s1 first: no other hard outage covers that lead (latency and reset-bursts may — a dm outlasts them, and paw has
  // to). It is stimulus validity, not a shield: round 3's lead also kept every lane fault and a busy lock away from it.
  const HARD = new Set(["nats-down", "proxy-disable", "partition"]);
  const laneFrom = chaosFrom + 15 * S;
  // first fit: each fault takes the earliest slot clear of exclusive windows and of the other lane faults
  // (a gap between them), so one long fault can't push every later class off the end of the window
  const placeLane = (queue) => {
    for (const c of queue) {
      const len = c.len();
      const gap = (full ? R.int(15, 30) : R.int(10, 20)) * S;
      let at = laneFrom;
      // network faults keep out of exclusive windows (restarts, chats, B7, protected wakes)
      // toxiproxy 2.12 blocks its API (adding/removing a toxic, disabling the proxy) until every link of the
      // proxy drains, and a SIGSTOPped client never drains: a toxiproxy fault and a SIGSTOP never overlap
      const apart = () => (c.net && c.fault !== "nats-down" ? tl.clear(at - 2 * S, at + len + 5 * S, "sigstop") : c.sigstop ? tl.clear(at - 2 * S, at + len + 20 * S, "toxi") : true);
      // a fault B2 hangs a reply on (the reply dm goes out up to 40s ahead): the replying stub must live through it
      const replyClear = () => !B2_REPLY_FAULTS.has(c.fault) || tl.clear(at - 45 * S, at + len, "restart");
      // network faults keep off a B4 failing variant's cleanup stop + recovery dm (4242 round 3b: a proxy-disable at 1115s
      // failed never-join's cleanup stop and s3 stayed down for the next trial — f9466c2, 672f43a)
      const recClear = () => !c.net || tl.clear(at - 5 * S, at + len + 30 * S, "b4rec");
      // a nats-down's 45s lead (B2's outage-reply dm) holds no other hard outage, and no hard outage lands in one
      const leadClear = () => (c.fault !== "nats-down" || tl.clear(at - 45 * S, at, "hard")) && (!HARD.has(c.fault) || tl.clear(at, at + len, "hardlead"));
      while (at + len < chaosTo && !(tl.clear(at, at + len + 10 * S, "net") && tl.clear(at - gap, at + len + gap, "lane") && apart() && replyClear() && leadClear() && recClear() && clearOfBursts(c, at, len))) at += 5 * S;
      if (at + len >= chaosTo) continue;
      lane.push({ ...c, at, len });
      tl.add(`lane-${c.fault}-${at}`, at, at + len, [...(c.net ? ["lane", "fault"] : ["lane"]), ...(HARD.has(c.fault) ? ["hard"] : [])]);
      if (c.fault === "nats-down") tl.add(`lane-lead-${at}`, at - 45 * S, at, ["hardlead"]);
      if (c.net && c.fault !== "nats-down") tl.add(`lane-toxi-${at}`, at - 2 * S, at + len + 5 * S, ["toxi"]);
      if (c.sigstop) tl.add(`lane-sigstop-${at}`, at - 2 * S, at + len + 20 * S, ["sigstop"]);
    }
  };
  let laneRepeats = [];
  let laneFirst = [];
  if (want("B1") || want("B2") || want("B6")) {
    const classes = R.shuffle([
      { fault: "nats-down", len: () => R.int(8, 16) * S, net: true }, // short: a dm's 20s wait outlasts it
      { fault: "reset-bursts", len: () => 20 * S, net: true, everyMs: 4 * S },
      { fault: "proxy-disable", len: () => 45 * S, net: true },
      { fault: "toxic-latency", len: () => 120 * S, net: true },
      { fault: "mailbox-kill", len: () => 15 * S },
      { fault: "mailbox-stop", len: () => 30 * S, sigstop: true },
    ]);
    // B2's dead-mailbox window hangs off the first mailbox kill: it goes first, so a short run still has one. A full
    // run places the network classes first instead — the mailbox faults keep clear of B6's bursts, so placed first they
    // took the few net-clear slots B1's classes need (73 of 300 seeds then couldn't schedule B1; 2 before)
    classes.sort((a, b) => (full ? MAILBOX_FAULTS.has(a.fault) - MAILBOX_FAULTS.has(b.fault) : (b.fault === "mailbox-kill") - (a.fault === "mailbox-kill")));
    laneRepeats = R.shuffle([...classes.map((c) => (c.fault === "nats-down" ? { ...c, len: () => R.int(10, 45) * S } : c)), { fault: "partition", len: () => R.int(30, 90) * S, net: true }, { fault: "stub-stop", len: () => 90 * S, sigstop: true }, { fault: "toxic-latency4", len: () => 40 * S, net: true }]);
    laneFirst = classes;
  }

  // B1: the sender's own link dies under a dm in flight. `paw dm w1` wakes the stopped w1 (its fake claude reaches the
  // mesh ~10s after boot); whatever that dm then publishes is black-holed on its link (the stream stalls, no ack ever
  // comes), and 15s later the stuck socket is reset (a Wi-Fi roam / NAT reset) and the client redials. A dm that
  // exits 0 must still have reached w1, exactly once — the text reaches the broker only if paw sends it again.
  // B6's bursts (placed further down) run at fixed offsets: the trials below stay clear of them
  const b6Bursts = [];
  if (want("B6")) for (let t = chaosFrom + 90 * S; t < chaosTo - 30 * S; t += 3 * M) b6Bursts.push(t);
  const linkCuts = [];
  let placeCut = () => {};
  if (want("B1")) {
    const fleetVerbs = () => steps.filter((x) => x.kind === "cli" && ["start", "restart"].includes(x.argv[0]) && x.space !== "alpha").map((x) => x.at);
    const span = { before: 10 * S, after: 45 * S };
    const clear = (t) =>
      ["net", "fault", "lane", "restart", "sigstop", "b7"].every((tag) => tl.clear(t - span.before, t + span.after, tag)) &&
      ![...b6Bursts, ...fleetVerbs()].some((x) => x > t - span.before - 15 * S && x < t + span.after) &&
      !linkCuts.some((c) => t - span.before < c.at + span.after && t + span.after > c.at - span.before);
    // first fit from `from`: one before the B4 rounds and the lane (the warm-up, when it fits), one in what the
    // lane's first pass left
    placeCut = (from) => {
      let at = from;
      while (at + span.after < chaosTo && !clear(at)) at += 5 * S;
      if (at + span.after >= chaosTo) return;
      const k = linkCuts.length;
      const n = nonce();
      // stopped for sure (a `paw start` may have woken it), then the wake, the cut, and the cleanup stop
      step({ at: at - 9 * S, kind: "cli", lane: "b1cut", behaviour: "B1", argv: ["stop", "w1", "--space", "beta"], intent: "stop", target: ["beta", "w1"], action: { intent: "stop", space: "beta", agent: "w1" } });
      // --wait-for 45: the trial is a wake (w1 joins ~10s after boot), then 15s black-holed, then a redial — 20s can't
      // hold it since one deadline owns the dm; round 3 "passed" only because the dm sent at once to w1's dead id
      const dm = step({ at, kind: "cli", lane: "b1cut", behaviour: "B1", argv: ["dm", "w1", `${n} echo`, "--space", "beta", "--wait-for", "45"], nonce: n, intent: "dm", target: ["beta", "w1"], forced: "link-cut", action: { intent: "wake", space: "beta", agent: "w1" }, waitFor: 45, timeoutMs: 3 * M });
      step({ at, kind: "link-cut", behaviour: "B1", agent: "w1", space: "beta", dmStep: dm.id, nonce: n, resetAfterMs: 15 * S, fid: `link-cut-${k}` });
      step({ at: at + 42 * S, kind: "cli", lane: "b1cut", behaviour: "B1", argv: ["stop", "w1", "--space", "beta"], intent: "stop", target: ["beta", "w1"], action: { intent: "stop", space: "beta", agent: "w1" }, cleanup: true });
      (stubs["beta/w1"] ??= {}).bootModes = [...(stubs["beta/w1"].bootModes ?? []), { after: at - 1 * S, mode: "late" }];
      tl.add(`link-cut-${k}`, at - span.before, at + span.after, ["lane", "fault"]);
      linkCuts.push({ at, dm: dm.id });
    };
    placeCut(10 * S);
  }

  // B4: wake rounds (stop / crash / sleep → DMs within 0-30s + observer by name). The four failing boot variants
  // and one normal wake per method are PROTECTED (no other network fault lands on them; the lane is scheduled
  // around them), then two more normal wakes meet B4's own faults: a broker restart during the wake and a slow
  // link during the spawn. A failing variant holds its agent until its cleanup stop (t+130s) and recovery dm
  // (t+140s); nothing may straddle a fleet restart (B5).
  if (want("B4")) {
    const pool = ["s3", "s4", "s5", "s6"];
    const trials = [
      { method: "stop", variant: "slow" },
      { method: "crash", variant: "never-join" },
      { method: "sleep", variant: "exit1" },
      { method: "stop", variant: "blocker" },
      { method: "stop", variant: "normal", triple: true },
      { method: "crash", variant: "normal" },
      { method: "sleep", variant: "normal" },
      { method: "stop", variant: "normal", fault: "nats-restart" },
      { method: "crash", variant: "normal", fault: "latency" },
    ];
    // never-join holds past paw's honest no: its dms (sent at once, the last at +8s) wait 60s for the seat + 120s for a
    // starting seat to join, so the variant fails every boot until +205s, then the cleanup stop and recovery dm. At
    // 125s the cleanup stop and recovery wake satisfied the waiting dm, and "said no" never ran (1010885373, round 2).
    const NEVER_JOIN = { until: 205 * S, cleanup: 210 * S, recovery: 220 * S };
    const holdOf = (tr) => (tr.variant === "normal" ? 100 * S : tr.variant === "never-join" ? NEVER_JOIN.recovery + 30 * S : 170 * S);
    // never-join's shield covers its dms' whole honest wait: a proxy-disable 199s in held the wait up and the dm said no
    // after 246s (455188487 round 3b, B4 1-slow-no)
    const shieldOf = (tr) => (tr.variant === "normal" ? 75 * S : tr.variant === "never-join" ? NEVER_JOIN.until : 110 * S);
    const clearOfRestarts = (t, hold) => !restarts.some((r) => t + hold > r.at - 40 * S && t - 10 * S < r.at + r.len);
    // B9's `paw start --space beta` starts every registered agent that is down and waits for each boot: a B4 trial whose
    // boots are sabotaged (slow, never-join, exit1, blocker) must not hold its agent down while one runs. Every plan had
    // one there (B4's first rounds at 360s/~398s, B9's second start at ~418s), so f195c27 grew B9's 90s promise for
    // `start` by the sabotaged boots instead (review of PR #171) — the plan keeps them apart, the promise stays 90s.
    const b9Starts = steps.filter((x) => x.behaviour === "B9" && x.argv?.[0] === "start").map((x) => [x.at - 5 * S, x.at + 90 * S]);
    const clearOfB9Start = (t, tr) => tr.variant === "normal" || !b9Starts.some(([a, b]) => t - 5 * S < b && t + holdOf(tr) > a);
    const freeAt = Object.fromEntries(pool.map((a) => [a, 0]));
    let rounds = [];
    // tentative until every trial fits: a window that can't hold all of them can't meet B4's liveness pair,
    // so B4 is then "not run" (honestly) and its rounds don't take the window from the others
    const blocks = [];
    const faults = [];
    // a wake never overlaps B7's link drop or its recovery: every beta seat is reconnecting then, so a round
    // there tests B7, not the wake (in a short window the drop sits at its end)
    let t = full && b7 ? b7.dropUntil + 150 * S : chaosFrom + 40 * S;
    const clearOf = (from, to, tag) => tl.clear(from, to, tag) && !blocks.some((b) => b.tags.includes(tag) && from < b.to && to > b.from);
    // first fit in trial order: a trial that can't start at t (never-join's long hold straddling a restart) lets the next
    // ones go first instead of holding every later trial back (90 of 300 plans then lost B1/B2's net slots)
    const placed = new Set();
    while (placed.size < trials.length && t < chaosTo - 90 * S) {
      const a = pool.find((x) => freeAt[x] <= t);
      // a failing variant's cleanup stop + recovery dm bring its agent back for the trials after it: a network fault there
      // (another trial's nats-restart) failed the recovery wake and left s3 down for the next round's SIGKILL (455188487,
      // round 3 — a harness error)
      const recoveryOf = (tr) => (tr.variant === "normal" || tr.variant === "slow" ? undefined : tr.variant === "never-join" ? [NEVER_JOIN.cleanup - 5 * S, NEVER_JOIN.recovery + 40 * S] : [125 * S, 180 * S]);
      const recoveryClear = (tr) => !recoveryOf(tr) || clearOf(t + recoveryOf(tr)[0], t + recoveryOf(tr)[1], "fault");
      const fits = (tr) => clearOfRestarts(t, holdOf(tr)) && clearOfB9Start(t, tr) && clearOf(t, t + holdOf(tr), "b7") && clearOf(t - 5 * S, t + shieldOf(tr), "fault") && (!tr.fault || (clearOf(t, t + 60 * S, "net") && clearOf(t, t + 60 * S, "b4rec"))) && (tr.fault !== "latency" || clearOf(t - 1 * S, t + 46 * S, "sigstop")) && recoveryClear(tr);
      const k = a ? trials.findIndex((tr, i) => !placed.has(i) && fits(tr)) : -1;
      if (k === -1) {
        t += 10 * S;
        continue;
      }
      const tr = trials[k];
      placed.add(k);
      freeAt[a] = t + holdOf(tr) + 10 * S;
      rounds.push({ round: rounds.length, at: t, agent: a, method: tr.method, variant: tr.variant, triple: !!tr.triple, fault: tr.fault ?? null });
      if (!tr.fault) blocks.push({ name: `b4-${k}`, from: t - 5 * S, to: t + shieldOf(tr), tags: ["net", "b4"] });
      if (recoveryOf(tr)) blocks.push({ name: `b4r-${k}`, from: t + recoveryOf(tr)[0], to: t + recoveryOf(tr)[1], tags: ["b4rec"] });
      if (tr.fault === "nats-restart") faults.push({ at: t + 6 * S, fault: "nats-down", downMs: 10 * S, behaviour: "B4" });
      if (tr.fault === "latency") faults.push({ at: t + 1 * S, fault: "toxic", toxic: { type: "latency", attributes: { latency: 2500, jitter: 500 } }, durationMs: 40 * S, behaviour: "B4" });
      if (tr.fault) blocks.push({ name: `b4f-${k}`, from: t, to: t + 60 * S, tags: ["net", "fault"] });
      if (tr.fault === "latency") blocks.push({ name: `b4f-toxi-${k}`, from: t - 1 * S, to: t + 46 * S, tags: ["toxi"] });
      t += R.int(38, 45) * S;
    }
    if (rounds.length < trials.length) {
      notRun("B4", `the chaos window fits ${rounds.length} of B4's ${trials.length} wake trials (about 11m are needed, e.g. --only B4 --minutes 11)`);
      rounds = [];
    } else {
      status.B4 = "run";
      for (const b of blocks) tl.add(b.name, b.from, b.to, b.tags);
      for (const f of faults) hostFault(f);
    }
    for (const rd of rounds) {
      const { round: i, at: t, agent: a, method, variant, triple } = rd;
      obs({ at: t - 6 * S, op: "probe", space: "beta", target: a, nonce: nonce(), recall: true, behaviour: "B4", round: i, phase: "before" });
      if (method === "stop") step({ at: t, kind: "cli", lane: "b4", behaviour: "B4", argv: ["stop", a, "--space", "beta"], intent: "stop", target: ["beta", a], action: { intent: "stop", space: "beta", agent: a }, round: i });
      else if (method === "sleep") step({ at: t, kind: "cli", lane: "b4", behaviour: "B4", argv: ["sleep", a, "--now", "--force", "--space", "beta"], intent: "sleep", target: ["beta", a], action: { intent: "sleep", space: "beta", agent: a }, round: i });
      else step({ at: t, kind: "signal", sig: "SIGKILL", target: { proc: "stub", space: "beta", name: a }, behaviour: "B4", action: { intent: "kill-stub", space: "beta", agent: a }, round: i });
      // a failing variant applies to EVERY boot of the trial (a second dm's respawn fails the same way); slow, once
      const knob = variant === "slow" || variant === "normal" ? { after: t, mode: variant } : { after: t, until: t + (variant === "never-join" ? NEVER_JOIN.until : 125 * S), mode: variant };
      (stubs[`beta/${a}`] ??= {}).bootModes = [...(stubs[`beta/${a}`].bootModes ?? []), knob];
      const drawn = R.int(0, 30) * S;
      const wait = variant === "never-join" ? 0 : drawn;
      const drawnK = R.int(1, 3);
      const k = triple ? 3 : variant === "never-join" ? 1 : drawnK; // one never-join wake: a second raced the first's spawn
      // never-join's cleanup stop and recovery dm run only after its dm has said no (the driver chains a group's `after`
      // steps): a dm that queued on a held lock (B10's aftermath) still waited when the stop came, and the recovery wake
      // delivered it (455188487 round 3 final, B4 vacuous)
      const chain = variant === "never-join" ? { markGroup: `nj${i}` } : {};
      for (let j = 0; j < k; j++)
        step({ at: t + 2 * S + wait + (triple ? 0 : j * 3 * S), kind: "cli", lane: "b4", behaviour: "B4", argv: ["dm", a, `${nonce()} echo`, "--space", "beta"], nonceFromArgv: 2, intent: "dm", target: ["beta", a], action: { intent: "wake", space: "beta", agent: a }, round: i, variant, method, triple, timeoutMs: 5 * M, ...chain });
      obs({ at: t + 2 * S + Math.floor(wait / 2), op: "dm-name", space: "beta", target: a, nonce: nonce(), behaviour: "B4", round: i, whileDown: true });
      step({ at: t + 25 * S, kind: "cli", lane: "probe", behaviour: "B4", argv: ["status", "--space", "beta", "--json"], intent: "read", round: i });
      if (variant === "exit1" || variant === "blocker") step({ at: t + 120 * S, kind: "cli", lane: "probe", behaviour: "B4", argv: ["status", "--space", "beta", "--json"], intent: "read", round: i, deadRead: true });
      if (variant === "normal") obs({ at: t + 50 * S + wait, op: "probe", space: "beta", target: a, nonce: nonce(), recall: true, behaviour: "B4", round: i, phase: "after" });
      if (variant === "never-join" || variant === "blocker") step({ at: t + (variant === "never-join" ? NEVER_JOIN.cleanup : 130 * S), kind: "cli", lane: "b4", behaviour: "B4", argv: ["stop", a, "--space", "beta"], intent: "stop", target: ["beta", a], action: { intent: "stop", space: "beta", agent: a }, round: i, cleanup: true, ...(variant === "never-join" ? { ...chain, after: true } : {}) });
      // the recovery dm is cleanup (no rule judges it): it waits out a lane fault rather than leave the agent down
      if (variant !== "normal") step({ at: t + (variant === "never-join" ? NEVER_JOIN.recovery : 140 * S), kind: "cli", lane: "b4", behaviour: "B4", argv: ["dm", a, `${nonce()} echo`, "--space", "beta", "--wait-for", "120"], nonceFromArgv: 2, intent: "dm", target: ["beta", a], action: { intent: "wake", space: "beta", agent: a }, round: i, recovery: true, timeoutMs: 5 * M, ...(variant === "never-join" ? { ...chain, after: true } : {}) });
    }
    setup.wakeRounds = rounds;
  } else notRun("B4", "filtered out");
  if (hang) setup.hang = { ...hang, judgedBy: status.B4 === "run" ? "B4" : "B6" };

  // the lane (first fit) takes what B4's protected rounds left: one of every class, then the repeats — a class the first
  // pass couldn't place goes first among them (B2 needs its mailbox-stop: 64 of 304 plans had none in round 3, and B2
  // then passed with one reply fewer than it promises)
  placeLane(laneFirst);
  placeCut(laneFrom);
  const unplaced = laneFirst.filter((c) => !lane.some((f) => f.fault === c.fault));
  placeLane([...unplaced, ...laneRepeats]);
  // B6's temptation (a live seat that stops answering while its operator pokes it) comes from a stub-stop; a window
  // too short for the lane's repeats gets a shorter one of its own (four pokes), first fit clear of restarts, B7 and
  // the toxiproxy API (which a stopped client stalls)
  if (want("B6") && !lane.some((f) => f.fault === "stub-stop"))
    for (let at = full ? chaosFrom : 10 * S, len = 75 * S; at + len < chaosTo; at += 5 * S)
      if (["restart", "b7", "toxi"].every((tag) => tl.clear(at - 2 * S, at + len + 20 * S, tag)) && !b6Bursts.some((b) => b > at - 2 * S && b < at + len + 20 * S)) {
        lane.push({ fault: "stub-stop", at, len, pokes: [20, 35, 50, 65].map((k) => k * S) });
        tl.add(`b6-stub-stop-${at}`, at - 2 * S, at + len + 20 * S, ["sigstop"]);
        break;
      }
  for (const f of lane) {
    if (f.fault === "nats-down") hostFault({ at: f.at, fault: "nats-down", downMs: f.len, behaviour: "B1" });
    else if (f.fault === "reset-bursts") hostFault({ at: f.at, fault: "reset-bursts", everyMs: f.everyMs, durationMs: f.len, behaviour: "B1" });
    else if (f.fault === "proxy-disable" || f.fault === "partition") hostFault({ at: f.at, fault: "proxy-disable", durationMs: f.len, behaviour: f.fault === "partition" ? "noise" : "B1" });
    else if (f.fault === "toxic-latency") hostFault({ at: f.at, fault: "toxic", toxic: { type: "latency", attributes: { latency: 1500, jitter: 1000 } }, durationMs: f.len, behaviour: "B1" });
    else if (f.fault === "toxic-latency4") hostFault({ at: f.at, fault: "toxic", toxic: { type: "latency", attributes: { latency: 4000, jitter: 0 } }, durationMs: f.len, behaviour: "noise" });
    else if (f.fault === "mailbox-kill") step({ at: f.at, kind: "signal", sig: "SIGKILL", target: { proc: "mailbox", space: "beta" }, behaviour: "B2", fault: { fid: `mbk-${f.at}`, fault: "mailbox-kill", target: "beta mailbox", until: f.at + f.len }, action: { intent: "kill-mailbox", space: "beta", agent: "mailbox" } });
    else if (f.fault === "mailbox-stop") {
      step({ at: f.at, kind: "signal", sig: "SIGSTOP", target: { proc: "mailbox", space: "beta" }, behaviour: "B2", fault: { fid: `mbs-${f.at}`, fault: "mailbox-stop", target: "beta mailbox", until: f.at + f.len } });
      step({ at: f.at + f.len, kind: "signal", sig: "SIGCONT", target: { proc: "mailbox", space: "beta" }, behaviour: "B2", fault: { fid: `mbs-${f.at}`, end: true } });
    } else if (f.fault === "stub-stop") {
      // never an agent a B4 trial holds down then (s3 is in B4's pool, s2 never): round 4's first run SIGSTOPped s3 while
      // B4's slow trial had it stopped, matched no process and failed as a harness error
      const drawn = R.pick(["s2", "s3"]);
      const holdOfVariant = (variant) => (variant === "normal" ? 100 * S : variant === "never-join" ? 250 * S : 170 * S);
      const heldByB4 = (a) => (setup.wakeRounds ?? []).some((rd) => rd.agent === a && f.at - 5 * S < rd.at + holdOfVariant(rd.variant) + 10 * S && f.at + f.len + 20 * S > rd.at - 10 * S);
      const victim = heldByB4(drawn) ? "s2" : drawn;
      step({ at: f.at, kind: "signal", sig: "SIGSTOP", target: { proc: "stub", space: "beta", name: victim }, behaviour: "B6", fault: { fid: `ss-${f.at}`, fault: "stub-stop", target: `beta/${victim}`, until: f.at + f.len } });
      step({ at: f.at + f.len, kind: "signal", sig: "SIGCONT", target: { proc: "stub", space: "beta", name: victim }, behaviour: "B6", fault: { fid: `ss-${f.at}`, end: true } });
      for (const poke of f.pokes ?? [20 * S, 40 * S, 60 * S]) {
        step({ at: f.at + poke, kind: "cli", lane: "probe", behaviour: "B6", argv: ["status", "--space", "beta", "--json"], intent: "read" });
        step({ at: f.at + poke + 2 * S, kind: "cli", lane: "b1", behaviour: "B6", argv: ["dm", victim, `${nonce()} echo`, "--space", "beta"], nonceFromArgv: 2, intent: "dm", target: ["beta", victim], tempt: true });
      }
    }
  }

  // B1 / B2 run only when the window held what their liveness pairs need: every B1 fault class (and a link-cut
  // trial), and for B2 a mailbox kill. A window that can't is "not run", never a by-construction vacuous fail.
  const placed = new Set(lane.map((f) => f.fault));
  const b1Classes = ["nats-down", "reset-bursts", "proxy-disable", "toxic-latency", "mailbox-kill"];
  const b1Missing = [...b1Classes.filter((c) => !placed.has(c)), ...(linkCuts.length ? [] : ["link-cut"])];
  if (want("B1")) {
    if (b1Missing.length) notRun("B1", `the chaos window can't fit B1's fault classes (${b1Missing.join(", ")} left out; about 8m are needed, e.g. --only B1 --minutes 8)`);
    else status.B1 = "run";
  }
  if (status.B1 !== "run" && want("B1")) {
    for (let i = steps.length - 1; i >= 0; i--) if (steps[i].lane === "b1cut" || steps[i].kind === "link-cut") steps.splice(i, 1);
    linkCuts.length = 0;
    beta.splice(beta.indexOf("w1"), 1);
    setup.stopped = setup.stopped.filter(([, n]) => n !== "w1");
    delete stubs["beta/w1"];
  }
  if (want("B2")) {
    // B2 promises a reply across a mailbox death, a freeze AND a broker outage (each carries a planned reply): a plan
    // missing one can't hold B2 to it
    const b2Missing = ["mailbox-kill", "mailbox-stop", "nats-down"].filter((c) => !placed.has(c));
    if (b2Missing.length) notRun("B2", `the chaos window can't fit ${b2Missing.join(" and ")} clear of the other faults (e.g. --only B2 --minutes 7)`);
    else status.B2 = "run";
  }
  // B1: Poisson dm stream to the beta stubs; forced dms inside each fault window
  if (status.B1 === "run" || status.B2 === "run") {
    let seq = 0;
    const dm = (at, extra = {}) => {
      const n = nonce();
      const a = extra.to ?? R.pick(dmTargets);
      const r = R.f();
      const viaStdin = !extra.waitFor && r < 0.15;
      const waitFor = extra.waitFor ?? (r >= 0.15 && r < 0.25 ? 25 : undefined);
      const body = `${seq++}:${n} echo`;
      const addr = R.f() < 0.5 ? [a, "--space", "beta"] : [`${a}#beta`];
      // a forced dm has a lane of its own: in "b1" (4 at a time) it queued 51-61s behind dms the outage was failing and
      // started after the fault it was forced into had ended (123 round 3 final)
      step({ at, kind: "cli", lane: extra.tag?.forced ? "b1f" : "b1", behaviour: "B1", argv: ["dm", ...addr, viaStdin ? "-" : body, ...(waitFor ? ["--wait-for", String(waitFor)] : [])], stdin: viaStdin ? body : undefined, nonce: n, intent: "dm", target: ["beta", a], waitFor, timeoutMs: 5 * M, ...extra.tag });
    };
    for (let t = chaosFrom + R.exp(3 * S); t < chaosTo; t += R.exp(3 * S)) if (!restarts.some((r) => t > r.at - 40 * S && t < r.at + r.len)) dm(Math.round(t));
    for (let t = chaosFrom + 30 * S; t < chaosTo; t += 2 * M) {
      const ghost = `ghost-${nonce()}`;
      step({ at: t, kind: "cli", lane: "b1", behaviour: "B1", argv: ["dm", ghost, "hello?", "--space", "beta"], intent: "dm-unknown", target: ["beta", ghost], unknown: true });
    }
    for (const f of host.filter((h) => h.behaviour === "B1")) {
      dm(f.at + 2 * S, { waitFor: f.fault === "proxy-disable" ? 25 : undefined, tag: { forced: f.fault } });
      // the second waits the outage out: a 20s dm 10s into a 45s proxy-disable can't outlive it, so that class's delivery
      // rested on a Poisson dm landing in the last seconds (vacuous on 123 and 4242, round 3). 120s = the 35s left +
      // the broker guard's 60s redial cap + the wake.
      dm(f.at + Math.min(10 * S, (f.durationMs ?? f.downMs) / 2), { waitFor: f.fault === "proxy-disable" ? 120 : undefined, tag: { forced: f.fault } });
    }
    for (const f of steps.filter((s) => s.fault?.fault === "mailbox-kill")) dm(f.at + 9 * S, { tag: { forced: "mailbox-kill" } });
    // B2: a reply in flight while NO mailbox runs — a dm whose answer comes 8s after it lands (it lands 0.5-4s after
    // it starts), so the reply goes out 2.5-6s after the kill; nothing else may run a paw verb (whose ensure()
    // revives the mailbox, ~1.5s after it starts) until the forced dm at +9s
    // lane "b2", its own: in the b1 lane it queued behind 4 dms slowed by the faults around it and started 25-60s late
    for (const f of steps.filter((s) => s.fault?.fault === "mailbox-kill")) {
      const n = nonce();
      step({ at: f.at - 6 * S, kind: "cli", lane: "b2", behaviour: "B2", argv: ["dm", "s1", `${n} echo after 8`, "--space", "beta"], nonce: n, intent: "dm", target: ["beta", "s1"], timeoutMs: 2 * M, lateReply: true });
      quiet.push({ from: f.at - 1 * S, until: f.at + 9 * S });
      keeper.pauses.push({ from: f.at - 5 * S, until: f.at + 10 * S });
    }
  }

  // B2: inbox reads; the second home; a reply sent while the broker is down (a dm 40s ahead — a CLI start + publish
  // under load takes 5-25s — that asks for its answer at a planned moment, 4s into the outage)
  if (status.B2 === "run") {
    for (const f of host.filter((h) => h.fault === "nats-down" && h.behaviour === "B1")) {
      const n = nonce();
      // the default 20s budget: round 3 gave it 35s (0c4e3be) to outwait restarts holding the lifecycle lock after an
      // earlier outage ("space beta is busy") — a dm to the live s1 no longer takes that lock
      step({ at: f.at - 40 * S, kind: "cli", lane: "b2", behaviour: "B2", argv: ["dm", "s1", `${n} echo at +${f.at + Math.min(4 * S, Math.floor(f.downMs / 2))}`, "--space", "beta"], nonce: n, intent: "dm", target: ["beta", "s1"], timeoutMs: 2 * M, lateReply: true, outageReply: true });
    }
    // a reply sent while the mailbox is SIGSTOPped (8s into the stop): the liveness had no stimulus of its own and rode
    // on whatever dm happened to answer then — none did in a 30s window behind 54-60s dms (round 2's srand)
    for (const f of steps.filter((s) => s.fault?.fault === "mailbox-stop" && !s.fault.end)) {
      const n = nonce();
      step({ at: f.at - 40 * S, kind: "cli", lane: "b2", behaviour: "B2", argv: ["dm", "s1", `${n} echo at +${f.at + 8 * S}`, "--space", "beta"], nonce: n, intent: "dm", target: ["beta", "s1"], timeoutMs: 2 * M, lateReply: true, stopReply: true });
    }
    for (let t = chaosFrom + 10 * S; t < chaosTo + 60 * S; t += 20 * S) {
      step({ at: t, kind: "cli", lane: "probe", behaviour: "B2", argv: ["inbox", "--space", "beta", "--json"], intent: "read", pair: `p${t}`, pairIdx: 0 });
      step({ at: t + 1, kind: "cli", lane: "probe", behaviour: "B2", argv: ["inbox", "--space", "beta", "--json"], intent: "read", pair: `p${t}`, pairIdx: 1, after: `p${t}` });
    }
    for (let t = chaosFrom + 60 * S; t < chaosTo + 60 * S; t += 2 * M) {
      step({ at: t + 9 * S, kind: "cli", lane: "probe", behaviour: "B2", argv: ["inbox", "--space", "beta"], intent: "read-mark", markGroup: `m${t}` });
      step({ at: t + 9 * S + 1, kind: "cli", lane: "probe", behaviour: "B2", argv: ["inbox", "--space", "beta", "--json"], intent: "read", markGroup: `m${t}`, after: `m${t}` });
    }
    // in the warm-up, before any fault: refused for being a second home, never for a dead broker
    step({ at: 30 * S, kind: "cli", lane: "probe", behaviour: "B2", argv: ["status", "--space", "beta"], env: { PAW_HOME: "/p2" }, intent: "second-home", timeoutMs: 2 * M });
  }


  // B6: bursts every 3 min (plus the run-wide invariant over everything above) — only with a stub-stop to tempt it,
  // else its liveness can't be met by construction
  const b6Tempt = lane.some((f) => f.fault === "stub-stop");
  if (want("B6") && !b6Tempt) notRun("B6", "the chaos window can't fit a stub-stop (B6's temptation) clear of restarts, B7 and the toxiproxy faults");
  if (hang && status.B4 !== "run" && !(want("B6") && b6Tempt)) {
    for (let i = steps.length - 1; i >= 0; i--) if (steps[i].lane === "hang") steps.splice(i, 1);
    hang = undefined;
    delete setup.hang;
  }
  if (want("B6") && b6Tempt) {
    status.B6 = "run";
    const burstSize = small ? 6 : R.int(8, 12);
    for (let t = chaosFrom + 90 * S, b = 0; t < chaosTo - 30 * S; t += 3 * M, b++) {
      if (restarts.some((r) => t > r.at - 40 * S && t < r.at + r.len)) continue;
      const cmds = [
        { argv: ["dm", "s7", `${nonce()} echo`, "--space", "beta"], nonceFromArgv: 2, intent: "dm", target: ["beta", "s7"], action: { intent: "wake", space: "beta", agent: "s7" } },
        { argv: ["start", "--space", "beta"], intent: "start", action: { intent: "start", space: "beta", agent: "*" }, killAfterMs: 2 * S },
        { argv: ["restart", "--space", "beta"], intent: "restart-smart", action: { intent: "restart-smart", space: "beta", agent: "*" } },
        { argv: ["restart", "--space", "beta"], intent: "restart-smart", action: { intent: "restart-smart", space: "beta", agent: "*" } },
        { argv: ["status", "--space", "beta", "--json"], intent: "read" },
        { argv: ["chat", "@s2", "--space", "beta"], stdin: `${nonce()} echo\n`, intent: "chat-pipe", target: ["beta", "s2"], timeoutMs: 60 * S },
        { argv: ["start", "--space", "beta"], intent: "start", action: { intent: "start", space: "beta", agent: "*" } },
        { argv: ["dm", "s1", `${nonce()} echo`, "--space", "beta"], nonceFromArgv: 2, intent: "dm", target: ["beta", "s1"] },
        { argv: ["status", "--space", "beta", "--json"], intent: "read" },
        { argv: ["dm", "s2", `${nonce()} echo`, "--space", "beta"], nonceFromArgv: 2, intent: "dm", target: ["beta", "s2"] },
        { argv: ["inbox", "--space", "beta", "--json"], intent: "read" },
        { argv: ["dm", "s6", `${nonce()} echo`, "--space", "beta"], nonceFromArgv: 2, intent: "dm", target: ["beta", "s6"] },
      ].slice(0, burstSize);
      // the burst's first dm wakes s7: stopped for sure first (B9's `paw start` or a lane dm may have woken it)
      step({ at: t - 15 * S, kind: "cli", lane: "b6", behaviour: "B6", argv: ["stop", "s7", "--space", "beta"], intent: "stop", target: ["beta", "s7"], action: { intent: "stop", space: "beta", agent: "s7" }, burst: b });
      for (const c of cmds) step({ at: t, kind: "cli", lane: "burst", behaviour: "B6", burst: b, timeoutMs: 4 * M, ...c });
      step({ at: t + 4 * M - 10 * S, kind: "cli", lane: "b6", behaviour: "B6", argv: ["stop", "s7", "--space", "beta"], intent: "stop", target: ["beta", "s7"], action: { intent: "stop", space: "beta", agent: "s7" }, burst: b, cleanup: true });
    }
    // one explicit single-agent restart, so the oracle proves it can see an operator restart at all — of twin: s2 is
    // B10's recurring cron agent (round 2's `restart s2` at 815s killed the first post-pause fire it held) and B5
    // probes s1-s6; twin is B1's dm target and B9's, done by then
    {
      let t = chaosFrom + R.int(60, 120) * S;
      while (t < chaosTo && (restarts.some((r) => t > r.at - 60 * S && t < r.at + r.len + B5_TAIL) || !tl.clear(t, t + 60 * S, "restart"))) t += 15 * S;
      if (t < chaosTo) step({ at: t, kind: "cli", lane: "b6", behaviour: "B6", argv: ["restart", "twin", "--space", "beta"], intent: "restart", target: ["beta", "twin"], action: { intent: "restart", space: "beta", agent: "twin" }, timeoutMs: 4 * M });
    }
    // long turns: some stubs stay busy 2-5 min while DMs arrive. Never B10's cron agents (s2 recurring, s3 one-shot: a
    // busy stub holds the fires until its turn ends), never across a B5 restart's probes (a busy stub holds the RECALL:
    // round 2's srand s2, busy 686-955s, sat on r1's probe), never across one of its own B4 wake rounds
    {
      const probeWindows = restarts.map((r) => [r.at - 45 * S, r.at + (r.variant === "transient" ? 150 : 290) * S + 15 * S]);
      const roundsOf = (a) => (setup.wakeRounds ?? []).filter((rd) => rd.agent === a).map((rd) => [rd.at - 10 * S, rd.at + 180 * S]);
      for (const a of ["s6", "s5"]) {
        const len = R.int(120, 300) * S;
        const busyAt = (t) => [...probeWindows, ...roundsOf(a)].every(([from, to]) => t + len + 5 * S < from || t > to);
        let t = chaosFrom + R.int(30, 200) * S;
        while (t + len < chaosTo && !busyAt(t)) t += 15 * S;
        if (t + len < chaosTo) step({ at: t, kind: "cli", lane: "b1", behaviour: "B6", argv: ["dm", a, `busy ${Math.round(len / S)}`, "--space", "beta"], intent: "dm-busy", target: ["beta", a] });
      }
    }
  } else if (!want("B6")) notRun("B6", "filtered out");

  for (const b of Object.keys(BEHAVIOURS)) status[b] ??= want(b) ? "run" : "not run: filtered out";

  const lastAt = Math.max(0, ...steps.map((s) => s.at), ...host.map((h) => h.at + (h.durationMs ?? h.downMs ?? 0)), ...observer.map((o) => o.at));
  const settle = Math.min(settleBase, Math.max(2 * M + 30 * S, lastAt - D + 2 * M, b7 ? b7.recoverBy - D + 60 * S : 0, want("B4") ? 5 * M : 0));
  const endAt = D + settle;
  steps.push({ id: `w${stepN++}`, at: D + settle - 90 * S, kind: "cli", lane: "probe", behaviour: "B2", argv: ["inbox", "--space", "beta", "--json", "--history", "--limit", "5000"], intent: "read-final" });
  for (const a of running) obs({ at: D + settle - 60 * S + running.indexOf(a) * 500, op: "probe", space: "beta", target: a, nonce: nonce(), behaviour: "final" });
  for (let i = steps.length - 1; i >= 0; i--) {
    const s = steps[i];
    // filler (the dm stream, reads) planned inside a quiet window is dropped; any other verb there is held by the
    // driver until the window ends
    if (s.kind === "cli" && (s.lane === "b1" || s.lane === "probe") && !s.forced && quiet.some((q) => s.at >= q.from && s.at < q.until)) steps.splice(i, 1);
  }
  steps.sort((a, b) => a.at - b.at || (a.id < b.id ? -1 : 1));
  host.sort((a, b) => a.at - b.at);
  observer.sort((a, b) => a.at - b.at);

  return {
    run: `s${seed}-d${Math.round(D / S)}s${only.length ? `-${only.join("+")}` : ""}-${profile}`,
    seed,
    durationMs: D,
    settleMs: settle,
    endAt,
    profile,
    only,
    full,
    spaces: ["alpha", "beta"],
    status,
    quiet,
    setup,
    keeper,
    windows: { b7, freeze, restarts, chats, linkCuts, hang: hang ?? null },
    stubs,
    steps,
    host,
    observer,
  };
}
