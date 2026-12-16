/**
 * The broker guard (src/broker-guard.ts) for SEATS: a seat whose connector bundles its own nats.js (claude's mcp.cjs,
 * codex's host, opencode's plugin, hermes' launcher — each carries paw's patch hook) installs the guard when its env
 * names it. The seat runs under the budgets this manager runs under.
 */
import { fileURLToPath } from "node:url";
import type { Connector, LaunchSpec } from "@cotal-ai/core";
import { BROKER_GUARD_ENV, CONN_MACHINE_ENV, CONN_ROLE_ENV, DIALS_ENV, REQUESTS_ENV, TLS_NAMES_ENV } from "./broker-guard.ts";

const BROKER_GUARD = fileURLToPath(new URL("./broker-guard.ts", import.meta.url));
/** The side-effect module that guards this nats-core copy: for a node seat that imports @cotal-ai/core unbundled. */
export const BROKER_GUARD_IMPORT = fileURLToPath(new URL("./broker-guard-nats.ts", import.meta.url));

/** The guard for a seat of `connector`: its unnamed connections read `paw:seat-<connector>@<machine>`. */
export function brokerGuardEnv(connector: string): Record<string, string> {
  const env: Record<string, string> = { [BROKER_GUARD_ENV]: BROKER_GUARD, [CONN_ROLE_ENV]: `seat-${connector}` };
  for (const k of [REQUESTS_ENV, DIALS_ENV, CONN_MACHINE_ENV, TLS_NAMES_ENV]) if (process.env[k] !== undefined) env[k] = process.env[k];
  return env;
}

export function guardedLaunch(spec: LaunchSpec, connector: string): LaunchSpec {
  return { ...spec, env: { ...spec.env, ...brokerGuardEnv(connector) } };
}

/** A cotal connector registered as is, its seats given the guard's env. */
export function withBrokerGuard(c: Connector): Connector {
  return { ...c, buildLaunch: (opts) => guardedLaunch(c.buildLaunch(opts), c.name) };
}
