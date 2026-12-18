/** Leaf module: the ACP-backed harness names, importable without loading the cotal-connector-acp bundle. */
export const ACP_AGENT = "acp";
export const NODECODE_AGENT = "nodecode";

export function isAcpHarness(agent: string | undefined): boolean {
  return agent === ACP_AGENT || agent === NODECODE_AGENT;
}
