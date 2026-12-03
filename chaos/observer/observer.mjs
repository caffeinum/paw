// The independent observer: a plain human peer named `observer` in every chaos space, built on
// @cotal-ai/core from npm (NOT paw's code), dialing the broker DIRECTLY (nats:4222) so toxiproxy faults never
// blind it. It logs every message it receives and the roster every 2s, and sends the probes / by-name DMs /
// old-id DMs the plan schedules for it. It decides nothing: the oracles read its events.
import { readFileSync, existsSync } from "node:fs";
import { CotalEndpoint } from "@cotal-ai/core";
import { eventWriter, OUT_DIR } from "./lib/events.mjs";

const SERVER = process.env.CHAOS_OBSERVER_SERVER || "nats://nats:4222";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
while (!existsSync(`${OUT_DIR}/plan.json`)) await sleep(500);
const plan = JSON.parse(readFileSync(`${OUT_DIR}/plan.json`, "utf8"));
const emit = eventWriter("observer.jsonl", "observer");
const text = (m) => (m.parts ?? []).map((p) => (p.kind === "text" ? p.text : "")).join("\n");

const eps = {};
/** name → ids in first-seen order, per space: what "the id I last saw for x" means to a peer. */
const seen = {};
const marks = {};
async function connect(space) {
  for (;;) {
    try {
      const ep = new CotalEndpoint({ space, servers: SERVER, channels: [], registerPresence: true, consume: true, watchPresence: true, card: { name: "observer", kind: "endpoint" } });
      ep.on("message", (m, delivery, meta) => {
        // ack every copy: an unacked copy is redelivered by the broker, which would read as a second message
        try {
          delivery?.ack?.();
        } catch {}
        if (m.from?.id === ep.ref?.().id) return;
        emit("obs.msg", { space, id: m.id, fromName: m.from?.name, fromId: m.from?.id, to: m.to ?? null, channel: m.channel ?? null, historical: !!meta?.historical, deliveryCount: meta?.deliveryCount ?? null, text: text(m).slice(0, 4000) });
      });
      ep.on("error", (e) => emit("obs.error", { space, error: String(e?.message ?? e).slice(0, 300) }));
      ep.on("warning", () => {});
      await ep.start();
      eps[space] = ep;
      emit("obs.up", { space, id: ep.ref().id });
      return;
    } catch (e) {
      emit("obs.error", { space, error: `start: ${String(e?.message ?? e).slice(0, 300)}` });
      await sleep(2000);
    }
  }
}
await Promise.all(plan.spaces.map(connect));

function sampleRoster() {
  for (const [space, ep] of Object.entries(eps)) {
    let roster;
    try {
      roster = ep.getRoster();
    } catch (e) {
      emit("obs.error", { space, error: `roster: ${e.message}` });
      continue;
    }
    const peers = roster.map((p) => ({ name: p.card.name, id: p.card.id, kind: p.card.kind, role: p.card.role ?? null, status: p.status }));
    const s = (seen[space] ??= {});
    for (const p of peers) {
      const ids = (s[p.name] ??= []);
      if (!ids.includes(p.id)) ids.push(p.id);
    }
    emit("obs.roster", { space, peers });
  }
}
setInterval(sampleRoster, 2000);
sampleRoster();

// the live instance: a restarted agent's old presence can linger on the roster as offline next to the new one
const currentId = (space, name) => {
  const mine = (eps[space]?.getRoster() ?? []).filter((p) => p.card.name === name && p.card.kind === "agent");
  return (mine.filter((p) => p.status !== "offline").at(-1) ?? mine.at(-1))?.card.id;
};
const lastKnownId = (space, name) => seen[space]?.[name]?.at(-1);

async function send(step, toId, via) {
  const ep = eps[step.space];
  const body = step.text ?? (step.recall ? `RECALL ${step.nonce}` : `${step.nonce} echo`);
  const base = { space: step.space, step: step.id, op: step.op, target: step.target, nonce: step.nonce, toId: toId ?? null, via, text: body };
  if (!toId) return emit("obs.send", { ...base, ok: false, error: "no id known for the target" });
  try {
    const m = await ep.unicast(toId, body);
    emit("obs.send", { ...base, ok: true, msgId: m.id });
  } catch (e) {
    emit("obs.send", { ...base, ok: false, error: String(e?.message ?? e).slice(0, 300) });
  }
}

async function run(step) {
  switch (step.op) {
    case "probe": // DM the target's CURRENT instance; it answers ACK <nonce>
      return send(step, currentId(step.space, step.target), "roster");
    case "dm-name": {
      // by name, as a peer would: the live instance if there is one, else the last id it was seen under
      const cur = currentId(step.space, step.target);
      return send(step, cur ?? lastKnownId(step.space, step.target), cur ? "roster" : "last-known");
    }
    case "mark-id": {
      const id = currentId(step.space, step.target);
      marks[step.label] = id;
      return emit("obs.mark", { space: step.space, step: step.id, target: step.target, label: step.label, markedId: id ?? null });
    }
    case "dm-marked":
      return send(step, marks[step.label], `mark:${step.label}`);
    default:
      throw new Error(`observer: unknown plan op ${step.op}`);
  }
}

while (!existsSync(`${OUT_DIR}/t0.json`)) await sleep(500);
const { t0 } = JSON.parse(readFileSync(`${OUT_DIR}/t0.json`, "utf8"));
emit("obs.t0", { t0 });
const steps = [...(plan.observer ?? [])].sort((a, b) => a.at - b.at);
for (const step of steps) {
  const wait = t0 + step.at - Date.now();
  if (wait > 0) await sleep(wait);
  run(step).catch((e) => emit("obs.error", { step: step.id, error: String(e?.message ?? e).slice(0, 300) }));
}
await sleep(Math.max(0, t0 + plan.endAt - Date.now()));
emit("obs.done", {});
setInterval(() => {}, 1 << 30);
