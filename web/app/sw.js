/**
 * The phone chat's service worker (docs/notes/web.md "Push"): shows the daemon's pushes, opens the chat
 * a notification names, and keeps the /m shell for launches with no connection. API calls and /ws are
 * never touched — no stale data is ever served as live.
 */
const SHELL = "paw-m-shell-v1";
const SHELL_PATHS = new Set(["/m", "/m/", "/m.html", "/m.js", "/m-model.js", "/md.js", "/read-state.js", "/pending.js", "/manifest.webmanifest", "/apple-touch-icon.png", "/icon-512.png"]);

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k !== SHELL) await caches.delete(k);
      await self.clients.claim();
    })(),
  );
});

/** Network first, so a rebuilt bundle always wins when paw is reachable; the cached copy only when not. */
self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin || !SHELL_PATHS.has(url.pathname)) return;
  event.respondWith(
    (async () => {
      const cache = await caches.open(SHELL);
      try {
        const res = await fetch(req);
        if (res.ok) await cache.put(req, res.clone());
        return res;
      } catch (e) {
        const hit = await cache.match(req, { ignoreSearch: true });
        if (hit) return hit;
        throw e;
      }
    })(),
  );
});

/** iOS revokes a subscription whose pushes show nothing, so every push shows a notification. */
self.addEventListener("push", (event) => {
  let p = {};
  try {
    p = event.data ? event.data.json() : {};
  } catch {
    p = { preview: event.data ? event.data.text() : "" };
  }
  const agent = typeof p.agent === "string" && p.agent ? p.agent : "paw";
  const url = typeof p.url === "string" ? p.url : "/m";
  const jobs = [self.registration.showNotification(agent, { body: p.preview || "New message", tag: `paw-${agent}`, data: { url, agent }, icon: "/apple-touch-icon.png" })];
  if (typeof p.unread === "number" && self.navigator.setAppBadge) jobs.push(p.unread > 0 ? self.navigator.setAppBadge(p.unread) : self.navigator.clearAppBadge());
  event.waitUntil(Promise.all(jobs).catch(() => {}));
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { url = "/m", agent } = event.notification.data ?? {};
  event.waitUntil(
    (async () => {
      const wins = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
      const win = wins.find((w) => new URL(w.url).pathname.startsWith("/m")) ?? wins[0];
      if (win) {
        await win.focus();
        win.postMessage({ open: agent });
        return;
      }
      await self.clients.openWindow(url);
    })(),
  );
});
