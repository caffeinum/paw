/**
 * The mesh's own answer to "is <name> running?" — its presence roster, read once.
 *
 * The manager's ps only knows the agents THIS manager spawned. Since cotal 0.49 a stopped manager
 * spares its agents, so after a manager restart a fully working agent can be on the mesh, heartbeating
 * and answering DMs, while ps is empty. Deciding liveness from ps alone made `paw chat @evals` try to
 * start a second copy of a running agent (the two-writer guard refused it, 2026-10-05). The roster is
 * the second witness.
 */
import { CotalEndpoint, type Presence } from "@cotal-ai/core";
import { standInActorFor } from "./sleep-state.ts";
import { meshTls } from "./server.ts";
import { presenceIsLive } from "./ux.ts";

/** How recent a presence heartbeat must be to count as a running agent. cotal heartbeats every 2s; a
 *  record older than this is a process that stopped without publishing `offline`. */
export const ROSTER_FRESH_MS = 15_000;

const LIVE = new Set(["idle", "working", "waiting"]);

/** `host` / `machine`: the card's `meta.host` (raw hostname) and `meta.machine` (its name) — the
 *  machine that launched it (src/host-stamp.ts), when the card says. */
export type RosterEntry = { id: string; status: string; ts: number; host?: string; machine?: string };

const metaString = (meta: Record<string, unknown> | undefined, k: string): string | undefined => {
  const v = meta?.[k];
  return typeof v === "string" && v.trim() ? v.trim() : undefined;
};

/** Is this presence record a running agent right now? Live status AND a fresh heartbeat. Pure. */
export function presenceLive(p: { status: string; ts: number }, now: number, freshMs = ROSTER_FRESH_MS): boolean {
  const age = now - p.ts;
  return LIVE.has(p.status) && age < freshMs && age > -freshMs;
}

/** A `paw sleep` stand-in holds the sleeping agent's NAME on the roster (so a DM can wake it) under its
 *  own actor (a persisted nkey on a remote space). It is not the agent: reading it as live would mean never waking anything. Pure. */
export function isStandIn(space: string, name: string, cardId: string): boolean {
  const actor = standInActorFor(space, name);
  return !!actor && (cardId === actor || cardId.endsWith(`.${actor}`));
}

/** Pick, per wanted name, the best roster record: a live one over an offline one, newest first. Stand-ins
 *  are dropped. Pure — the I/O is in {@link readMeshRoster}. */
export function pickRoster(space: string, roster: Presence[], want: Set<string>, now: number): Map<string, RosterEntry> {
  const out = new Map<string, RosterEntry>();
  for (const p of roster) {
    const name = p.card.name;
    if (!want.has(name) || isStandIn(space, name, p.card.id)) continue;
    const cur = out.get(name);
    const rank = (e: { status: string; ts: number }) => (presenceLive(e, now) ? 2 : presenceIsLive(e.status) ? 1 : 0);
    const host = metaString(p.card.meta, "host");
    const machine = metaString(p.card.meta, "machine");
    const next = { id: p.card.id, status: p.status, ts: p.ts, ...(host ? { host } : {}), ...(machine ? { machine } : {}) };
    if (!cur || rank(next) > rank(cur) || (rank(next) === rank(cur) && next.ts > cur.ts)) out.set(name, next);
  }
  return out;
}

/**
 * The live AGENTS on the roster that no other source of a status row covers (`known`: registered,
 * manager-listed, foreground). A seat the manager launched and then dropped, or one born under a name
 * paw never registered, is on the mesh and in nobody's table — and a dashboard that omits a live agent
 * answers the wrong question (#96). On a REMOTE space only the ones whose card says THIS machine
 * launched them: another machine's agents are its own `paw status`'s rows. Pure.
 */
export function liveUnlistedAgents(
  space: string,
  roster: Presence[],
  known: Set<string>,
  o: { remote: boolean; local: { host: string; name: string } },
  now: number,
): Map<string, RosterEntry & { harness?: string }> {
  const out = new Map<string, RosterEntry & { harness?: string }>();
  for (const p of roster) {
    const name = p.card.name;
    if (p.card.kind !== "agent" || known.has(name) || isStandIn(space, name, p.card.id) || !presenceLive(p, now)) continue;
    const host = metaString(p.card.meta, "host");
    const machine = metaString(p.card.meta, "machine");
    if (o.remote && !(host ? host === o.local.host : machine === o.local.name)) continue;
    const harness = metaString(p.card.meta, "connector");
    const next = { id: p.card.id, status: p.status, ts: p.ts, ...(host ? { host } : {}), ...(machine ? { machine } : {}), ...(harness ? { harness } : {}) };
    const cur = out.get(name);
    if (!cur || next.ts > cur.ts) out.set(name, next);
  }
  return out;
}

/** One snapshot of the whole presence roster. Waits for the presence watch's initial snapshot (a KV
 *  read, not a heartbeat wait). A snapshot that times out may be partial, so it only ever says
 *  "running", never "not running". */
export async function readRosterSnapshot(space: string, server: string, creds: string | undefined, timeoutMs = 2500): Promise<Presence[]> {
  const ep = new CotalEndpoint({
    space,
    servers: server,
    creds,
    ...meshTls(space),
    channels: [],
    consume: false,
    registerPresence: false,
    watchPresence: true,
    card: { name: "paw-roster", kind: "endpoint" },
  });
  ep.on("error", () => {});
  await ep.start();
  try {
    await ep.waitForPresenceSnapshot(timeoutMs);
    return ep.getRoster();
  } finally {
    await ep.stop().catch(() => {});
  }
}

/** Read the presence roster for `want` names (see {@link readRosterSnapshot}). */
export async function readMeshRoster(
  space: string,
  server: string,
  creds: string | undefined,
  want: Set<string>,
  timeoutMs = 2500,
): Promise<Map<string, RosterEntry>> {
  if (want.size === 0) return new Map();
  return pickRoster(space, await readRosterSnapshot(space, server, creds, timeoutMs), want, Date.now());
}
