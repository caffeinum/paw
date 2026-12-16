/**
 * The phone path's durable setting (docs/notes/web.md "Phone (tailnet)"): which MagicDNS host `tailscale
 * serve` answers on and the ONE Tailscale login let through it, per space, so `paw web` (and the launchd
 * job `paw launchd install` regenerates with no extra args) turns the phone path on by itself.
 *
 * Stored at `spaces/<space>/web-phone.json`, 0600 — the login is the operator's private fact. A wrong mode
 * or a malformed file is refused, never repaired or skipped: skipping would silently drop phone access.
 * The `--tailnet-host`/`--tailnet-login` flags still work and win over the file.
 *
 *   paw web phone                          — show the setting (login masked)
 *   paw web phone on [--host h] [--login l] — write it; without flags, read both from `tailscale status --json`
 *   paw web phone off                      — remove it
 *
 * A leaf: src/web.ts imports this, never the reverse.
 */
import { spawnSync } from "node:child_process";
import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { spaceDir } from "./addressing.ts";

/**
 * The phone path: `tailscale serve` terminates HTTPS on the machine's MagicDNS name and proxies to the
 * loopback bind, keeping the browser's Host. Naming that host AND the one Tailscale login allowed through
 * it is the whole opt-in — never hard-coded, because both are this operator's private facts.
 */
export interface Tailnet {
  /** `<machine>.<tailnet>.ts.net`, lowercased, no scheme, no port (serve answers on 443). */
  host: string;
  /** The `Tailscale-User-Login` serve stamps on every request from a user-owned device. */
  login: string;
}

const TAILNET_HOST_RE = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** Both halves or neither: a host without a login would let every tailnet device in, and a login
 *  without a host names nothing to answer on. */
export function parseTailnet(host: string | undefined, login: string | undefined): Tailnet {
  if (!host || !login) throw new Error("paw: --tailnet-host and --tailnet-login go together — the phone path needs the MagicDNS name AND the one Tailscale login allowed through it");
  const h = host.toLowerCase();
  if (!TAILNET_HOST_RE.test(h)) throw new Error(`paw: --tailnet-host "${host}" is not a hostname — pass the bare MagicDNS name (<machine>.<tailnet>.ts.net), no scheme or port`);
  if (/\s|,/.test(login)) throw new Error("paw: --tailnet-login is one Tailscale login (as serve sends it in Tailscale-User-Login), no spaces or commas");
  return { host: h, login };
}

/** Path only — reading or showing the setting must not create `spaces/<space>/` (spaceDir mkdirs). */
export function webPhonePath(space: string): string {
  return join(process.env.PAW_HOME?.trim() || join(homedir(), ".paw"), "spaces", space, "web-phone.json");
}

/** `operator@example.com` → `o***@e***`. The login never appears in full in normal output. */
export function maskLogin(login: string): string {
  const at = login.indexOf("@");
  if (at < 0) return `${login.slice(0, 1)}***`;
  return `${login.slice(0, 1)}***@${login.slice(at + 1, at + 2)}***`;
}

/** The space's phone setting, or undefined when there is none. A file that exists but is not a 0600
 *  regular file holding {host, login} is an error — never "no phone". */
export function readWebPhone(space: string): Tailnet | undefined {
  const path = webPhonePath(space);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    if (code === "ELOOP") throw new Error(`paw: ${path} is a symlink, not a regular file — remove it and run \`paw web phone on\``);
    throw e;
  }
  let text: string;
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`paw: ${path} is not a regular file — remove it and run \`paw web phone on\``);
    const mode = st.mode & 0o777;
    if (mode !== 0o600) throw new Error(`paw: ${path} is mode ${mode.toString(8)}, must be 600 — it names the one Tailscale login let in; \`chmod 600 ${path}\` if that was you`);
    const uid = process.getuid?.();
    if (uid !== undefined && st.uid !== uid) throw new Error(`paw: ${path} is owned by uid ${st.uid}, not you (uid ${uid}) — remove it and run \`paw web phone on\``);
    text = readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    // Not the parser's message: it quotes the file, and the file holds the login.
    throw new Error(`paw: ${path} is not valid JSON — fix it, or \`paw web phone off\` then \`paw web phone on\``);
  }
  const r = v as Partial<Tailnet> | null;
  if (typeof r !== "object" || r === null || typeof r.host !== "string" || typeof r.login !== "string")
    throw new Error(`paw: ${path} is malformed (needs {"host", "login"} strings) — fix it, or \`paw web phone off\` then \`paw web phone on\``);
  try {
    return parseTailnet(r.host, r.login);
  } catch (e) {
    throw new Error(`${(e as Error).message} — in ${path}`);
  }
}

export function writeWebPhone(space: string, t: Tailnet): string {
  const path = join(spaceDir(space), "web-phone.json");
  const tmp = `${path}.${process.pid}.tmp`;
  // A leftover tmp (wrong mode, or a symlink) must not shape the new file: remove it, then create exclusively.
  rmSync(tmp, { force: true });
  writeFileSync(tmp, `${JSON.stringify({ host: t.host, login: t.login }, null, 2)}\n`, { flag: "wx", mode: 0o600 });
  renameSync(tmp, path);
  return path;
}

/** Returns whether a setting existed. */
export function removeWebPhone(space: string): boolean {
  const path = webPhonePath(space);
  if (!existsSync(path)) return false;
  rmSync(path);
  return true;
}

/** What `paw web` serves the phone path with: the flags when given (they win), else the file, else none. */
export function resolveTailnet(flags: Tailnet | undefined, space: string): { tailnet?: Tailnet; source: "flags" | "file" | "none"; overridden: boolean } {
  if (flags) return { tailnet: flags, source: "flags", overridden: existsSync(webPhonePath(space)) };
  const file = readWebPhone(space);
  return file ? { tailnet: file, source: "file", overridden: false } : { source: "none", overridden: false };
}

/** This machine's MagicDNS name and its owner's login, from `tailscale status --json`. */
export function tailnetFromStatus(raw: string): Tailnet {
  let j: {
    BackendState?: string;
    Self?: { DNSName?: string; UserID?: number; Tags?: string[] };
    User?: Record<string, { LoginName?: string }>;
  };
  try {
    j = JSON.parse(raw);
  } catch (e) {
    throw new Error(`paw: \`tailscale status --json\` did not print JSON (${(e as Error).message})`);
  }
  if (j.BackendState !== "Running") throw new Error(`paw: tailscale is ${j.BackendState ?? "in an unknown state"}, not Running — log in (\`tailscale up\`) or pass --host and --login`);
  const dns = j.Self?.DNSName?.replace(/\.$/, "");
  if (!dns) throw new Error("paw: `tailscale status --json` has no Self.DNSName — is MagicDNS on? Pass --host");
  if (j.Self?.Tags?.length) throw new Error("paw: this machine is a tagged device, so it has no owning login — pass --login <the Tailscale login allowed in>");
  const uid = j.Self?.UserID;
  const login = uid === undefined ? undefined : j.User?.[String(uid)]?.LoginName;
  if (!login) throw new Error("paw: `tailscale status --json` names no login for this machine's user — pass --login");
  return parseTailnet(dns, login);
}

function tailscaleStatus(): string {
  const r = spawnSync("tailscale", ["status", "--json"], { encoding: "utf8", timeout: 10_000 });
  if (r.error) {
    if ((r.error as NodeJS.ErrnoException).code === "ENOENT") throw new Error("paw: `tailscale` is not on PATH — install Tailscale, or pass --host and --login");
    throw new Error(`paw: \`tailscale status --json\` failed: ${r.error.message}`);
  }
  if (r.status !== 0) throw new Error(`paw: \`tailscale status --json\` exited ${r.status}: ${r.stderr.trim() || "(no output)"} — is tailscaled running?`);
  return r.stdout;
}

function describe(space: string, t: Tailnet): string {
  return `phone path ON for space ${space}: https://${t.host}/m, one login allowed (${maskLogin(t.login)}) · ${webPhonePath(space)}`;
}

/** `paw web phone [on|off] [--host h] [--login l] [--port N] [--space s]`. Returns the lines it printed. */
export function webPhone(argv: string[], defaults: { space: () => string; port: number; isKnownSpace: (space: string) => boolean }): string[] {
  let mode: "on" | "off" | undefined;
  let host: string | undefined;
  let login: string | undefined;
  let space: string | undefined;
  let port = defaults.port;
  const value = (i: number, flag: string): string => {
    const v = argv[i];
    if (v === undefined || v === "" || v.startsWith("--")) throw new Error(`paw web phone: ${flag} needs a value`);
    return v;
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "on" || a === "off") {
      if (mode) throw new Error(`paw web phone: one mode at a time (got ${mode} and ${a})`);
      mode = a;
    } else if (a === "--host") host = value(++i, a);
    else if (a === "--login") login = value(++i, a);
    else if (a === "--space") space = value(++i, a);
    else if (a === "--port") {
      const n = Number(value(++i, a));
      if (!Number.isInteger(n) || n < 1 || n > 65535) throw new Error("paw web phone: --port needs a port number (1-65535)");
      port = n;
    } else throw new Error(`paw web phone: unknown argument "${a}" — usage: paw web phone [on [--host h] [--login l] [--port N] | off] [--space s]`);
  }
  if (mode !== "on" && (host !== undefined || login !== undefined)) throw new Error("paw web phone: --host/--login only go with `on`");
  const s = space ?? defaults.space();
  if (!defaults.isKnownSpace(s)) throw new Error(`paw web phone: unknown space "${s}" — no spaces/${s} under paw's home`);
  const out: string[] = [];
  if (mode === "on") {
    let t: Tailnet;
    if (host !== undefined && login !== undefined) t = parseTailnet(host, login);
    else {
      const ts = tailnetFromStatus(tailscaleStatus());
      t = parseTailnet(host ?? ts.host, login ?? ts.login);
    }
    writeWebPhone(s, t);
    out.push(describe(s, t));
    out.push(`expose it (once): tailscale serve --bg --https=443 http://127.0.0.1:${port}`);
    out.push("restart paw web (or its launchd job) to pick it up");
  } else if (mode === "off") {
    out.push(removeWebPhone(s) ? `phone path OFF for space ${s} — restart paw web to drop it` : `phone path already off for space ${s}`);
  } else {
    const t = readWebPhone(s);
    out.push(t ? describe(s, t) : `phone path off for space ${s} (no ${webPhonePath(s)}) — \`paw web phone on\` to set it`);
  }
  for (const l of out) console.log(l);
  return out;
}
