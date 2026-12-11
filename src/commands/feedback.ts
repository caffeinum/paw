/**
 * `paw feedback "<title>" [--body TEXT|-] [--type bug|feature_request|feedback]` — an agent (or you) tells
 * the paw team that paw confused it, failed it or cost it tokens. @firegoat/feedback's drop-in command:
 * reports land on the Firegoat org that owns FEEDBACK_DOMAIN, deduped against earlier ones. No key on this
 * machine — the package registers a device token (~/.config/firegoat/feedback-device.json, 0600).
 * Spaceless: it touches no mesh, manager or agent. (`paw cotal feedback` is cotal's own, to the cotal team.)
 */
import { execFileSync } from "node:child_process";
import { registry, type Command } from "@cotal-ai/core";
import { FeedbackClient, runFeedbackCommand } from "@firegoat/feedback";
import { REPO_ROOT, releaseOfCode } from "../release.ts";

export const FEEDBACK_DOMAIN = "2027.dev";

/** The code this paw runs: its release id, else the checkout's commit (`-dirty` when edited). */
export function pawVersion(root = REPO_ROOT): string {
  const release = releaseOfCode(root);
  if (release !== undefined) return `release ${release}`;
  const git = (...a: string[]) => execFileSync("git", ["-C", root, ...a], { encoding: "utf8" }).trim();
  return `${git("rev-parse", "--short", "HEAD")}${git("status", "--porcelain", "--untracked-files=no") ? "-dirty" : ""}`;
}

const feedbackCommand: Command = {
  kind: "command",
  name: "feedback",
  group: "Help",
  summary: "tell the paw team what confused you, failed you or cost you tokens (agents: one concrete title, details in --body)",
  usage: 'feedback "<title>" [--body TEXT|-] [--type bug|feature_request|feedback]',
  run: async (a) => {
    const client = new FeedbackClient({ domain: FEEDBACK_DOMAIN });
    process.exitCode = await runFeedbackCommand([...a.raw], { client, name: "paw", version: pawVersion() });
  },
};

registry.register(feedbackCommand);
