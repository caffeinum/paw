/**
 * Hermetic: chaos B3's order rules (chaos/oracles/b3.mjs) on synthetic event streams — no docker, no paw.
 *
 *   O1 first hand-offs in typed order, unmarked: no violation
 *   O2 a line paw published late (its first receipt UNMARKED, after a later line's): 2-order — the sending side
 *   O3 the round-5 shape — the one line of a session typed into a timeout toxic, its only receipt cotal's marked
 *      re-delivery (delivery 2) 60s later, past newer lines: no 2-order (cotal's at-least-once recovery), counted
 *   O4 first hand-offs lost systematically (5 of 100 lines only as re-deliveries) are red even IN order: 2-redelivered
 *   O5 a line handed over once, unmarked, plus one marked copy later: in order, once — no violation
 *
 *   node scripts/check-chaos-b3.ts
 */
import { b3 } from "../chaos/oracles/b3.mjs";
import { index, REDELIVERY_RATE_BOUND } from "../chaos/oracles/lib.mjs";

let fails = 0;
const ok = (label: string, cond: boolean, detail = "") => {
  console.log(`${cond ? "✓" : "✗"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!cond) fails++;
};

type Receipt = { at: number; redelivery?: number };
/** One chat session to beta/s1: `lines` typed one second apart from t=10s, each with its receipts (ms after start). */
function session(lines: Array<{ receipts: Receipt[] }>): ReturnType<typeof b3> {
  const T = 1_000_000;
  const events: Array<Record<string, unknown>> = [{ kind: "chat.start", session: "chat1", space: "beta", target: "s1", t: T }];
  lines.forEach((l, i) => {
    const nonce = `n${String(i).padStart(6, "0")}`;
    const line = `L${i}:${nonce}`;
    const typedAt = T + 10_000 + i * 1_000;
    events.push({ kind: "chat.type", session: "chat1", nonce, line, t: typedAt, ...(i < 2 ? { early: true } : {}) });
    for (const r of l.receipts)
      events.push({ kind: "stub.recv", space: "beta", name: "s1", nonce, text: line, t: typedAt + r.at, redelivery: r.redelivery ?? null, repeat: false, historical: false });
  });
  const end = T + 10_000 + lines.length * 1_000 + 120_000;
  events.push({ kind: "pty.screen", session: "chat1", text: "◌ sending…", t: T + 5_000 });
  events.push({ kind: "chat.quit", session: "chat1", t: end });
  events.push({ kind: "chat.end", session: "chat1", t: end + 500, exit: 0, quitMs: 500 });
  events.sort((a, b) => (a.t as number) - (b.t as number));
  return b3(index(events, { spaces: ["beta"] }));
}
const rules = (v: ReturnType<typeof b3>) => v.violations.map((x: { rule: string }) => x.rule);
const inOrder = (n: number): Array<{ receipts: Receipt[] }> => Array.from({ length: n }, () => ({ receipts: [{ at: 50 }] }));

const o1 = session(inOrder(100));
ok("O1 first hand-offs in typed order, unmarked: no violation", rules(o1).length === 0, JSON.stringify(rules(o1)));

const o2 = inOrder(100);
o2[40] = { receipts: [{ at: 5_000 }] }; // L40 handed over 5s late, unmarked: L41..L44 got there first
const v2 = session(o2);
ok("O2 a line handed over late with no marker (paw published it late) is a 2-order", rules(v2).includes("2-order"), JSON.stringify(v2.violations.map((x: { msg: string }) => x.msg)));

const o3 = inOrder(100);
o3[40] = { receipts: [{ at: 60_000, redelivery: 2 }] }; // the round-5 shape: only delivery 2, ack_wait later
const v3 = session(o3);
ok("O3 a lost first hand-off cotal re-delivers (marked) after ack_wait, past newer lines, is not a 2-order", !rules(v3).includes("2-order"), JSON.stringify(v3.violations.map((x: { msg: string }) => x.msg)));
ok("O3 …nor a 2-redelivered: one line of 100 is within the bound", !rules(v3).includes("2-redelivered") && 1 / 100 <= REDELIVERY_RATE_BOUND, JSON.stringify(rules(v3)));
ok("O3 …and every other line still holds the order rule (O2's late unmarked line beside it is red)", (() => {
  const both = [...o3];
  both[70] = { receipts: [{ at: 5_000 }] };
  return rules(session(both)).includes("2-order");
})());

const o4 = inOrder(100);
for (const i of [10, 30, 50, 70, 90]) o4[i] = { receipts: [{ at: 500, redelivery: 2 }] }; // lost first hand-offs, IN order
const v4 = session(o4);
ok("O4 five of 100 lines only as cotal re-deliveries is red even in order: 2-redelivered", rules(v4).includes("2-redelivered") && !rules(v4).includes("2-order"), JSON.stringify(v4.violations.map((x: { msg: string }) => x.msg)));

const o5 = inOrder(100);
o5[40] = { receipts: [{ at: 50 }, { at: 60_000, redelivery: 2 }] };
const v5 = session(o5);
ok("O5 a line handed over in order plus one marked copy later: no violation (once admits one marked copy)", rules(v5).length === 0, JSON.stringify(rules(v5)));

console.log(fails ? `\n${fails} failure(s)` : "\nall B3 oracle checks passed");
process.exit(fails ? 1 : 0);
