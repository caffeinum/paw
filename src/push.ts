/**
 * Web Push for the phone chat (`/m`, docs/notes/web.md "Push"): the VAPID key, the subscription store,
 * and the sender. Hand-rolled on node:crypto (RFC 8291 aes128gcm + RFC 8292 VAPID) — no dependency,
 * same as paw's own websocket server; `check:web-push` pins it to RFC 8291's worked example.
 *
 * Everything lives under `spaces/<s>/push/` (0700): `vapid.json` and `subscriptions.json`, both 0600.
 * A wrong mode is refused, never repaired: the private key signs pushes to the operator's phone.
 * The private key never leaves this module, and no endpoint is ever logged (it is a bearer URL).
 */
import { createECDH, createCipheriv, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";
import { closeSync, existsSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeSync } from "node:fs";
import { join } from "node:path";
import { spaceDir } from "./addressing.ts";
import { withFileLock } from "./lock.ts";
import { preview as previewText } from "../web/app/m-model.js";
import type { Entry } from "./feed.ts";

export const PREVIEW_MAX = 120;
const MAX_SUBSCRIPTIONS = 10;
const TTL_S = 86_400;
const RECORD_SIZE = 4096;
/** A push for a chat the phone has on screen is dropped only while that report is this fresh: a
 *  backgrounded phone's socket can linger for minutes, and it must not mute every notification. */
export const PRESENCE_FRESH_MS = 40_000;

/** The push services browsers hand out endpoints on. Anything else is refused: the daemon POSTs to
 *  whatever URL a subscription names, so an open list would be a request forger on the tailnet. */
const PUSH_HOSTS = [/^web\.push\.apple\.com$/, /^[a-z0-9-]+\.push\.apple\.com$/, /^fcm\.googleapis\.com$/, /^updates\.push\.services\.mozilla\.com$/, /^[a-z0-9-]+\.notify\.windows\.com$/];

export const b64u = (b: Buffer | Uint8Array): string => Buffer.from(b).toString("base64url");
const unb64u = (s: string): Buffer => Buffer.from(s, "base64url");

export function pushDir(space: string): string {
  const dir = join(spaceDir(space), "push");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function assertPrivate(path: string): void {
  const mode = statSync(path).mode & 0o777;
  if (mode !== 0o600) throw new Error(`paw: ${path} is mode ${mode.toString(8)}, must be 600 — it holds push secrets; \`chmod 600 ${path}\` if that was you`);
}

function writePrivate(path: string, body: string): void {
  const fd = openSync(path, "wx", 0o600);
  try {
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
}

/* ── VAPID ───────────────────────────────────────────────────────────────────────────────────── */

interface VapidFile {
  publicKey: string;
  privateKey: string;
}

/**
 * The space's VAPID keypair, made on first use. Written to a temp file, then hard-linked into place:
 * the link fails if another daemon won the race, so nobody reads a half-written key or overwrites one
 * a phone already subscribed with.
 */
export function vapidKeys(space: string): VapidFile {
  const path = join(pushDir(space), "vapid.json");
  if (!existsSync(path)) {
    const ecdh = createECDH("prime256v1");
    ecdh.generateKeys();
    const tmp = `${path}.${process.pid}.tmp`;
    writePrivate(tmp, JSON.stringify({ publicKey: b64u(ecdh.getPublicKey()), privateKey: b64u(ecdh.getPrivateKey()) }) + "\n");
    try {
      linkSync(tmp, path);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  assertPrivate(path);
  const keys = JSON.parse(readFileSync(path, "utf8")) as Partial<VapidFile>;
  if (typeof keys.publicKey !== "string" || unb64u(keys.publicKey).length !== 65 || typeof keys.privateKey !== "string" || unb64u(keys.privateKey).length !== 32) {
    throw new Error(`paw: ${path} is not a VAPID keypair — delete it to make a new one (every phone then re-subscribes on its next launch)`);
  }
  return keys as VapidFile;
}

/** `Authorization: vapid t=<ES256 JWT>, k=<public key>` for one push service origin (RFC 8292). */
export function vapidAuthorization(endpoint: string, keys: VapidFile, subject: string, now = Date.now()): string {
  const pub = unb64u(keys.publicKey);
  const jwk = { kty: "EC", crv: "P-256", x: b64u(pub.subarray(1, 33)), y: b64u(pub.subarray(33, 65)), d: keys.privateKey };
  const head = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const sig = sign("sha256", Buffer.from(`${head}.${claims}`), { key: createPrivateKey({ key: jwk, format: "jwk" }), dsaEncoding: "ieee-p1363" });
  return `vapid t=${head}.${claims}.${b64u(sig)}, k=${keys.publicKey}`;
}

/* ── aes128gcm (RFC 8291) ────────────────────────────────────────────────────────────────────── */

/** Encrypt one push message for a subscription's keys. `as`/`salt` are for the RFC test vector only. */
export function encryptPayload(plaintext: Buffer, p256dh: string, auth: string, fixed?: { asPrivate: Buffer; salt: Buffer }): Buffer {
  const uaPublic = unb64u(p256dh);
  const ecdh = createECDH("prime256v1");
  if (fixed) ecdh.setPrivateKey(fixed.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const shared = ecdh.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, unb64u(auth), keyInfo, 32));
  const salt = fixed?.salt ?? randomBytes(16);
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(RECORD_SIZE);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/* ── subscriptions ───────────────────────────────────────────────────────────────────────────── */

export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  createdAt: number;
  ua: string;
}

/** Extra endpoint origin a test may allow (a local mock push service). Never set in a real daemon. */
const testOrigin = (): string | undefined => process.env.PAW_PUSH_TEST_ENDPOINT?.trim() || undefined;

export function endpointAllowed(endpoint: string): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (testOrigin() && u.origin === testOrigin()) return true;
  return u.protocol === "https:" && u.port === "" && !u.username && !u.password && PUSH_HOSTS.some((re) => re.test(u.hostname));
}

/** A browser's `PushSubscription.toJSON()`, checked field by field — or a thrown reason. */
export function parseSubscription(body: unknown, ua: string, now = Date.now()): Subscription {
  const b = body as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } } | null;
  if (!b || typeof b.endpoint !== "string" || b.endpoint.length > 2048) throw new Error("paw: a subscription needs an endpoint URL");
  if (!endpointAllowed(b.endpoint)) throw new Error("paw: that push endpoint is not on a known push service (Apple, Google, Mozilla, Microsoft)");
  const { p256dh, auth } = b.keys ?? {};
  const b64 = /^[A-Za-z0-9_-]+$/;
  if (typeof p256dh !== "string" || !b64.test(p256dh) || unb64u(p256dh).length !== 65 || unb64u(p256dh)[0] !== 4) throw new Error("paw: keys.p256dh must be a base64url P-256 public key");
  if (typeof auth !== "string" || !b64.test(auth) || unb64u(auth).length !== 16) throw new Error("paw: keys.auth must be 16 base64url bytes");
  return { endpoint: b.endpoint, keys: { p256dh, auth }, createdAt: now, ua: ua.slice(0, 200) };
}

export class SubscriptionStore {
  private readonly path: string;
  private readonly lock: string;
  constructor(space: string) {
    const dir = pushDir(space);
    this.path = join(dir, "subscriptions.json");
    this.lock = join(dir, "subscriptions.lock");
  }

  list(): Subscription[] {
    if (!existsSync(this.path)) return [];
    assertPrivate(this.path);
    const all = JSON.parse(readFileSync(this.path, "utf8")) as unknown;
    if (!Array.isArray(all)) throw new Error(`paw: ${this.path} is not a list of subscriptions`);
    return all as Subscription[];
  }

  private update(fn: (all: Subscription[]) => Subscription[]): void {
    withFileLock(this.lock, () => {
      const next = fn(this.list());
      const tmp = `${this.path}.${process.pid}.tmp`;
      rmSync(tmp, { force: true });
      writePrivate(tmp, JSON.stringify(next, null, 2) + "\n");
      renameSync(tmp, this.path);
    });
  }

  /** Same endpoint = the same phone re-subscribing: replaced, not doubled. Oldest dropped past the cap. */
  add(sub: Subscription): void {
    this.update((all) => [...all.filter((s) => s.endpoint !== sub.endpoint), sub].slice(-MAX_SUBSCRIPTIONS));
  }

  remove(endpoint: string): boolean {
    let found = false;
    this.update((all) => {
      found = all.some((s) => s.endpoint === endpoint);
      return all.filter((s) => s.endpoint !== endpoint);
    });
    return found;
  }
}

/* ── the sender ──────────────────────────────────────────────────────────────────────────────── */

export interface PushPayload {
  agent: string;
  preview: string;
  unread: number;
  url: string;
}

export function payloadFor(entry: Entry, unread: number, max = PREVIEW_MAX): PushPayload {
  return { agent: entry.from, preview: previewText(entry.text, max), unread, url: `/m#/c/${encodeURIComponent(entry.from)}` };
}

/** RFC 8030 Topic: ≤32 chars of the base64url alphabet. One per agent, so a phone that was offline
 *  gets each agent's newest message rather than a backlog of stale buzzes. */
export function topicFor(agent: string): string {
  return agent.replace(/[^A-Za-z0-9_-]/g, "-").slice(0, 32) || "paw";
}

/** What the routes in src/web.ts call. */
export interface PushRoutes {
  publicKey(): string;
  subscribe(body: unknown, ua: string): void;
  unsubscribe(body: unknown): boolean;
}

export interface PusherOpts {
  space: string;
  /** VAPID `sub`: `https://<tailnet host>` — Apple refuses a missing one (BadJwtToken). */
  subject: string;
  /** Is a phone showing this agent's chat right now? (fresh presence, see PRESENCE_FRESH_MS) */
  viewing: (agent: string) => boolean;
  /** The unread count for the app badge, computed where the cursor lives. */
  unread: () => number;
  log?: (line: string) => void;
  fetch?: typeof fetch;
}

/**
 * Sends one notification per new inbound DM to every subscribed phone. Only an agent's DM to you
 * rings: your own sends, channel posts and agent↔agent traffic never do (the conversation store
 * admits only DMs to/from you; channel entries carry `channel`). Called from the live tap only, never
 * from a history re-read, so a reconcile can't replay old messages as new buzzes.
 */
export class Pusher implements PushRoutes {
  readonly store: SubscriptionStore;
  private readonly keys: VapidFile;
  private readonly seen: string[] = [];
  private readonly log: (line: string) => void;
  private readonly fetch: typeof fetch;

  private readonly opts: PusherOpts;

  constructor(opts: PusherOpts) {
    this.opts = opts;
    this.keys = vapidKeys(opts.space);
    this.store = new SubscriptionStore(opts.space);
    this.log = opts.log ?? ((l) => console.error(l));
    this.fetch = opts.fetch ?? fetch;
    if (testOrigin()) this.log(`! push: PAW_PUSH_TEST_ENDPOINT is set — ${testOrigin()} is accepted as a push service (tests only)`);
  }

  publicKey(): string {
    return this.keys.publicKey;
  }

  subscribe(body: unknown, ua: string): void {
    this.store.add(parseSubscription(body, ua));
  }

  unsubscribe(body: unknown): boolean {
    const endpoint = (body as { endpoint?: unknown } | null)?.endpoint;
    if (typeof endpoint !== "string") throw new Error("paw: unsubscribe needs {endpoint}");
    return this.store.remove(endpoint);
  }

  /** Resolves once every phone was tried; never throws (it runs off the live tap). */
  async notify(entry: Entry): Promise<{ sent: number; skipped?: string }> {
    try {
      if (entry.dir !== "in" || "channel" in entry || !entry.from) return { sent: 0, skipped: "not an inbound DM" };
      const key = `${entry.ts}\0${entry.from}\0${entry.text}`;
      if (this.seen.includes(key)) return { sent: 0, skipped: "duplicate" };
      this.seen.push(key);
      if (this.seen.length > 200) this.seen.shift();
      if (this.opts.viewing(entry.from)) return { sent: 0, skipped: "chat on screen" };
      const subs = this.store.list();
      if (!subs.length) return { sent: 0, skipped: "no subscriptions" };
      const payload = payloadFor(entry, this.opts.unread());
      const ok = await Promise.all(subs.map((s) => this.deliver(s, payload)));
      return { sent: ok.filter(Boolean).length };
    } catch (e) {
      this.log(`! push failed: ${(e as Error).message}`);
      return { sent: 0, skipped: "error" };
    }
  }

  private async post(sub: Subscription, payload: PushPayload): Promise<Response> {
    const body = encryptPayload(Buffer.from(JSON.stringify(payload)), sub.keys.p256dh, sub.keys.auth);
    return this.fetch(sub.endpoint, {
      method: "POST",
      headers: {
        authorization: vapidAuthorization(sub.endpoint, this.keys, this.opts.subject),
        "content-encoding": "aes128gcm",
        "content-type": "application/octet-stream",
        ttl: String(TTL_S),
        urgency: "high",
        topic: topicFor(payload.agent),
      },
      body,
      signal: AbortSignal.timeout(15_000),
    });
  }

  private async deliver(sub: Subscription, payload: PushPayload, retried = false): Promise<boolean> {
    const host = new URL(sub.endpoint).host;
    let res: Response;
    try {
      res = await this.post(sub, payload);
    } catch (e) {
      this.log(`! push to ${host} failed: ${(e as Error).message}`);
      return false;
    }
    if (res.ok) return true;
    const reason = await res.text().then((t) => t.slice(0, 200).replace(/\s+/g, " "), () => "");
    if (res.status === 404 || res.status === 410) {
      this.store.remove(sub.endpoint);
      this.log(`! push: ${host} says the subscription is gone (${res.status}) — removed; the phone re-subscribes on its next launch`);
      return false;
    }
    if (!retried && res.status === 413) return this.deliver(sub, { ...payload, preview: payload.preview.slice(0, 40) }, true);
    if (!retried && res.status === 429) {
      const wait = Math.min(Number(res.headers.get("retry-after")) || 30, 300);
      this.log(`! push: ${host} rate-limited (429) — retrying once in ${wait}s`);
      await new Promise((r) => setTimeout(r, wait * 1000));
      return this.deliver(sub, payload, true);
    }
    this.log(`! push to ${host} refused: HTTP ${res.status}${reason ? ` ${reason}` : ""}`);
    return false;
  }
}
