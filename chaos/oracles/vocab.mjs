// The CLI's refusal vocabulary, as the oracles read it: the words a user is promised when a verb says no. This is
// the one place the suite couples to wording, and it couples to the user-facing CONTRACT (src/ux.ts's terms plus the
// fixed refusals `paw dm` / `paw restart` print), never to a sentence: a refusal must name WHAT did not happen in one
// of these words AND name the thing it is about (the agent, or the mesh/space). Rewording a message keeps the suite
// green as long as it still says, in these words, that nothing was sent / who is unreachable.
//   not sent · nothing was sent · NOT sent — the message did not go out
//   not confirmed — it went out but no ack came back before the budget ended: it may or may not have landed
//   unreachable · offline · isn't answering / not answering · stayed offline — why
//   no agent · unknown · not … known — the name means nothing here
//   first-run · blocker · log in — a wake the agent's own setup refused (B4's blocker/exit-1 boots)
//   never reached the mesh · did not come up · process is gone — a wake whose seat never joined (src/control.ts's
//   seat witness: "spawn is an acceptance, not an outcome")
export const REFUSAL = /\b(?:not sent|nothing was sent|not confirmed|unreachable|offline|isn['’]t answering|not answering|no agent|unknown|not (?:\w+ )?known|first-run|blocker|log ?in|never reached the mesh|did not come up|process is gone)\b/i;

const esc = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** A non-zero exit says why: a refusal word AND it names the agent, or the mesh / its space. */
export function refusalReason(stderr, agent) {
  const t = stderr ?? "";
  if (!REFUSAL.test(t)) return false;
  const about = [agent && new RegExp(`(^|[^\\w-])${esc(agent)}([^\\w-]|$)`), /\bmesh\b/i, /\bmanager\b/i, /\bspace\b/i].filter(Boolean);
  return about.some((re) => re.test(t));
}

/** A dm to a never-seen name is refused as unknown, naming it. */
export function unknownNameRefusal(stderr, agent) {
  const t = stderr ?? "";
  return /\bno agent\b|\bunknown\b|\bnot (?:\w+ )?known\b/i.test(t) && !!agent && t.includes(agent);
}
