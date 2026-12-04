/**
 * Publish a chat message whose id the CALLER owns, so a retry is the same message.
 *
 * cotal's `unicast` / `multicast` mint the message id inside the call and only hand it back on success.
 * A publish whose JetStream ack timed out (nats.js `TimeoutError`, message `timeout` — the bare
 * `! timeout` paw chat printed after a send on a flaky link, team2027 2026-10-27) may or may not have
 * been stored, and the caller never learned its id: re-sending through `unicast` mints a new id, which
 * the broker cannot dedupe, so a retry could deliver the message twice.
 *
 * This builds the exact message `unicast` / `multicast` build and publishes it on the same subject with
 * `msgID = message id` — the stream's duplicate window (2 min on the DM and chat streams) collapses a
 * re-publish of a copy that did land. cotal keeps the JetStream client private (`conn.js`); reading it is the one
 * coupling here, checked loud (upstream gap: `unicast`/`multicast` should accept `opts.id`).
 */
import { randomUUID } from "node:crypto";
import { chatSubject, isConcreteChannel, parsePrincipalKey, unicastSubject, type CotalMessage } from "@cotal-ai/core";

/** The stream duplicate window both the DM and chat streams are created with (cotal backup-config). */
export const DEDUP_WINDOW_MS = 2 * 60_000;

/** The slice of a cotal Endpoint this needs — public fields plus the private `conn.js` JetStream client. */
export interface PublishingEndpoint {
  readonly space: string;
  readonly card: { id: string; name: string; role?: string; owner?: string; actor?: string };
}

interface JsPublisher {
  publish(subject: string, data: string, opts: { msgID: string }): Promise<{ seq: number; duplicate?: boolean }>;
}

export interface PublishAck {
  seq: number;
  /** The broker already had this msgID — an earlier attempt did land. */
  duplicate: boolean;
}

/** Refused BEFORE any publish was issued: no copy can have landed (the outbox's dedup warning skips it). */
export class NotPublishedError extends Error {
  override name = "NotPublishedError";
}

/** The broker answered that no stream holds the subject (JetStream's 503 / "no responders"): nothing was stored. */
const NOT_STORED_RE = /no responders|\b503\b|no stream|stream not found|jetstream is not enabled/i;

/**
 * Could a publish that failed with `e` still have been stored? Pure. No when it was never issued
 * ({@link NotPublishedError}, or paw's broker guard refusing it unsent) or when the broker said no stream takes
 * it; yes for everything else — above all an ack that timed out or a link that dropped after the bytes went out,
 * where only a later ack of the same msgID can tell.
 */
export function mayHaveLanded(e: Error): boolean {
  if (e instanceof NotPublishedError) return false;
  if (/paw broker guard: not sent/.test(String((e.cause as Error | undefined)?.message ?? ""))) return false;
  return !NOT_STORED_RE.test(e.message);
}

/** cotal ≥0.192 keeps every connection handle on the private `conn` state (`ConnectionState`): `nc` and
 *  `js` are set together on connect and cleared together in the rebuild window. */
function jsOf(ep: PublishingEndpoint): JsPublisher {
  const conn = (ep as unknown as { conn?: { nc?: object; js?: JsPublisher } }).conn;
  if (typeof conn !== "object" || conn === null) throw new Error("paw: cotal's Endpoint has no `conn` state — paw's retry-safe publish (src/mesh-publish.ts) needs a new hook");
  if (conn.js) return conn.js;
  if (conn.nc) throw new Error("paw: cotal's Endpoint is connected but has no `conn.js` JetStream client — paw's retry-safe publish (src/mesh-publish.ts) needs a new hook");
  // cotal's own wording for the window with no connection.
  throw new NotPublishedError("reconnecting - try again shortly");
}

function sender(ep: PublishingEndpoint): { owner: string; actor: string } {
  const p = parsePrincipalKey(ep.card.id);
  if (!p) throw new Error(`paw: this endpoint's id "${ep.card.id}" is not an <owner>.<actor> principal`);
  return p;
}

/** A DM to `to` (a principal id), shaped exactly like cotal's `unicast`. Not yet sent. */
export function draftDm(ep: PublishingEndpoint, to: string, text: string, now = Date.now()): CotalMessage {
  if (!parsePrincipalKey(to)) throw new Error(`unicast: "${to}" is not a valid recipient principal <owner>.<actor>`);
  return { id: randomUUID(), ts: now, space: ep.space, from: { id: ep.card.id, name: ep.card.name, role: ep.card.role }, to, parts: [{ kind: "text", text }] } as CotalMessage;
}

/** A channel post, shaped exactly like cotal's `multicast`. Not yet sent. */
export function draftPost(ep: PublishingEndpoint, channel: string, text: string, now = Date.now()): CotalMessage {
  if (!isConcreteChannel(channel)) throw new Error(`cannot publish to wildcard channel "${channel}" - pick a concrete sub-channel`);
  return { id: randomUUID(), ts: now, space: ep.space, from: { id: ep.card.id, name: ep.card.name, role: ep.card.role }, channel, parts: [{ kind: "text", text }] } as CotalMessage;
}

/** Publish a drafted message (again, possibly). Same id → the broker stores it at most once. */
export async function publishDraft(ep: PublishingEndpoint, msg: CotalMessage): Promise<PublishAck> {
  const m = msg as CotalMessage & { to?: string; channel?: string };
  const me = sender(ep);
  let subject: string;
  if (m.to) {
    const r = parsePrincipalKey(m.to);
    if (!r) throw new Error(`unicast: "${m.to}" is not a valid recipient principal <owner>.<actor>`);
    subject = unicastSubject(ep.space, r.owner, r.actor, me.owner, me.actor);
  } else if (m.channel) subject = chatSubject(ep.space, me.owner, me.actor, m.channel);
  else throw new Error("paw: a drafted message names neither a recipient nor a channel");
  const ack = await jsOf(ep).publish(subject, JSON.stringify(msg), { msgID: msg.id });
  return { seq: ack.seq, duplicate: ack.duplicate === true };
}
