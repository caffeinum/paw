// Shared, pure readers over the merged event stream. Oracles read ONLY the event log: CLI exit/stdout/
// stderr, observer messages + roster, stub receipts, and the process table.

export const NONCE = /\b(n[0-9a-z]{6,})\b/;
export const nonceOf = (s) => NONCE.exec(s ?? "")?.[1] ?? null;

export function index(events, plan) {
  const ix = { events, plan, clis: [], byCid: new Map(), recv: [], send: [], boots: [], exits: [], ready: [], mutes: [], obsMsg: [], obsSend: [], obsMark: [], roster: [], ps: [], faults: [], actions: [], chat: {}, misc: [] };
  const openFaults = new Map();
  const openActions = new Map();
  for (const e of events) {
    switch (e.kind) {
      case "cli.start": {
        const c = { ...e, start: e.t, end: null, exit: undefined };
        ix.clis.push(c);
        ix.byCid.set(e.cid, c);
        break;
      }
      case "cli.end": {
        const c = ix.byCid.get(e.cid);
        if (c) Object.assign(c, { end: e.t, exit: e.exit, signal: e.signal, killed: e.killed, ms: e.ms, stdout: e.stdout ?? "", stderr: e.stderr ?? "" });
        break;
      }
      case "stub.recv":
        ix.recv.push(e);
        break;
      case "stub.send":
        ix.send.push(e);
        break;
      case "stub.boot":
        ix.boots.push(e);
        break;
      case "stub.exit":
        ix.exits.push(e);
        break;
      case "stub.ready":
        ix.ready.push(e);
        break;
      case "stub.mute":
        ix.mutes.push(e);
        break;
      case "obs.msg":
        ix.obsMsg.push(e);
        break;
      case "obs.send":
        ix.obsSend.push(e);
        break;
      case "obs.mark":
        ix.obsMark.push(e);
        break;
      case "obs.roster":
        ix.roster.push(e);
        break;
      case "ps.sample":
        ix.ps.push(e);
        break;
      case "fault.begin": {
        const f = { fid: e.fid, fault: e.fault, target: e.target, params: e.params ?? {}, behaviour: e.behaviour, begin: e.t, end: null, until: e.until ?? null };
        ix.faults.push(f);
        openFaults.set(e.fid, f);
        break;
      }
      case "fault.end": {
        const f = openFaults.get(e.fid);
        if (f) f.end = e.t;
        break;
      }
      case "action.begin": {
        const a = { aid: e.aid, intent: e.intent, space: e.space, agent: e.agent, begin: e.t, end: null };
        ix.actions.push(a);
        openActions.set(e.aid, a);
        break;
      }
      case "action.end": {
        const a = openActions.get(e.aid);
        if (a) a.end = e.t;
        break;
      }
      case "chat.start":
      case "chat.type":
      case "chat.quit":
      case "chat.end":
      case "chat.retry":
      case "pty.screen":
        (ix.chat[e.session] ??= []).push(e);
        break;
      default:
        ix.misc.push(e);
    }
  }
  const last = events.at(-1)?.t ?? 0;
  // an instantaneous fault (a SIGKILL) has no end event: its window is the plan's `until`
  for (const f of ix.faults) f.end ??= f.until ?? last;
  for (const a of ix.actions) a.end ??= last;
  ix.t0 = events.find((e) => e.kind === "phase" && e.name === "chaos")?.t0;
  ix.endAt = events.find((e) => e.kind === "phase" && e.name === "chaos")?.endAt ?? last;
  ix.lastFaultEnd = Math.max(0, ...ix.faults.map((f) => f.end));
  return ix;
}

/** Receipts of a nonce, split the way an agent can tell them apart: a FIRST delivery (no redelivery or
 *  repeat marker cotal puts on a re-delivered message) is a distinct message; marked ones are the same
 *  message delivered again. `live` is every receipt but a pull-only `(history)` replay; `again` is what the
 *  agent saw MORE than once: every live receipt after its first, marked or not (a lone receipt marked
 *  "redelivered" — its first JetStream delivery never reached the agent — is still the only time the agent
 *  saw it, so it is not a repeat). */
export function receipts(ix, nonce, pred = () => true) {
  const all = ix.recv.filter((r) => r.nonce === nonce && pred(r));
  const live = all.filter((r) => !r.historical);
  const first = live.filter((r) => !r.redelivery && !r.repeat);
  return { all, live, first, again: live.slice(1) };
}

/** "Once", as the agent sees it — the one definition every oracle that claims "exactly once" uses:
 *  ONE distinct message, and at most REDELIVERY_BOUND more copies of it, each carrying cotal's re-delivery
 *  marker ("(redelivered, delivery N…)" / "…may be a repeat."). That tolerance is deliberate and bounded: cotal's
 *  hand-off to the agent is at-least-once, and re-injects a message whose earlier hand-off it could not confirm
 *  (a fault mid-turn), marked so the agent can tell. A second UNMARKED copy (a second message) or a third copy of
 *  any kind is a failure. Pull-only `(history)` replays are not deliveries. Returns null when it holds. */
export const REDELIVERY_BOUND = 1;
/** The share of messages cotal may re-deliver over a run (B1's "fewer than 2% re-deliveries"), and of a chat session's
 *  lines whose first hand-off never reached the agent (B3 `2-redelivered`): cotal's at-least-once recovery, bounded, so
 *  a seat that loses hand-offs systematically still fails. */
export const REDELIVERY_RATE_BOUND = 0.02;
export function notOnce(r) {
  if (r.first.length > 1) return `${r.first.length} distinct messages`;
  if (r.live.length > 1 + REDELIVERY_BOUND) return `${r.live.length} deliveries (at most ${1 + REDELIVERY_BOUND}, the extra one marked as re-delivered)`;
  return null;
}

export const ref = (e) => (e ? `${e.src ?? ""}:${e.kind ?? ""}@${e.t}${e.cid ? `#${e.cid}` : e.step ? `#${e.step}` : ""}` : "?");
export const within = (t, a, b) => t >= a && t <= b;
export const overlaps = (a0, a1, b0, b1) => a0 <= b1 && a1 >= b0;

/** ps samples as (t, procs) — and per (space,name) stub incarnations. */
export function stubIncarnations(ix) {
  const inc = new Map(); // key pid:start → {space, name, pid, start, first, last}
  for (const s of ix.ps) for (const p of s.procs) {
    if (p.role !== "stub" || !p.COTAL_NAME) continue;
    const k = `${p.pid}:${p.start}`;
    const i = inc.get(k) ?? { space: p.COTAL_SPACE, name: p.COTAL_NAME, pid: p.pid, start: p.start, first: s.t, last: s.t, stats: new Set() };
    i.last = s.t;
    i.stats.add(p.stat);
    inc.set(k, i);
  }
  const list = [...inc.values()];
  // when an incarnation vanished: between its last sample and the next sample
  const times = ix.ps.map((s) => s.t);
  for (const i of list) {
    const nxt = times.find((t) => t > i.last);
    i.goneBy = nxt ?? null;
  }
  return list;
}

export function procsAt(ix, t) {
  let best = null;
  for (const s of ix.ps) {
    if (s.t <= t) best = s;
    else break;
  }
  return best?.procs ?? [];
}

export function stubPidsAt(ix, t, space, name) {
  return procsAt(ix, t).filter((p) => p.role === "stub" && p.COTAL_SPACE === space && p.COTAL_NAME === name);
}

/** Longest stretch (ms) during which pred(sample) held for consecutive samples. Returns [ms, from]. */
export function longestRun(samples, pred) {
  let best = [0, null];
  let from = null;
  let prevT = null;
  for (const s of samples) {
    if (pred(s)) {
      if (from === null) from = s.t;
      const len = s.t - from;
      if (len > best[0]) best = [len, from];
    } else from = null;
    prevT = s.t;
  }
  void prevT;
  return best;
}

export function parseJson(s) {
  try {
    return JSON.parse(s);
  } catch {
    const i = s.indexOf("{");
    const j = s.indexOf("[");
    const k = i === -1 ? j : j === -1 ? i : Math.min(i, j);
    if (k > 0) {
      try {
        return JSON.parse(s.slice(k));
      } catch {}
    }
    return undefined;
  }
}

export function statusRows(cli) {
  const j = parseJson(cli.stdout ?? "");
  if (!j) return undefined;
  if (Array.isArray(j)) return j;
  if (Array.isArray(j.rows)) return j.rows;
  if (Array.isArray(j.agents)) return j.agents;
  return undefined;
}

export function verdict(id, key, { violations, liveness, livenessOk, evidence = [] }) {
  return { id, key, verdict: violations.length ? "fail" : livenessOk ? "pass" : "vacuous", liveness, violations: violations.slice(0, 200), violationCount: violations.length, evidence: evidence.slice(0, 50) };
}

export const isDm = (c) => c.argv?.[0] === "dm";
export const dmTarget = (c) => c.target ?? null;

/** Manager process TREES of a space in one ps sample: a node wrapper and its child count as one tree. */
export function managerTrees(procs, space) {
  const mine = procs.filter((p) => p.role === "manager" && p.space === space);
  const pids = new Set(mine.map((p) => p.pid));
  return mine.filter((p) => !pids.has(p.ppid));
}

/** Incarnations (pid:start) of any role, keyed by a caller-chosen identity. */
export function incarnations(ix, pick) {
  const inc = new Map();
  for (const s of ix.ps)
    for (const p of s.procs) {
      const who = pick(p);
      if (!who) continue;
      const k = `${who}|${p.pid}:${p.start}`;
      const i = inc.get(k) ?? { who, pid: p.pid, start: p.start, first: s.t, last: s.t, stats: [] };
      i.last = s.t;
      i.stats.push([s.t, p.stat]);
      inc.set(k, i);
    }
  const times = ix.ps.map((s) => s.t);
  const lastSample = times.at(-1) ?? 0;
  for (const i of inc.values()) {
    i.goneBy = times.find((t) => t > i.last) ?? null;
    i.alive = i.last === lastSample;
  }
  return [...inc.values()];
}

export const stubKey = (p) => (p.role === "stub" && p.COTAL_NAME ? `${p.COTAL_SPACE}/${p.COTAL_NAME}` : null);

/** The sample nearest at-or-before t. */
export function sampleAt(ix, t) {
  let best = null;
  for (const s of ix.ps) {
    if (s.t <= t) best = s;
    else break;
  }
  return best;
}

export const obsAcks = (ix, nonce) => ix.obsMsg.filter((m) => (m.text ?? "").startsWith(`ACK ${nonce}`));
export const planObs = (ix, stepId) => (ix.plan.observer ?? []).find((o) => o.id === stepId);
