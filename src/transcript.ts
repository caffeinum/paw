/**
 * Claude transcript → structured blocks. The parsing half of `paw log`, with no rendering in it.
 *
 * WHY IT'S SPLIT OUT: `paw log` walked the `.jsonl` and emitted ANSI in one pass, so the only way to
 * get at an agent's turns was to print them to a terminal. A second consumer (a browser, a status
 * summary, anything asking "what is this agent doing right now") needs the same walk and none of the
 * escape codes. So the walk lives here and returns {@link Block}s; `src/log.ts` is now a renderer over
 * them. `check:transcript` covers this module; the byte-for-byte equality of `paw log`'s output
 * across the split was verified against real transcripts.
 *
 * Everything here is PURE except {@link tailRead}: no mesh, no color, no tty. paw is a mesh CLIENT,
 * and this half doesn't even touch the mesh — a transcript is a local file the agent's claude appends
 * to, so nothing in this module needs a broker, a manager, or a running agent.
 */
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { COTAL_PLUGIN_TOOL_SERVER } from "./cotal-plugin.ts";
import { isClaudeHarness } from "./session.ts";

/** One content part of a claude transcript record. */
export type Part = {
  type?: string;
  text?: string;
  name?: string;
  input?: unknown;
  id?: string;
  tool_use_id?: string;
  content?: unknown;
  is_error?: boolean;
};

/**
 * One displayable unit of an agent's session. Deliberately carries SOURCE, not presentation —
 * `assistant` holds raw markdown rather than rendered output, because the terminal wants ANSI and a
 * browser wants HTML, and whichever one this type committed to would make the other a translation.
 */
export type Block =
  | { kind: "user"; text: string }
  /** The connector's `<channel source="cotal" …>` wake prompt, reduced to who woke it and how. */
  | { kind: "wake"; from: string; via: string }
  /** A `<task-notification>` wake — a monitor/hook firing, reduced the way Claude Code shows it. */
  | { kind: "notification"; summary: string; event?: string }
  /** A runtime failure the model reported as its whole turn (API error, failed background command).
   *  Claude Code colours these; paw was printing them as ordinary prose. */
  | { kind: "failure"; text: string }
  | { kind: "assistant"; markdown: string }
  | { kind: "tool"; name: string; display: string; arg: string }
  | { kind: "result"; lines: string[]; isError: boolean }
  /** The agent's OWN outgoing mesh DM — its reply, which is signal, unlike the rest of the plumbing. */
  | { kind: "reply"; to: string; text: string; full?: string }
  | { kind: "channelReply"; channel: string; text: string; full?: string }
  /** What a peer actually SAID to this agent — the body of a drained inbox, in full. */
  | { kind: "incoming"; text: string }
  | { kind: "spawn"; name: string };

export const HIDDEN = new Set(["ToolSearch"]); // pure plumbing, no signal in a log

/**
 * The bare cotal tool name if `name` is one of the mesh tools, however it was invoked — else undefined.
 *
 * WHY THIS EXISTS: the mesh rules used to test `name.startsWith("cotal_")`, but an agent never calls a
 * bare `cotal_dm`. It calls the MCP-namespaced `mcp__plugin_cotal_cotal__cotal_dm` (`mcp__cotal__cotal_dm` before
 * the plugin channel), so every rule keyed on that
 * prefix silently never fired: an agent's outgoing DM rendered as an ordinary tool call, and the
 * discovery plumbing meant to be hidden was printed in full. Both were live in `paw log` output.
 *
 * The server is checked, not just stripped — `mcp__other__cotal_dm` is some other server's tool and
 * has no business being read as a mesh reply.
 */
export function meshTool(name: string): string | undefined {
  if (!name.startsWith("mcp__")) return name.startsWith("cotal_") ? name : undefined;
  const [, server, ...rest] = name.split("__");
  return MESH_SERVERS.has(server!) && rest.length ? rest.join("__") : undefined;
}

/** The mesh's MCP server as claude names it in a tool: the plugin's `plugin:cotal:cotal` (every seat since the plugin
 *  channel), and cotal's own `cotal` entry in transcripts from before it. */
const MESH_SERVERS = new Set([COTAL_PLUGIN_TOOL_SERVER, "cotal"]);

export function oneLine(s: string, max = 200): string {
  const flat = s.replace(/\s+/g, " ").trim();
  return flat.length > max ? flat.slice(0, max - 1) + "…" : flat;
}

export const base = (p?: unknown): string => (typeof p === "string" && p ? p.split("/").pop()! : "?");
export const firstLine = (s: string): string => s.split("\n").find((l) => l.trim()) ?? "";

/** Display name matching the Claude Code UI. */
export function toolDisplayName(name: string): string {
  if (name === "Task") return "Agent";
  if (name.startsWith("mcp__")) return name.slice("mcp__".length).replace(/__/g, ":");
  return name;
}

/** The headline argument Claude Code shows in parens after the tool name. */
export function primaryArg(name: string, input: Record<string, unknown>): string {
  const s = (v: unknown, max = 80): string => oneLine(String(v ?? ""), max);
  switch (name) {
    case "Bash": return s(firstLine(String(input.command ?? "")), 80);
    case "Read":
    case "Write":
    case "Edit":
    case "MultiEdit": return base(input.file_path);
    case "NotebookEdit": return base(input.notebook_path);
    case "Grep": return s(input.pattern, 60);
    case "Glob": return s(input.pattern, 60);
    case "WebFetch": return s(input.url, 80);
    case "WebSearch": return s(input.query, 60);
    case "Task":
    case "Agent": return s(input.description, 60);
    case "TodoWrite": return "";
    default:
      if (name.startsWith("mcp__")) {
        const parts = Object.entries(input)
          .filter(([, v]) => typeof v === "string" || typeof v === "number")
          .slice(0, 2)
          .map(([k, v]) => `${k}: ${s(v, 40)}`);
        return parts.join(", ");
      }
      return "";
  }
}

/** Pull the text out of a tool_result's `content` (string or content-part array). */
export function resultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((p) => (typeof p === "string" ? p : p && p.type === "text" ? String(p.text ?? "") : ""))
      .join("");
  }
  return "";
}

/** Summarize a tool result the way Claude Code does — a short, tool-aware line (or a few for Bash). */
export function resultSummary(name: string, input: Record<string, unknown>, text: string, isError: boolean): string[] {
  if (isError) return [oneLine(firstLine(text) || "error", 120)];
  switch (name) {
    case "Write": {
      const lines = String(input.content ?? "").split("\n").length;
      return [`Wrote ${lines} line${lines === 1 ? "" : "s"} to ${base(input.file_path)}`];
    }
    case "Edit":
    case "MultiEdit":
      return [`Updated ${base(input.file_path)}`];
    case "Read": {
      const n = text ? text.split("\n").length : 0;
      return [`Read ${n} line${n === 1 ? "" : "s"}`];
    }
    case "Bash": {
      const lines = text.split("\n").filter((l) => l.trim()).slice(0, 3).map((l) => oneLine(l, 120));
      return lines.length ? lines : ["(no output)"];
    }
    case "TodoWrite":
      return ["updated todos"];
    default: {
      const first = oneLine(firstLine(text), 120);
      return [first || "done"];
    }
  }
}

/** Mesh tools that SEND something — the agent talking, which is signal. Everything else cotal exposes
 *  is discovery/bookkeeping and is hidden. */
const OUTGOING = new Set(["cotal_dm", "cotal_send", "cotal_broadcast", "cotal_multicast", "cotal_anycast"]);

/**
 * Marks a pending `cotal_inbox` so its RESULT is kept when the call itself is hidden.
 *
 * The wake marker says only "📨 dm from you" — the connector's prompt announces that mail arrived, it
 * does not carry the mail. The words a peer actually sent arrive later, as the RESULT of the agent
 * draining its inbox. Hiding the whole cotal_* family therefore hid the one place an incoming message
 * was ever visible, leaving a log where you could read every reply the agent sent and nothing anyone
 * said to it. Half a conversation.
 */
const INBOX_DRAIN = "\u0000inbox";

/**
 * Stateful parser: pairs each `tool_use` with the `tool_result` that arrives in a LATER record, so a
 * result can be attached to the call it belongs to. That pairing is the whole reason this is a class
 * rather than a function — the two halves are separate lines in the file, and a stateless pass would
 * have to buffer the entire transcript to reunite them.
 *
 * Fed one JSONL line at a time; returns the blocks for that line (most lines → 0 or 1).
 */
/**
 * A `<task-notification>` turn, reduced to what Claude Code shows.
 *
 * These are hook/monitor wakes, and the raw envelope is mostly machinery: a task id, XML tags, and a
 * standing instruction to the model about when to send a PushNotification. Claude Code renders the
 * whole thing as one line — `Monitor event: "<summary>"` — and paw was printing ~10 lines of the
 * envelope instead, which buries the actual trace (reported 2026-08-20 with both views side by side).
 *
 * The `<event>` body is KEPT, indented, because `paw log` and the trace view are read after the fact
 * to find out what happened — the event is the only part carrying that. Everything else is dropped.
 *
 * Returns undefined for anything that isn't one of these, so an unrecognised turn still renders in
 * full rather than being silently reduced to nothing.
 */
export function parseTaskNotification(text: string): { kind: "notification"; summary: string; event?: string } | undefined {
  if (!text.includes("<task-notification>")) return undefined;
  const summary = text.match(/<summary>([\s\S]*?)<\/summary>/)?.[1]?.trim();
  if (!summary) return undefined; // no summary ⇒ nothing to reduce it TO; show the raw turn instead
  const event = text.match(/<event>([\s\S]*?)<\/event>/)?.[1]?.trim();
  return { kind: "notification", summary, event: event || undefined };
}

/** A user-turn body → wake / notification / plain user. Shared by the claude parser and the
 *  opencode/codex harness readers so a cotal wake prompt looks the same on every surface. */
/** Is this meta user record one paw renders anyway (a cotal wake or a task notification)? */
function isShownMeta(content: unknown): boolean {
  const text = typeof content === "string" ? content : Array.isArray(content) ? (content as Part[]).map((p) => p?.text ?? "").join(" ") : "";
  return text.includes('<channel source="cotal"') || text.includes("<task-notification>");
}

/** `<command-name>/dream</command-name><command-args>x</command-args>` → `/dream x`, as Claude Code
 *  shows a typed slash command; undefined when the text isn't one. */
export function slashCommandText(text: string): string | undefined {
  const name = text.match(/<command-name>([^<]*)<\/command-name>/)?.[1]?.trim();
  if (!name) return undefined;
  const args = text.match(/<command-args>([\s\S]*?)<\/command-args>/)?.[1]?.trim();
  return args ? `${name} ${args}` : name;
}

/**
 * A kit turn (src/kit.ts): kit writes the MESSAGE ITSELF into the prompt, one `<channel source="cotal"
 * … msg_id="…">body</channel>` envelope per message (several coalesced into one turn), where claude's
 * wake carries no body and the words arrive later through cotal_inbox. So each envelope is a wake
 * marker plus the body as `incoming`. Undefined for anything that isn't a kit envelope turn.
 */
export function kitEnvelopeBlocks(text: string): Block[] | undefined {
  const envelopes = [...text.matchAll(/<channel source="cotal"([^>]*)>([\s\S]*?)<\/channel>/g)];
  if (!envelopes.length || !envelopes.every((m) => /\bmsg_id="/.test(m[1]!))) return undefined;
  return envelopes.flatMap((m) => {
    const attr = (k: string) => m[1]!.match(new RegExp(`\\b${k}="([^"]*)"`))?.[1];
    const channel = attr("channel");
    const wake: Block = { kind: "wake", from: attr("from") ?? "?", via: channel ? `#${channel}` : (attr("kind") ?? "dm") };
    const body = m[2]!.trim();
    return body ? [wake, { kind: "incoming", text: body } as Block] : [wake];
  });
}

/**
 * The DM text a CLAUDE seat was actually given. cotal wakes it with a meta prompt that carries no message
 * ("📨 New dm from X — delivering your Cotal inbox now.") and hands the messages over in the connector's
 * UserPromptSubmit hook, which Claude Code records as an `attachment` of type `hook_additional_context`:
 * `📨 Cotal — N new message(s) from peers:` · the items · `(If this asks for work, …)` (connector-core
 * formatInjection). paw log showed only the wake, so the last message on screen was the PREVIOUS check
 * (skills, 2026-11-24). The live block becomes one `incoming` block; the historical catch-up block
 * (`📚 Cotal — … historical`) is replayed context, not news, and stays hidden.
 */
export function cotalHookBlocks(attachment: unknown): Block[] {
  const a = attachment as { type?: string; content?: unknown } | null;
  if (!a || a.type !== "hook_additional_context" || !Array.isArray(a.content)) return [];
  const out: Block[] = [];
  for (const c of a.content) {
    if (typeof c !== "string") continue;
    const live = /^\u{1F4E8} Cotal \u2014 \d+ new messages? from peers:\n([\s\S]*?)\n\(If this asks for work, [^\n]*\)(?:\n|$)/mu.exec(c);
    const body = live?.[1]?.trim() ?? persistedCotalPreview(c);
    if (body) out.push({ kind: "incoming", text: body });
  }
  return out;
}

/**
 * A cotal hook block over Claude Code's size cap (~10KB — a pasted log) isn't in the transcript at all:
 * it is saved to a file and the attachment holds `<persisted-output>` · `Output too large (54.1KB). Full
 * output saved to: <path>` · `Preview (first 2KB):` · the first 2KB, which has no `(If this asks for work…)`
 * tail (firegoat-ai-evals, 2026-11). The preview is what the seat's own transcript shows, so it is what
 * paw shows — marked as cut, with the size and where the rest went. Undefined for any other persisted
 * output (SessionStart `bd prime` and the like).
 */
function persistedCotalPreview(c: string): string | undefined {
  const m = /^<persisted-output>\nOutput too large \(([^)]+)\)\. Full output saved to: ([^\n]+)\n\nPreview \([^)]*\):\n\u{1F4E8} Cotal \u2014 \d+ new messages? from peers:\n([\s\S]*?)(?:\n\.\.\.)?\n<\/persisted-output>\s*$/u.exec(c);
  const preview = m?.[3]?.trim();
  if (!m || !preview) return undefined;
  return `${preview}\n… (cut at Claude Code's preview; ${m[1]} in all, saved to ${m[2]})`;
}

export function userTextBlock(text: string): Block {
  const slash = slashCommandText(text);
  if (slash) return { kind: "user", text: slash };
  // A `!cmd` typed at the prompt is stored as <bash-input>, its output as <bash-stdout>/<bash-stderr>;
  // Claude Code shows `! cmd` and the output on the result rail.
  const bashIn = text.match(/^\s*<bash-input>([\s\S]*?)<\/bash-input>\s*$/)?.[1];
  if (bashIn !== undefined) return { kind: "user", text: `! ${bashIn.trim()}` };
  if (/^\s*<bash-(stdout|stderr)>/.test(text)) {
    const out = text.match(/<bash-stdout>([\s\S]*?)<\/bash-stdout>/)?.[1]?.trim() ?? "";
    const err = text.match(/<bash-stderr>([\s\S]*?)<\/bash-stderr>/)?.[1]?.trim() ?? "";
    const lines = [out, err].filter(Boolean).join("\n").split("\n");
    return { kind: "result", lines: lines.length > 3 ? [...lines.slice(0, 3), `… +${lines.length - 3} lines`] : lines, isError: !out && !!err };
  }
  const note = parseTaskNotification(text);
  if (note) return note;
  if (text.includes('<channel source="cotal"')) {
    return { kind: "wake", from: text.match(/from="([^"]+)"/)?.[1] ?? "?", via: text.match(/kind="([^"]+)"/)?.[1] ?? "dm" };
  }
  return { kind: "user", text };
}

/**
 * Mesh-tool routing for one call. `"inbox"` means keep the RESULT (the mail) and hide the call;
 * `"hide"` means drop both; a Block is the call itself (reply/spawn); `undefined` is a real work tool.
 *
 * Lifted out of TranscriptParser so the opencode/codex readers apply the same hide/reply rules
 * without importing the jsonl parser.
 */
export function meshAction(name: string, input: Record<string, unknown>): Block | "inbox" | "hide" | undefined {
  const mesh = meshTool(name);
  const s = (v: unknown, max = 180): string => oneLine(String(v ?? ""), max);
  if (mesh === "cotal_spawn") return { kind: "spawn", name: String(input.name ?? "?") };
  if (mesh === "cotal_inbox") return "inbox";
  if (mesh && OUTGOING.has(mesh)) {
    // `text` stays the one-line 180-char gist the web trace shows; `full` is the message as SENT —
    // a DM is the agent's actual answer, and a surface that renders it as a message (paw log, paw
    // chat's logs view) must not cut it off mid-sentence (operator screenshot, 2026-09-23).
    const full = String(input.text ?? "");
    if (input.channel !== undefined) return { kind: "channelReply", channel: String(input.channel), text: s(input.text), full };
    if (input.to !== undefined) return { kind: "reply", to: String(input.to), text: s(input.text), full };
    if (input.role !== undefined) return { kind: "reply", to: `@${String(input.role)}`, text: s(input.text), full };
    return { kind: "reply", to: "?", text: s(input.text), full };
  }
  if (mesh || HIDDEN.has(name)) return "hide";
  return undefined;
}

/** Map a harness-native tool name + args onto the shape `primaryArg`/`resultSummary` already know
 *  (claude's PascalCase + `file_path`/`command`). Unknown tools pass through unmolested. */
export function normalizeHarnessTool(name: string, input: Record<string, unknown>): { name: string; input: Record<string, unknown> } {
  const lower = name.toLowerCase();
  const mapped =
    lower === "bash" || lower === "shell" || lower === "exec" || lower === "exec_command" ? "Bash"
    : lower === "read" ? "Read"
    : lower === "write" ? "Write"
    : lower === "edit" ? "Edit"
    : lower === "multiedit" ? "MultiEdit"
    : lower === "grep" ? "Grep"
    : lower === "glob" ? "Glob"
    : lower === "webfetch" ? "WebFetch"
    : lower === "websearch" ? "WebSearch"
    : lower === "todowrite" ? "TodoWrite"
    : lower === "task" ? "Task"
    : name;
  const out: Record<string, unknown> = { ...input };
  if (typeof input.filePath === "string" && input.file_path === undefined) out.file_path = input.filePath;
  if (typeof input.cmd === "string" && input.command === undefined) out.command = input.cmd;
  if (Array.isArray(input.command)) out.command = input.command.map(String).join(" ");
  return { name: mapped, input: out };
}

/** Pull a tool result's display text out of the shapes opencode/codex actually store. */
export function harnessOutputText(output: unknown): string {
  if (typeof output === "string") return output;
  if (output == null) return "";
  if (Array.isArray(output)) {
    return output
      .map((p) => {
        if (typeof p === "string") return p;
        if (p && typeof p === "object" && "text" in p && typeof (p as { text: unknown }).text === "string") {
          return (p as { text: string }).text;
        }
        return "";
      })
      .join("");
  }
  if (typeof output === "object") {
    const o = output as { output?: unknown; text?: unknown };
    if (typeof o.output === "string") return o.output;
    if (typeof o.text === "string") return o.text;
  }
  return "";
}

/**
 * Is this assistant turn a runtime FAILURE rather than something the model chose to say?
 *
 * Claude Code colours these — an API error is amber, a failed background command red — and paw printed
 * them as ordinary assistant prose, so a connection collapse read exactly like a considered remark.
 * Matched on the shapes claude actually emits as a whole turn; anything else stays prose, because
 * mis-flagging real writing as an error is the worse direction (it would recolour an agent QUOTING an
 * error while explaining it).
 */
export function failureText(markdown: string): string | undefined {
  const line = markdown.trim();
  if (/^API Error:/.test(line)) return line;
  if (/^Background command .* (failed|exited) with exit code \d+/i.test(line)) return line;
  // The rest of the family claude writes as a SYNTHETIC assistant turn when the model could not run
  // (seen across a day of transcripts, 2026-09-03): the harness speaking, never the agent.
  if (/^You've hit your session limit/.test(line)) return line;
  if (/^Login expired\b/.test(line)) return line;
  if (/^Please run \/login\b/.test(line)) return line;
  if (/^Request timed out\b/.test(line)) return line;
  return undefined;
}

/**
 * The runtime-failure verdict for ONE transcript record: claude stamps a turn the MODEL never produced
 * with `message.model: "<synthetic>"` and, for API refusals, `isApiErrorMessage: true`. That flag is
 * the authoritative signal; the text patterns above are the fallback for a synthetic turn without it.
 * "No response requested." is synthetic too but is the harness saying "nothing to say" — not a failure,
 * and flagging it would call every quiet agent broken.
 */
export function recordFailure(rec: unknown): { text: string; ts: number } | undefined {
  const r = rec as { type?: string; timestamp?: string; isApiErrorMessage?: boolean; message?: { role?: string; model?: string; content?: unknown } } | null;
  if (!r || typeof r !== "object" || r.type !== "assistant") return undefined;
  const c = r.message?.content;
  const text = (typeof c === "string" ? c : Array.isArray(c) ? c.filter((b): b is { type: string; text: string } => !!b && typeof b === "object" && (b as { type?: string }).type === "text").map((b) => b.text).join("\n") : "").trim();
  if (!text || /^No response requested\.?$/.test(text)) return undefined;
  const ts = r.timestamp ? Date.parse(r.timestamp) : NaN;
  const stamp = Number.isFinite(ts) ? ts : 0;
  if (r.isApiErrorMessage === true) return { text: text.split("\n")[0], ts: stamp };
  if (r.message?.model === "<synthetic>" && failureText(text)) return { text: failureText(text) as string, ts: stamp };
  return undefined;
}

/** Walk records NEWEST first: the latest assistant turn decides. A failure followed by a real reply
 *  means the agent recovered — reporting the old failure would be stale news presented as current. */
export function lastFailure(lines: string[], harness?: TranscriptHarness): { text: string; ts: number } | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    let rec: { type?: string } | undefined;
    try { rec = JSON.parse(lines[i]); } catch { continue; }
    if (rec?.type !== "assistant") continue;
    // A turn the CURRENT harness didn't write is history: claude's "You've hit your weekly limit" on an
    // agent swapped to kit is why it was swapped, not something kit is failing at (vercel/neon, 2026-11-24).
    // A kit Failure() record names kit by its msg_kit_ id (kit#4). An untagged synthetic failure (claude's,
    // or a kit build before kit#4) names no harness, so the turn it ended decides — a fallback only. A tail that never says whose turn it was filters nothing (shown as before).
    if (harness) {
      const owner = recordHarness(rec) ?? turnHarness(lines, i);
      if (owner && owner !== harness) return undefined;
    }
    return recordFailure(rec);
  }
  return undefined;
}

/**
 * Which harness wrote this transcript record, or undefined for one that doesn't say.
 *
 * kit with `storage: claude` appends to the agent's claude transcript (src/swap.ts), and every assistant
 * TURN it writes carries a `msg_kit_<hex>` message id (kit session/claude.go); claude's own ids are
 * `msg_…` from the API. kit's `Failure()` record keeps claude's SYNTHETIC shape (`model: "<synthetic>"` /
 * `isApiErrorMessage`) but is tagged `msg_kit_` too (caffeinum/kit#4), so the id is checked first.
 * An untagged synthetic record is neutral: claude writes it, and so do kit builds from before kit#4
 * (uuid id) — {@link turnHarness} decides it from the turn it ended. That walk-back is only the
 * fallback for those older kit builds.
 */
export type TranscriptHarness = "claude" | "kit";
export function recordHarness(rec: unknown): TranscriptHarness | undefined {
  const r = rec as { isApiErrorMessage?: unknown; message?: { id?: unknown; model?: unknown } } | null;
  if (!r || typeof r !== "object") return undefined;
  const id = r.message?.id;
  if (typeof id === "string" && id.startsWith("msg_kit_")) return "kit";
  if (r.isApiErrorMessage === true || r.message?.model === "<synthetic>") return undefined;
  return "claude";
}

/**
 * The harness whose turn record `i` belongs to, walking back from it: the nearest assistant turn that
 * names its harness, or the prompt that opened the turn — kit writes each cotal message INTO the prompt
 * as an envelope with `msg_id="…"` ({@link kitEnvelopeBlocks}), claude's wake carries none. Undefined
 * when the tail holds neither.
 */
export function turnHarness(lines: string[], i: number): TranscriptHarness | undefined {
  for (let j = i - 1; j >= 0; j--) {
    let rec: { type?: string; isSidechain?: boolean; message?: { content?: unknown } } | undefined;
    try { rec = JSON.parse(lines[j]); } catch { continue; }
    if (!rec || rec.isSidechain === true) continue;
    if (rec.type === "assistant") {
      const h = recordHarness(rec);
      if (h) return h;
      continue;
    }
    if (rec.type !== "user") continue;
    const c = rec.message?.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? (c as Part[]).map((p) => (p?.type === "text" ? p.text ?? "" : "")).join("\n") : "";
    if (!text.includes('<channel source="cotal"')) continue;
    return kitEnvelopeBlocks(text) ? "kit" : "claude";
  }
  return undefined;
}

/** The transcript harness a persona `agent:` writes as, or undefined for one that writes no claude
 *  transcript (hermes, acp, codex…) — callers then apply no harness filter. */
export function transcriptHarness(agentType: string | undefined): TranscriptHarness | undefined {
  if (agentType === "kit") return "kit";
  return isClaudeHarness(agentType) ? "claude" : undefined;
}

/**
 * How full the agent's context window is, read from the transcript — the one place claude records it.
 *
 * cotal carries NOTHING about tokens: presence is working/idle and the control rail's ps row is
 * name/id/lifecycleUid. But every assistant record holds `message.usage`, and the INPUT side of one
 * request IS the whole conversation as of that turn — so the NEWEST turn's input total is the live
 * occupancy, the same gauge Claude Code's own `/context` draws.
 *
 * `limit` is deliberately OPTIONAL. The window size is not written anywhere in the file, and this
 * fleet runs both sizes (occupancies of 152k and 927k on the same box), so a hardcoded denominator
 * would be a fabricated percentage on half the agents. It is set only from evidence — see
 * {@link inferWindow} — and absent means "tokens known, share unknown", never a guess.
 */
export interface ContextUsage {
  /** input + cache_creation + cache_read of the newest assistant turn = what the model is carrying. */
  tokens: number;
  ts: number;
  /** The context window, when the transcript proves which one this session runs under. */
  limit?: number;
  /** Which evidence set `limit`: the session's own autocompact threshold, or an occupancy that only
   *  the larger window can hold. Absent with `limit`. */
  limitFrom?: "autocompact" | "observed";
}

/** The context windows claude actually runs with. Used ONLY to round an observed threshold up to the
 *  real number — never to pick a default for a session that hasn't shown which one it has. */
const WINDOWS = [200_000, 1_000_000];

/**
 * The window this session runs under, or undefined when the transcript doesn't say.
 *
 * Two kinds of proof, both from the file itself:
 * - `autoPre` — the `preTokens` of an AUTO compact_boundary, i.e. the point the harness itself decided
 *   was full. That lands just under the real window (194701 and 999245 in this fleet's transcripts),
 *   so the smallest window at or above it IS the window.
 * - `tokens` — an occupancy larger than the smaller window can physically hold. 927k tokens cannot sit
 *   in a 200k context, so that session's window is the 1M one.
 *
 * A session below 200k with no autocompact yet is genuinely ambiguous (either window fits) and returns
 * undefined, which is the honest answer — not the smaller window with a scary percentage attached.
 */
export function inferWindow(tokens: number, autoPre?: number): { limit: number; limitFrom: "autocompact" | "observed" } | undefined {
  if (autoPre !== undefined && autoPre > 0) {
    const w = WINDOWS.find((x) => x >= autoPre);
    if (w) return { limit: w, limitFrom: "autocompact" };
  }
  const bigger = WINDOWS.find((x) => x > tokens);
  if (bigger && bigger !== WINDOWS[0]) return { limit: bigger, limitFrom: "observed" };
  return undefined;
}

/**
 * The context occupancy this ONE record reports, if it reports one.
 *
 * A SIDECHAIN record (a Task subagent's turn) is skipped: it carries its own separate context, so
 * reading it would report the subagent's fill as the agent's. Records with no `usage` (user turns,
 * tool results, system markers) yield nothing rather than a zero — an absent measurement is not an
 * empty context.
 */
export function recordUsage(rec: unknown): { tokens: number; ts: number } | undefined {
  const r = rec as
    | { type?: string; timestamp?: string; isSidechain?: boolean; message?: { usage?: Record<string, unknown> } }
    | null;
  if (!r || typeof r !== "object" || r.type !== "assistant" || r.isSidechain === true) return undefined;
  const u = r.message?.usage;
  if (!u || typeof u !== "object") return undefined;
  const n = (k: string) => (typeof u[k] === "number" ? (u[k] as number) : 0);
  // OUTPUT is excluded on purpose: this turn's reply becomes the NEXT turn's input, so counting it
  // here would double it the moment that next turn lands.
  const tokens = n("input_tokens") + n("cache_creation_input_tokens") + n("cache_read_input_tokens");
  // A SYNTHETIC failure turn ("You've reached your Fable limit", a login expiry) carries a full usage
  // block of ZEROS — the model never ran, so it measured nothing. Taken at face value that would draw
  // an empty context bar on an agent whose context is actually full, i.e. exactly backwards. Zero is
  // not a measurement here; keep walking to the last turn that really happened (seen live on two
  // agents, 2026-09-17).
  if (tokens <= 0) return undefined;
  const ts = r.timestamp ? Date.parse(r.timestamp) : NaN;
  return { tokens, ts: Number.isFinite(ts) ? ts : 0 };
}

/**
 * The live context fill from a transcript tail: newest assistant turn wins.
 *
 * NEWEST-first for the same reason {@link lastFailure} is — this is a GAUGE, not a counter. The
 * numbers climb within a session and fall off a cliff at each compaction (542k → 156k in this repo's
 * own transcript), so summing them would report cumulative spend, a different question by an order of
 * magnitude.
 */
export function lastUsage(lines: string[], harness?: TranscriptHarness): ContextUsage | undefined {
  let found: { tokens: number; ts: number } | undefined;
  for (let i = lines.length - 1; i >= 0 && !found; i--) {
    let rec: { type?: string; isSidechain?: boolean } | undefined;
    try {
      rec = JSON.parse(lines[i]);
    } catch {
      continue; // a truncated tail line, as everywhere else here
    }
    // Right after a harness swap the newest turn is the OLD harness's: its occupancy is another model's
    // context (claude's 180k on a kit seat that hasn't run yet, 2026-11-24). Unknown until the current
    // harness takes a turn — never the previous one's number.
    // A synthetic failure (either harness's) carries zero usage and names no harness — skipped below.
    if (harness && rec?.type === "assistant" && rec.isSidechain !== true) {
      const h = recordHarness(rec);
      if (h && h !== harness) return undefined;
    }
    found = recordUsage(rec);
  }
  if (!found) return undefined;
  // claude's windows (and its autocompact marks) say nothing about a kit model's window.
  if (harness === "kit") return found;
  return { ...found, ...inferWindow(found.tokens, autoCompactPre(lines)) };
}

/** The model of the newest real assistant turn in this tail (`message.model`), skipping claude's
 *  `<synthetic>` error turns — what the agent is actually running on, not what was asked for. */
export function lastModel(lines: string[], harness?: TranscriptHarness): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    let rec: { type?: string; message?: { model?: unknown } } | undefined;
    try { rec = JSON.parse(lines[i]); } catch { continue; }
    if (harness && rec?.type === "assistant") {
      const h = recordHarness(rec);
      if (h && h !== harness) return undefined; // the previous harness's model
    }
    const m = rec?.type === "assistant" ? rec.message?.model : undefined;
    if (typeof m === "string" && m && m !== "<synthetic>" && m !== "kit-carried") return m;
  }
  return undefined;
}

/** The newest AUTO compact_boundary's `preTokens` in this tail — the harness's own "full" mark. A
 *  MANUAL `/compact` says nothing about the window (it fires wherever the operator typed it), so only
 *  `trigger: "auto"` counts. */
export function autoCompactPre(lines: string[]): number | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    let rec: { compactMetadata?: { trigger?: string; preTokens?: number } } | undefined;
    try { rec = JSON.parse(lines[i]); } catch { continue; }
    const m = rec?.compactMetadata;
    if (m?.trigger === "auto" && typeof m.preTokens === "number" && m.preTokens > 0) return m.preTokens;
  }
  return undefined;
}

export class TranscriptParser {
  private pending = new Map<string, { name: string; input: Record<string, unknown> }>();

  feed(line: string): Block[] {
    let rec: { type?: string; isMeta?: boolean; message?: { role?: string; content?: unknown; model?: string } };
    try {
      rec = JSON.parse(line);
    } catch {
      // A truncated final line is NORMAL: the tail read cuts mid-record, and an agent mid-write leaves
      // a partial one. Skipping is right; a lenient parse here would invent a turn that never happened.
      return [];
    }
    // Only `user`/`assistant` records are turns. Claude Code also writes `api-request-blob` records: a
    // COPY of a message (with `message.role`) as it was sent to the API. Read by role, every one of them
    // replayed its turn — goat-film's one DM to "you" showed as two `↩ you` lines (2026-10-24).
    if (rec.type === "attachment") return cotalHookBlocks((rec as { attachment?: unknown }).attachment);
    if (rec.type !== undefined && rec.type !== "user" && rec.type !== "assistant") return [];
    const msg: { role?: string; content?: unknown; model?: string } = rec.message ?? (rec as { role?: string; content?: unknown });
    const role = msg.role ?? rec.type;
    const content = msg.content;

    if (role === "user") {
      // Harness-injected context (a slash command's expanded skill body, a resume nudge) — Claude Code
      // doesn't show it. The cotal wake and task notifications are meta too, and they ARE shown.
      if (rec.isMeta && !isShownMeta(content)) return [];
      return this.feedUser(content);
    }
    if (role === "assistant" && Array.isArray(content)) {
      // "No response requested." is the harness filling an empty turn — Claude Code shows nothing.
      if (msg.model === "<synthetic>" && (content as Part[]).every((p) => p?.type === "text" && /^No response requested\.?$/.test(p.text?.trim() ?? ""))) return [];
      return this.feedAssistant(content as Part[]);
    }
    return [];
  }

  private feedUser(content: unknown): Block[] {
    if (typeof content === "string") return content.trim() ? this.userBlocks(content) : [];
    if (!Array.isArray(content)) return [];
    const parts = content as Part[];
    const blocks: Block[] = [];
    const text = parts
      .filter((p) => p?.type === "text" && p.text?.trim())
      .map((p) => p.text)
      .join(" ");
    if (text.trim()) blocks.push(...this.userBlocks(text));
    for (const p of parts) {
      if (p?.type === "tool_result") {
        const b = this.resultBlock(p);
        if (b) blocks.push(b);
      }
    }
    return blocks;
  }

  private userBlocks(text: string): Block[] {
    return kitEnvelopeBlocks(text) ?? [userTextBlock(text)];
  }

  private resultBlock(p: Part): Block | undefined {
    const pend = p.tool_use_id ? this.pending.get(p.tool_use_id) : undefined;
    if (!pend) return undefined; // result for a hidden/mesh tool → no signal
    this.pending.delete(p.tool_use_id!);
    const isError = p.is_error === true;
    if (pend.name === INBOX_DRAIN) {
      const body = resultText(p.content).trim();
      // "no new messages" is a drain that found nothing — an empty envelope, not something a peer said.
      return body && !/^no new messages/i.test(body) ? { kind: "incoming", text: body } : undefined;
    }
    return { kind: "result", lines: resultSummary(pend.name, pend.input, resultText(p.content), isError), isError };
  }

  private feedAssistant(parts: Part[]): Block[] {
    const blocks: Block[] = [];
    for (const p of parts) {
      if (p?.type === "text" && p.text?.trim()) {
        {
          // A runtime failure is not prose: claude reports API errors and failed background commands
          // as a whole assistant turn, and Claude Code colours them rather than printing them as
          // something the model decided to say.
          const failed = failureText(p.text);
          blocks.push(failed ? { kind: "failure", text: failed } : { kind: "assistant", markdown: p.text.trim() });
        }
      } else if (p?.type === "tool_use" && p.name) {
        const b = this.toolBlock(p);
        if (b) blocks.push(b);
      }
    }
    return blocks;
  }

  private toolBlock(p: Part): Block | undefined {
    const name = p.name!;
    const input = (p.input ?? {}) as Record<string, unknown>;
    const mesh = meshAction(name, input);
    if (mesh === "inbox") {
      if (p.id) this.pending.set(p.id, { name: INBOX_DRAIN, input });
      return undefined;
    }
    if (mesh === "hide") return undefined;
    if (mesh) return mesh;

    if (p.id) this.pending.set(p.id, { name, input });
    return { kind: "tool", name, display: toolDisplayName(name), arg: primaryArg(name, input) };
  }
}

/**
 * Is a turn IN FLIGHT right now, judged from the transcript's tail?
 *
 * Claude closes every completed turn with a `system` record of subtype `turn_duration` (preceded by
 * `stop_hook_summary`). A turn still running ends on an `assistant` record with `stop_reason:
 * "tool_use"` and the `user` record carrying the tool result — no closing marker. So scanning backwards
 * for whichever comes first answers the question exactly:
 *
 *   idle:     … assistant(end_turn) · attachment · system(stop_hook_summary) · system(turn_duration)
 *   working:  … assistant(tool_use) · user(tool_result)
 *
 * WHY THIS BEATS THE MTIME GUESS it replaces: mtime says "wrote something in the last 10 seconds",
 * which misses an agent thinking for a minute and misses one blocked on a slow tool. This is exact for
 * as long as the turn runs, however quiet it is.
 *
 * Returns undefined when the file shows NO completion marker at all — hooks can be disabled, and a
 * transcript without them would otherwise read as permanently working. Undefined means "cannot tell
 * from here", so the caller can fall back rather than assert something false.
 */
export function turnInFlight(tailText: string): boolean | undefined {
  return turnState(tailText).inFlight;
}

/** A tool call the transcript shows STARTED and never answered: the assistant's tool_use record with no
 *  tool_result carrying its id. `startedMs` is that record's own `timestamp` — absent when the record has
 *  none, and then no age may be claimed. */
export interface PendingTool {
  id: string;
  name: string;
  /** One-line gist of the call (Bash: the command's first line) — for the evidence line, not parsing. */
  summary: string;
  startedMs?: number;
}

export interface TurnState {
  /** See {@link turnInFlight}: true running, false closed, undefined cannot tell. */
  inFlight: boolean | undefined;
  /** The OLDEST unanswered tool call of the running turn, if any — the one blocking it. */
  tool?: PendingTool;
  /** The `timestamp` of the NEWEST real message (assistant, or a non-meta user record) the walk saw —
   *  what {@link turnOfProcess} holds against the running process's start. Absent when that record has none. */
  lastMsgMs?: number;
}

/**
 * The turn state as seen by the process running NOW, which started at `startedAt` (ms epoch).
 *
 * A turn can only be in flight inside a live process. When the newest real message predates the process
 * that holds the session, the turn it shows belonged to a process that is gone: claude was killed, restarted
 * (`paw restart`) or hit a usage limit right after writing a prompt — typically a `<task-notification>` that
 * a background shell "didn't finish before the previous session ended", or a DM nudge — and no assistant
 * record ever followed. The resumed process sits idle at its prompt and appends only metadata
 * (permission-mode, cost-state, bridge-session, pr-link …), so read alone the tail says "in flight" forever
 * (queue/harbor, 2026-10-23: `busy` at 0% CPU while their presence said idle).
 *
 * Message timestamps and the process start are both claude's own wall clock on this machine, and a new
 * turn in the current process always writes a fresh message record first, so the comparison is exact.
 * The start is the claim's precondition: without it (or without a message timestamp) the state stands.
 */
export function turnOfProcess(state: TurnState | undefined, startedAt: number | undefined): TurnState | undefined {
  if (!state?.inFlight || startedAt === undefined || state.lastMsgMs === undefined) return state;
  if (state.lastMsgMs >= startedAt) return state;
  return { inFlight: false, lastMsgMs: state.lastMsgMs };
}

type TurnRec = {
  type?: string;
  subtype?: string;
  timestamp?: string;
  isMeta?: boolean;
  isCompactSummary?: boolean;
  isVisibleInTranscriptOnly?: boolean;
  queueTranscriptOnly?: boolean;
  origin?: { kind?: string };
  message?: { stop_reason?: string; content?: unknown };
};

/** The leading text of a user record: a string content, or its first text part. */
function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const first = (content as Part[]).find((p) => p?.type === "text");
  return first?.text ?? "";
}

/**
 * {@link turnInFlight}, plus WHICH tool the running turn is sitting inside and since when.
 *
 * Claude Code only starts the next turn once a tool returns, so an agent inside a hung command is not
 * deaf, it is stuck: every DM queues behind the tool (queue-ea, 2026-09-15: one `fly ssh console` loop
 * sat 51 minutes). The transcript records exactly that — an assistant `tool_use` with no `tool_result`
 * for its id — while the FILE keeps moving: claude appends `queue-operation` records for every DM wake
 * nudge that arrives mid-tool (3/min in that incident). So mtime can never say "stuck in a tool"; only
 * the tool_use record's own timestamp can, and non-message records are skipped here, never read as
 * progress.
 *
 * The walk goes backwards over the CURRENT turn only: it stops at a closing marker, an ended assistant
 * message, or a user PROMPT (a user record carrying no tool_result starts a turn; nothing before it is
 * pending in this one). Parallel calls answered out of order are handled by collecting result ids first.
 */
export function turnState(tailText: string): TurnState {
  const lines = tailText.split("\n");
  let inFlight: boolean | undefined;
  const answered = new Set<string>();
  let tool: PendingTool | undefined;
  let lastMsgMs: number | undefined;
  let sawMsg = false;
  let localCommandDone = false; // walking back past a local command's output: its `<command-name>` record is next
  const done = (inFlightNow: boolean | undefined): TurnState => ({ inFlight: inFlightNow, ...(tool ? { tool } : {}), ...(lastMsgMs !== undefined ? { lastMsgMs } : {}) });
  const noteMsg = (rec: TurnRec) => {
    if (sawMsg) return;
    sawMsg = true;
    const ts = rec.timestamp ? Date.parse(rec.timestamp) : NaN;
    if (Number.isFinite(ts)) lastMsgMs = ts;
  };
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i];
    if (!line) continue;
    let rec: TurnRec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue; // a truncated tail line proves nothing either way
    }
    if (rec.type === "system" && rec.subtype === "turn_duration") {
      return done(inFlight ?? false); // closed — and if nothing followed, closed last
    }
    if (rec.type === "assistant") {
      // `stop_reason` decides, and it must: `turn_duration` is NOT always written. A real transcript
      // was found with a completed turn (`end_turn`) and no turn_duration anywhere in the file, and
      // relying on the marker alone reported that finished session as working forever.
      noteMsg(rec);
      const stop = rec.message?.stop_reason;
      if (stop === "end_turn" || stop === "stop_sequence") return done(inFlight ?? false);
      inFlight ??= true; // tool_use (or an unknown reason) → a step is still in flight
      const content = Array.isArray(rec.message?.content) ? (rec.message!.content as Part[]) : [];
      for (const p of content) {
        if (p?.type !== "tool_use" || !p.id || !p.name || answered.has(p.id)) continue;
        const ts = rec.timestamp ? Date.parse(rec.timestamp) : NaN;
        const input = (p.input ?? {}) as Record<string, unknown>;
        // Walking backwards, a later hit is an OLDER call: the one the turn has waited on longest.
        tool = { id: p.id, name: p.name, summary: primaryArg(p.name, input), ...(Number.isFinite(ts) ? { startedMs: ts } : {}) };
      }
      continue;
    }
    if (rec.type === "user") {
      // Harness-injected context, not a prompt: a resumed session gets a meta "Continue from where you left
      // off." that no turn answers. Read as a prompt, evals showed `busy` for 5h after its restart.
      // Exception: a channel injection (cotal DM/channel message, `origin.kind: "channel"`) is written isMeta
      // too, yet it OPENS a turn exactly like a typed prompt (measured on evals-intern: each of ~1.8k comes
      // after a closed turn or another prompt, never mid-tool, and an assistant record answers it) — a prompt.
      const channel = rec.origin?.kind === "channel";
      if (rec.isMeta && !channel) continue;
      // A compaction summary ("This session is being continued from a previous conversation that ran out of
      // context…", `isCompactSummary: true`, `isVisibleInTranscriptOnly: true`, after a `compact_boundary`
      // system record) is the harness rewriting context, not a prompt: an auto-compact that lands after a
      // finished turn leaves it as the newest user record with nothing answering it. Read as a prompt,
      // evals-intern/mcp-intern showed `busy` for hours at 0% CPU while presence said idle (2026-10-24).
      // Skipping it lets the walk reach the turn it followed: closed (end_turn) stays closed, a compaction
      // mid-turn (tool_result before it) still reads as running.
      if (rec.isCompactSummary || rec.isVisibleInTranscriptOnly) continue;
      // A record the harness queued "transcript only" (`queueTranscriptOnly: true`) is written to the file and
      // never run as a turn. On resume claude writes one `<task-notification>` per background task of the
      // PREVIOUS process (`<status>stopped</status>`, "…didn't finish before the previous session ended",
      // `origin.kind: "task-notification"`, `promptSource: "system"`), seconds AFTER the new process started —
      // so turnOfProcess can't discount it. Read as a prompt, harbor showed `busy` for 1h+ at ~0% CPU while
      // presence said idle (2026-10-27; queue/harbor 2026-10-23 too). Measured over every local transcript:
      // 23 such records (stopped, plus a few session-task completed/failed), not one ever answered by an
      // assistant record; a normal task-notification never carries the flag and still opens a turn.
      if (rec.queueTranscriptOnly) continue;
      const content = rec.message?.content;
      // A LOCAL slash command (/compact, /model, /login …) never reaches the model: claude writes the
      // `<command-name>` record, then `<local-command-stdout>` (or -stderr) with its output. The pair is
      // transparent to the turn — a manual /compact after a finished turn must not read as one in flight.
      // (A prompt-type command like /dream gets no local output, so its `<command-name>` stays a prompt.)
      const text = userText(content);
      if (/^<local-command-std(out|err)>/.test(text)) {
        localCommandDone = true;
        continue;
      }
      if (localCommandDone && text.startsWith("<command-name>")) {
        localCommandDone = false;
        continue;
      }
      localCommandDone = false;
      noteMsg(rec);
      // An Esc'd turn ends on claude's own "[Request interrupted by user…]" text record — no turn_duration,
      // no end_turn (measured in the paw unstick e2e). Read as running, an interrupted agent would show
      // `busy` until something else woke it.
      const interruptedTurn = Array.isArray(content) && (content as Part[]).some((p) => p?.type === "text" && p.text?.startsWith("[Request interrupted by user"));
      if (interruptedTurn) return done(inFlight ?? false);
      inFlight ??= true; // a tool result or a new prompt — either way the turn continues
      const results = Array.isArray(content) ? (content as Part[]).filter((p) => p?.type === "tool_result") : [];
      if (results.length === 0) return done(inFlight); // a prompt opens this turn — nothing older is pending in it
      for (const r of results) if (r.tool_use_id) answered.add(r.tool_use_id);
    }
  }
  return done(inFlight);
}

/** Read the last `bytes` of a file as text, dropping a leading partial line. Cheap on huge transcripts. */
export function tailRead(file: string, bytes: number): string {
  const size = statSync(file).size;
  const start = Math.max(0, size - bytes);
  const fd = openSync(file, "r");
  try {
    const buf = Buffer.alloc(size - start);
    readSync(fd, buf, 0, buf.length, start);
    let s = buf.toString("utf8");
    if (start > 0) s = s.slice(s.indexOf("\n") + 1); // drop the partial first line
    return s;
  } finally {
    closeSync(fd);
  }
}

/** The tool_result a transcript tail carries for `toolUseId`, if any — how `paw unstick` confirms the
 *  interrupt landed (an Esc'd tool gets a result record like any other). `interrupted` is claude's own
 *  `toolUseResult.interrupted` flag when the record carries one; absent means unknown, not false. */
export function toolResultFor(
  tailText: string,
  toolUseId: string,
): { isError: boolean; text: string; interrupted?: boolean } | undefined {
  for (const line of tailText.split("\n")) {
    if (!line.includes(toolUseId)) continue;
    let rec: { type?: string; message?: { content?: unknown }; toolUseResult?: { interrupted?: unknown } };
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    if (rec.type !== "user" || !Array.isArray(rec.message?.content)) continue;
    const hit = (rec.message!.content as Part[]).find((p) => p?.type === "tool_result" && p.tool_use_id === toolUseId);
    if (!hit) continue;
    // Measured 2026-09-16 (claude 2.1.273), Esc pressed on a running Bash: the result record carries
    // `toolDenialKind: "user-rejected"` and `toolUseResult: "User rejected tool use"` (is_error true),
    // followed by a user text record "[Request interrupted by user for tool use]". A Bash that returned
    // on its own carries an object `toolUseResult` with a boolean `interrupted` instead.
    const denial = (rec as { toolDenialKind?: unknown }).toolDenialKind === "user-rejected" || (rec.toolUseResult as unknown) === "User rejected tool use";
    const flag = denial ? true : rec.toolUseResult && typeof rec.toolUseResult === "object" ? rec.toolUseResult.interrupted : undefined;
    return { isError: hit.is_error === true, text: resultText(hit.content), ...(typeof flag === "boolean" ? { interrupted: flag } : {}) };
  }
  return undefined;
}
