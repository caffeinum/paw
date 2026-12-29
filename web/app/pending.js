/**
 * Whether a pending (optimistic) send has been echoed back by the server, and can therefore be retired.
 *
 * Its own module because getting it wrong is INVISIBLE in the good direction and permanent in the bad
 * one: a row that is never retired sits under the real message as a second copy that no reload clears,
 * which is exactly what shipped for channel posts (reported 2026-08-06).
 *
 * The subtlety is that the two destinations echo in different SHAPES, in different arrays:
 *
 *   DM      → `state.messages`        `{ dir: "out", to: "agent", text, ts }`
 *   channel → `state.channelMessages` `{ from: "you", channel: "team2027", text, ts }`
 *
 * A channel entry carries no direction and no recipient at all — the sender is in `from` and the
 * destination is in `channel` — so the single `dir === "out" && to === …` test that works for a DM can
 * never match a channel post, and silently never retires it.
 *
 * Identity is (destination, exact text), because `Entry` carries no message id on the wire. Two
 * identical messages sent to the same place in quick succession therefore reconcile against each
 * other's echo; that costs one optimistic row retiring early, which is invisible, whereas the
 * alternative — matching on nothing and keeping both — is the duplicate this exists to prevent.
 *
 * `after` (optional): the newest ts of an identical send ALREADY on screen when this one was made.
 * Without it, resending "ok" matches the earlier "ok" and the row retires before the server has even
 * answered — and if that send then fails, the failure lands on a row nobody renders. With it, only an
 * echo newer than that one counts. A server ts compared with a server ts, so no clock skew.
 */
export function isEchoed(pending, messages, channelMessages) {
  const to = String(pending.to ?? "");
  const fresh = (m) => pending.after === undefined || (m.ts ?? 0) > pending.after;
  if (to.startsWith("#")) {
    const channel = to.slice(1);
    return (channelMessages ?? []).some((m) => m.channel === channel && m.from === "you" && m.text === pending.text && fresh(m));
  }
  return (messages ?? []).some((m) => m.dir === "out" && m.to === to && m.text === pending.text && fresh(m));
}

/** The `after` stamp for a new pending DM to `to`: the newest identical echo already present, or undefined. */
export function priorEcho(to, text, messages) {
  let after;
  for (const m of messages ?? []) if (m.dir === "out" && m.to === to && m.text === text && (after === undefined || m.ts > after)) after = m.ts;
  return after;
}

/** The pending rows that survive a reconcile. An un-echoed send stays: in flight, or failed and the operator's only
 *  handle to retry it. A FAILED row whose own echo arrived did land (the answer was slow, not the send), so it goes —
 *  told apart from an earlier identical send only by its `after` stamp, so a failed row without one always stays. */
export function survivingPending(pending, messages, channelMessages) {
  return pending.filter((p) => (p.state === "failed" && !("after" in p)) || !isEchoed(p, messages, channelMessages));
}
