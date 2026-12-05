#!/usr/bin/env node
// A bare mesh seat in its OWN process, so a test can SIGKILL it: it registers presence under <name> in <space> on
// <server>, consumes its DM inbox (each DM's text is one line on stdout), and prints "up <id>" once it is on the mesh.
// A SIGKILL leaves its presence record reading live until cotal ages it out — the shape of a crashed agent.
//   node scripts/fixtures/mesh-seat.mjs <space> <server> <name>
import "../../src/broker-guard-nats.ts";
import { CotalEndpoint } from "@cotal-ai/core";

const [space, server, name] = process.argv.slice(2);
if (!space || !server || !name) {
  process.stderr.write("usage: mesh-seat.mjs <space> <server> <name>\n");
  process.exit(2);
}
const ep = new CotalEndpoint({ space, servers: server, channels: [], registerPresence: true, consume: true, watchPresence: false, card: { name, kind: "agent" } });
ep.on("message", (m) => {
  if (m.to) process.stdout.write(`${m.parts.map((p) => (p.kind === "text" ? p.text : "")).join(" ")}\n`);
});
ep.on("error", () => {});
ep.on("warning", () => {});
await ep.start();
process.stdout.write(`up ${ep.card.id}\n`);
process.on("SIGTERM", () => void ep.stop().finally(() => process.exit(0)));
