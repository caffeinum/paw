/**
 * The phone's beads feed (`/m` → Beads, `GET /api/beads`): the fleet's bd list folded into what the
 * operator acts on. Pure — the bd reads live in src/tasks.ts, the route in src/web.ts — so check:web
 * pins the grouping, the sort and the needs-you rule without a bd. docs/notes/web.md "Phone (tailnet)".
 */
import { CLOSED_WINDOW_DAYS, isOpen, type Task, type TaskComment } from "./tasks.ts";

/** Each list is cut here; the `*Total` fields keep the real counts. */
export const FEED_CAP = 200;
/** "Active now" = in progress or blocked, touched within this window. */
export const ACTIVE_WINDOW_HOURS = 72;
/** Needs you shows only asks with activity in this window; an older one stays in bd, off the phone. */
export const NEEDS_WINDOW_DAYS = 7;

export type AskVerb = "Asks" | "Decide" | "Approve";

export interface FeedComment {
  by: string;
  at: string;
  text: string;
}

export interface FeedRow {
  id: string;
  title: string;
  status: string;
  priority?: number;
  type?: string;
  assignee?: string;
  createdBy?: string;
  /** max(updated_at, newest comment) — what the lists sort on. */
  activityAt: string;
  commentCount: number;
  latest?: FeedComment;
  /** Open beads this one waits on (bd `blocks` dependencies). */
  waitsOn?: string[];
  /** The subset of {@link waitsOn} that are the operator's own open asks. */
  waitsOnYou?: string[];
  /** Only on needs-you rows: how the ask reads ("Decide: …"). */
  verb?: AskVerb;
  description?: string;
  closedAt?: string;
}

export interface Feed {
  workspace: string;
  updatedAt: string;
  me: string;
  needsYou: FeedRow[];
  needsYouTotal: number;
  active: FeedRow[];
  activeTotal: number;
  done: FeedRow[];
  doneTotal: number;
  /** Every bead the list read returned (open + the closed window). */
  total: number;
}

const VERB = /^(Decide|Approve)\b\s*:?\s*/;

/** The ask verb a title leads with, and the title without it. Anything else reads as "Asks". */
export function askVerb(title: string): { verb: AskVerb; rest: string } {
  const m = VERB.exec(title);
  if (m && m[0].length < title.length) return { verb: m[1] as AskVerb, rest: title.slice(m[0].length) };
  return { verb: "Asks", rest: title };
}

const ms = (iso: string | undefined): number => {
  const t = iso ? Date.parse(iso) : NaN;
  return Number.isFinite(t) ? t : -Infinity;
};

/** The bead's own time (updated_at, else created_at) — a time the phone can't read throws here, as a
 *  502 naming the bead, instead of crashing the phone's render. */
function stampOf(id: string, updatedAt: string | undefined, createdAt: string | undefined): string {
  const at = updatedAt ?? createdAt;
  if (!at) throw new Error(`bead ${id}: bd gave neither updated_at nor created_at`);
  if (!Number.isFinite(Date.parse(at))) throw new Error(`bead ${id}: bd gave an unreadable time "${at}"`);
  return at;
}

function activityOf(t: Task, comments: TaskComment[]): string {
  let best = stampOf(t.id, t.updatedAt, t.createdAt);
  for (const c of comments) if (ms(c.createdAt) > ms(best)) best = c.createdAt;
  return best;
}

/** The newest comment by time (bd's order is oldest first, but a clock-skewed writer can break it). */
function newest(comments: TaskComment[]): TaskComment | undefined {
  let out: TaskComment | undefined;
  for (const c of comments) if (!out || ms(c.createdAt) >= ms(out.createdAt)) out = c;
  return out;
}

/**
 * Whether a bead waits on the operator:
 *  - it is assigned to them,
 *  - it is an ask by type (`decision`) or by title ("Decide: …", "Approve: …"),
 *  - it is blocked and nothing in bd stands in its way — a person does, and the person a blocked
 *    bead escalates to is the operator,
 *  - or it waits on one of the operator's own open asks.
 * Closed and deferred beads never do. buildFeed also drops one with no activity in NEEDS_WINDOW_DAYS.
 */
export function needsYou(t: Task, me: string, openAsks: ReadonlySet<string>, openIds: ReadonlySet<string>): boolean {
  if (!isOpen(t) || t.status === "deferred") return false;
  if (t.assignee === me) return true;
  if (t.type === "decision" || askVerb(t.title).verb !== "Asks") return true;
  const blockers = (t.waitsOn ?? []).filter((id) => openIds.has(id));
  if (t.status === "blocked" && blockers.length === 0) return true;
  return blockers.some((id) => openAsks.has(id));
}

const byActivity = (a: FeedRow, b: FeedRow): number => ms(b.activityAt) - ms(a.activityAt) || a.id.localeCompare(b.id);

/**
 * Group the list read into the three sections. `comments` = every bead's thread (src/tasks.ts
 * allComments); a bead absent from it has none. `now` is a parameter so the windows are testable.
 */
export function buildFeed(tasks: Task[], comments: ReadonlyMap<string, TaskComment[]>, me: string, opts: { now: number; workspace: string }): Feed {
  if (!me) throw new Error("buildFeed: the operator's bd name is empty");
  const openIds = new Set(tasks.filter(isOpen).map((t) => t.id));
  const openAsks = new Set(tasks.filter((t) => isOpen(t) && t.assignee === me).map((t) => t.id));
  const needs: FeedRow[] = [];
  const active: FeedRow[] = [];
  const done: FeedRow[] = [];
  const activeSince = opts.now - ACTIVE_WINDOW_HOURS * 3_600_000;
  const closedSince = opts.now - CLOSED_WINDOW_DAYS * 86_400_000;
  const needsSince = opts.now - NEEDS_WINDOW_DAYS * 86_400_000;
  for (const t of tasks) {
    const cs = comments.get(t.id) ?? [];
    const last = newest(cs);
    const waitsOn = (t.waitsOn ?? []).filter((id) => openIds.has(id));
    const waitsOnYou = waitsOn.filter((id) => openAsks.has(id));
    const row: FeedRow = {
      id: t.id,
      title: t.title,
      status: t.status,
      priority: t.priority,
      type: t.type,
      assignee: t.assignee,
      createdBy: t.createdBy,
      activityAt: activityOf(t, cs),
      commentCount: Math.max(cs.length, t.comments ?? 0),
      latest: last ? { by: last.author, at: last.createdAt, text: last.text } : undefined,
      waitsOn: waitsOn.length ? waitsOn : undefined,
      waitsOnYou: waitsOnYou.length ? waitsOnYou : undefined,
      description: t.description,
      closedAt: t.closedAt,
    };
    if (!isOpen(t)) {
      if (ms(t.closedAt) >= closedSince) done.push(row);
    } else if (needsYou(t, me, openAsks, openIds)) {
      if (ms(row.activityAt) < needsSince) continue;
      needs.push({ ...row, verb: t.type === "decision" && askVerb(t.title).verb === "Asks" ? "Decide" : askVerb(t.title).verb });
    } else if ((t.status === "in_progress" || t.status === "blocked") && ms(row.activityAt) >= activeSince) {
      active.push(row);
    }
  }
  needs.sort(byActivity);
  active.sort(byActivity);
  done.sort((a, b) => ms(b.closedAt) - ms(a.closedAt) || a.id.localeCompare(b.id));
  return {
    workspace: opts.workspace,
    updatedAt: new Date(opts.now).toISOString(),
    me,
    needsYou: needs.slice(0, FEED_CAP),
    needsYouTotal: needs.length,
    active: active.slice(0, FEED_CAP),
    activeTotal: active.length,
    done: done.slice(0, FEED_CAP),
    doneTotal: done.length,
    total: tasks.length,
  };
}

export interface BeadDep {
  id: string;
  title?: string;
  status?: string;
  /** bd's dependency_type: blocks, parent-child, related… */
  kind?: string;
}

export interface BeadCard {
  id: string;
  title: string;
  status: string;
  priority?: number;
  type?: string;
  assignee?: string;
  createdBy?: string;
  createdAt?: string;
  updatedAt?: string;
  description?: string;
  parent?: string;
  deps: BeadDep[];
  labels: string[];
  externalRef?: string;
  closedAt?: string;
  closeReason?: string;
  activityAt: string;
  /** EVERY comment, oldest first. */
  comments: FeedComment[];
}

const str = (v: unknown): string | undefined => (typeof v === "string" && v ? v : undefined);

/**
 * One bead for the card: `bd show <id> --json` (array of one, or the object) plus its whole thread.
 * Labels lose bd's internal `cf:*`. Throws on a shape it can't read — the card shows the error.
 */
export function beadCard(shownJson: string, comments: TaskComment[]): BeadCard {
  const parsed: unknown = JSON.parse(shownJson);
  const r = (Array.isArray(parsed) ? parsed[0] : parsed) as Record<string, unknown> | undefined;
  if (!r || typeof r !== "object" || typeof r.id !== "string" || typeof r.title !== "string" || typeof r.status !== "string") {
    throw new Error("bd show --json did not return a bead");
  }
  const deps: BeadDep[] = Array.isArray(r.dependencies)
    ? (r.dependencies as Array<Record<string, unknown>>)
        .filter((d) => d && typeof d === "object" && (typeof d.id === "string" || typeof d.depends_on_id === "string"))
        .map((d) => ({ id: (str(d.id) ?? str(d.depends_on_id)) as string, title: str(d.title), status: str(d.status), kind: str(d.dependency_type) ?? str(d.type) }))
    : [];
  const thread = [...comments].sort((a, b) => ms(a.createdAt) - ms(b.createdAt)).map((c) => ({ by: c.author, at: c.createdAt, text: c.text }));
  const updatedAt = str(r.updated_at);
  const createdAt = str(r.created_at);
  let activityAt = stampOf(r.id, updatedAt, createdAt);
  for (const c of thread) if (ms(c.at) > ms(activityAt)) activityAt = c.at;
  return {
    id: r.id,
    title: r.title,
    status: r.status,
    priority: typeof r.priority === "number" ? r.priority : undefined,
    type: str(r.issue_type),
    assignee: str(r.assignee),
    createdBy: str(r.created_by),
    createdAt,
    updatedAt,
    description: str(r.description),
    parent: str(r.parent) ?? deps.find((d) => d.kind === "parent-child")?.id,
    deps: deps.filter((d) => d.kind !== "parent-child"),
    labels: Array.isArray(r.labels) ? r.labels.filter((l): l is string => typeof l === "string" && !l.startsWith("cf:")) : [],
    externalRef: str(r.external_ref),
    closedAt: str(r.closed_at),
    closeReason: str(r.close_reason),
    activityAt,
    comments: thread,
  };
}

/** A bead id as bd prints them — also the guard that keeps a path segment from becoming a bd flag. */
export const BEAD_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
