/**
 * The agent NAME behind a mesh id, for rendering where "you" sent a DM — from authenticated records only:
 * the peer ledger (src/peer-ledger.ts: ids seen on the roster or sending), else a sleep stand-in paw
 * itself raised (src/sleep-state.ts). An id neither knows stays unnamed — never guessed.
 *
 * Why stand-ins need their own branch: a DM to a sleeping agent's name resolves to its stand-in (the
 * sleep host wakes the agent and re-delivers it), and the ledger deliberately never records stand-ins
 * (they are not the agent: recording them would make the stale-id forwarder and `isOldInstance` treat
 * them as incarnations). Once the stand-in is lowered nothing else names that id, and every inbox showed
 * the DM as a conversation with a raw `local.<nkey>` (2026-12-16).
 */
import { cachedLedger, type Ledger } from "./peer-ledger.ts";
import { standInActor, standInNameOf } from "./sleep-state.ts";

/** Open-mesh stand-in actor → name over every ledger name, built once per ledger read ({@link cachedLedger}
 *  hands back the same object until the file changes). */
const openActors = new WeakMap<Ledger, Map<string, string>>();

function openStandInActors(space: string, ledger: Ledger): Map<string, string> {
  let m = openActors.get(ledger);
  if (!m) {
    m = new Map();
    for (const { name } of Object.values(ledger)) m.set(standInActor(space, name), name);
    openActors.set(ledger, m);
  }
  return m;
}

export function recipientName(space: string, id: string): string | undefined {
  const ledger = cachedLedger(space);
  const known = ledger[id]?.name;
  if (known) return known;
  return standInNameOf(space, id, () => openStandInActors(space, ledger));
}
