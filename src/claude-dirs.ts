/** Where Claude Code keeps its user state — the one resolution every paw read or write of it goes through. */
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

export interface ClaudeDirs {
  /** claude's config dir: `$CLAUDE_CONFIG_DIR`, else `~/.claude` */
  config: string;
  /** claude's user config file (folder trust, user/local MCP scope): `$CLAUDE_CONFIG_DIR/.claude.json`, else `~/.claude.json` */
  userJson: string;
}

export function claudeDirs(env: NodeJS.ProcessEnv = process.env, home = homedir()): ClaudeDirs {
  const dir = env.CLAUDE_CONFIG_DIR?.trim();
  if (dir && !isAbsolute(dir)) throw new Error(`paw: CLAUDE_CONFIG_DIR="${dir}" is not absolute — claude resolves a relative one per folder, so paw cannot know which config it reads`);
  return { config: dir || join(home, ".claude"), userJson: join(dir || home, ".claude.json") };
}
