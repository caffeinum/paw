/**
 * Headless launch: turn the claude TUI launch paw's connector built into a `claude -p` stream-json
 * process with NO host process of its own (docs/notes/headless.md).
 *
 * The runtime (pty/tmux/cmux) runs `/bin/sh -c HEADLESS_SH paw-headless <dir> claude <args…>`; the
 * shell makes the FIFO and `exec`s claude, so nothing stays resident besides claude itself:
 *   - stdin  = `<dir>/in`, a FIFO opened READ-WRITE, so claude holds a writer of its own and never
 *     sees EOF when the hub (the only other writer) restarts or isn't up yet;
 *   - stdout = `<dir>/out.jsonl`, claude's stream-json output (the hub tails it for turn ends);
 *     the previous run's file is kept as `out.prev.jsonl`;
 *   - stderr stays on the runtime's terminal (tmux window / pty), where a crash is visible.
 * The hub writes each mesh wake into the FIFO as a stream-json user message (src/hub/headless.mjs).
 */
import type { LaunchSpec } from "@cotal-ai/core";
import { COTAL_PLUGIN_CHANNEL, LEGACY_DEV_CHANNELS_FLAG } from "./cotal-plugin.ts";

export const HEADLESS_SH = [
  `d=$1; shift`,
  `mkdir -p "$d" || exit 1`,
  `if [ ! -p "$d/in" ]; then rm -f "$d/in"; mkfifo -m 600 "$d/in" || exit 1; fi`,
  `if [ -f "$d/out.jsonl" ]; then mv -f "$d/out.jsonl" "$d/out.prev.jsonl"; fi`,
  `exec "$@" 0<>"$d/in" 1>"$d/out.jsonl"`,
].join("\n");

const PRINT_FLAGS = ["-p", "--input-format", "stream-json", "--output-format", "stream-json", "--verbose"];

/** Rewrite a finished claude launch into its headless form. Pure. Throws on what headless can't carry. */
export function headlessLaunch(spec: LaunchSpec, dir: string): LaunchSpec {
  const args = [...spec.args];
  // cotal puts an initial prompt first as a positional; `-p` stream-json takes turns on stdin only.
  if (args.length && !args[0]!.startsWith("-"))
    throw new Error("paw: a headless agent takes no initial prompt — DM it once it is up instead");
  // The plugin channel flag STAYS although -p drops the channel push: it is how src/named.ts tells a mesh
  // agent from a hand-run claude (the two-writer guard). (The connector refuses headless today — the hub that
  // would wake it can't serve the plugin seat.)
  if (!args.some((a, i) => (a === "--channels" || a === LEGACY_DEV_CHANNELS_FLAG) && args[i + 1] === COTAL_PLUGIN_CHANNEL)) throw new Error(`paw: headless launch lost its ${COTAL_PLUGIN_CHANNEL} channel flag — named.ts would take it for a hand-run claude`);
  for (const f of ["-p", "--print", "--input-format", "--output-format"])
    if (args.includes(f)) throw new Error(`paw: a headless agent sets ${f} itself — remove it from the agent's claudeArgs`);
  // No TUI ⇒ no channel notice, no workspace-trust dialog and no input screen for a runtime to
  // watch. Every startup-watch field goes with `confirm`: cotal's runtimes refuse `confirmBefore` (≥0.80,
  // the trust replies), `confirmReady` (≥0.85, the input-screen texts) and `confirmBlockers` (≥0.109.14,
  // the screens it never answers) without a final `confirm`.
  const { confirm: _confirm, confirmBefore: _confirmBefore, confirmReady: _confirmReady, confirmBlockers: _confirmBlockers, ...rest } = spec;
  return { ...rest, command: "/bin/sh", args: ["-c", HEADLESS_SH, "paw-headless", dir, spec.command, ...PRINT_FLAGS, ...args] };
}
