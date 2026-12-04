/**
 * cotal 0.111+ refuses an issued-authority store created before bounded retention (`allow_msg_ttl` off,
 * IssuedStoreBeforeRetentionError) on every manager start, and every space a 0.100/0.110 manager ran has such stores.
 * The new manager dies on them, so paw reads both streams' config READ-ONLY before it stops a working manager to
 * start one, and refuses by name. An absent stream is fine: the manager creates it in the current shape.
 *
 * cotal's own recreate (`cotal up --recreate-issued-stores <backup>`) needs every issuer/resolver of the space
 * stopped and invalidates every live generation, so paw never runs it; the refusal names it for the operator.
 */
import { idFromCreds } from "@cotal-ai/core";
import { JetStreamApiCodes, JetStreamApiError, jetstreamManager } from "@nats-io/jetstream";
import { connect, credsAuthenticator } from "@nats-io/transport-node";
import { streamInfoCreds } from "./remote-creds.ts";
import { natsTls } from "./server.ts";

const ISSUED_STORE_READ_MS = 5000;

export type IssuedStoreState = "absent" | "retained" | "before-retention";
export interface IssuedStore {
  stream: string;
  state: IssuedStoreState;
}

/** The space's two issued-authority streams (cotal core issuedStoreStreamNames, not exported). */
export function issuedStoreStreams(space: string): [string, string] {
  if (!/^[A-Za-z0-9_-]+$/.test(space)) throw new Error(`paw: space "${space}" is not a canonical subject token — its issued stores have no name`);
  return [`KV_cotal_issued_${space}`, `KV_cotal_accepted_${space}`];
}

/** Read both streams' config. Unreachable broker, a refusal or any other error throws: never read as "fine". */
export async function readIssuedStores(space: string, server: string, timeoutMs = ISSUED_STORE_READ_MS): Promise<IssuedStore[]> {
  const streams = issuedStoreStreams(space);
  const creds = await streamInfoCreds(space, streams);
  const nc = await connect({
    servers: server,
    timeout: timeoutMs,
    reconnect: false,
    ...natsTls(space),
    ...(creds ? { authenticator: credsAuthenticator(new TextEncoder().encode(creds)), inboxPrefix: `_INBOX_${idFromCreds(creds)}` } : {}),
  });
  try {
    const jsm = await jetstreamManager(nc, { timeout: timeoutMs, checkAPI: false });
    const out: IssuedStore[] = [];
    for (const stream of streams) {
      try {
        const { config } = await jsm.streams.info(stream);
        out.push({ stream, state: config.allow_msg_ttl === true ? "retained" : "before-retention" });
      } catch (e) {
        if (e instanceof JetStreamApiError && e.code === JetStreamApiCodes.StreamNotFound) out.push({ stream, state: "absent" });
        else throw new Error(`paw: can't read ${stream} on ${server}: ${(e as Error).message}`);
      }
    }
    return out;
  } finally {
    await nc.close();
  }
}

/** The refusal for stores a 0.192 manager won't adopt. Pure. */
export function issuedStoreRefusal(space: string, stale: string[]): string {
  return (
    `paw: space ${space}'s issued-authority store${stale.length === 1 ? "" : "s"} ${stale.join(", ")} predate bounded retention (allow_msg_ttl off) — ` +
    `cotal 0.111+ refuses them (IssuedStoreBeforeRetentionError), so a manager started on them dies — paw stops no running manager and starts none until they are recreated.\n` +
    `  fix (operator): stop every issuer/resolver of ${space} (auth service, callout replicas, every manager on every machine), then start it once with ` +
    `\`cotal up --recreate-issued-stores <backup-dir>\` (backs up and recreates both; every generation issued before refuses afterwards). ` +
    `The broker must run cotal ≥0.111 for that.`
  );
}

/** Throw {@link issuedStoreRefusal} when either store predates bounded retention. */
export async function assertIssuedStoresRetained(space: string, server: string): Promise<void> {
  const stale = (await readIssuedStores(space, server)).filter((s) => s.state === "before-retention").map((s) => s.stream);
  if (stale.length) throw new Error(issuedStoreRefusal(space, stale));
}
