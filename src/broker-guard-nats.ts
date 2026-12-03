/**
 * Side-effect import: puts the broker guard (src/broker-guard.ts) on the one nats-core copy every connection of
 * this process uses — paw's own, cotal core's, the manager's. Imported by bin/cotald.ts and bin/paw.ts before
 * anything dials. A claude seat's bundled nats.js gets the same guard from the connector patch (PAW_BROKER_GUARD).
 */
import * as nats from "@nats-io/transport-node/lib/nats-base-client.js";
import { installBrokerGuard, type NatsClasses } from "./broker-guard.ts";

installBrokerGuard(nats as unknown as NatsClasses);
