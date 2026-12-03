/** Leaf module: the `agent: acp` harness name, importable without loading the cotal-connector-acp bundle. */
export const ACP_AGENT = "acp";

/**
 * The vendored cotal-connector-acp (built against @cotal-ai/core 0.84) hands the manager a control endpoint with no
 * protocol version, a socket outside a private 0700 dir and a token in its launch material; cotal 0.192's control
 * exchange refuses that endpoint on every session/shutdown call, and its TS and Rust hosts speak the old protocol.
 * Until the plugin is rebuilt against 0.192 (and ACP_HOST_REV / ACP_PLUGIN_INTEGRITY bumped), no acp seat starts.
 */
export function acpRefusal(name: string): string {
  return (
    `paw: "${name}" is an \`agent: acp\` agent, and acp spawns are refused on cotal 0.192 — the vendored cotal-connector-acp ` +
    `speaks the pre-0.192 control protocol (no endpoint version, token-based exchange), so the manager could never reach or stop the seat. ` +
    `Rebuild cotal-connector-acp against @cotal-ai/core 0.192 first (docs/notes/agents.md#acp)`
  );
}
