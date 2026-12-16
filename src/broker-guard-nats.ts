/**
 * Side-effect import: puts the broker guard (src/broker-guard.ts) on the one nats-core copy every connection of
 * this process uses — paw's own, cotal core's, the manager's. Imported by bin/cotald.ts and bin/paw.ts before
 * anything dials. A claude seat's bundled nats.js gets the same guard from the connector patch (PAW_BROKER_GUARD).
 *
 * First it names, from this home's remote records, the TLS server name each broker dialed at an address its
 * certificate doesn't carry is verified as (`tlsServername`, PAW_TLS_SERVERNAME): the records are the truth for
 * a paw process, and the env carries them on to every seat this process launches. A home with no records (a
 * seat's VM) keeps what it inherited.
 */
import * as nats from "@nats-io/transport-node/lib/nats-base-client.js";
import { formatTlsNames, installBrokerGuard, TLS_NAMES_ENV, type NatsClasses } from "./broker-guard.ts";
import { listRemoteMeshes, type RemoteMesh } from "./remote-mesh.ts";

const records = listRemoteMeshes();
/** The records the pins below came from — `paw web`'s baseline for following its record (src/web-record-watch.ts). */
export const recordsAtStart: readonly RemoteMesh[] = records;
if (records.length) {
  const names = formatTlsNames(records);
  if (names) process.env[TLS_NAMES_ENV] = names;
  else delete process.env[TLS_NAMES_ENV];
}
installBrokerGuard(nats as unknown as NatsClasses);
