#!/usr/bin/env bun
/**
 * Serves comb's page against a fixture from build.ts, with the fake `claude`
 * and the fake hive MCP server. Nothing reads the real ~/.comb, ~/.claude or
 * ~/.hive: HOME points into the fixture.
 *
 *   bun scripts/fixture/serve.ts <dir> [port] [--no-hive]     (port defaults to 4799)
 *
 * With hive (the default) the page runs as on a hive install, against the
 * fake hive MCP server. --no-hive runs it as on plain Claude Code (D24).
 */
import { chmodSync } from "node:fs";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const noHive = args.includes("--no-hive");
const [dirArg, portArg] = args.filter((a) => a !== "--no-hive");
if (!dirArg) {
  console.error("usage: bun scripts/fixture/serve.ts <dir> [port] [--no-hive]");
  process.exit(2);
}
const dir = resolve(dirArg);
const port = portArg ?? "4799";
const here = import.meta.dir;
const repo = resolve(here, "..", "..");
const home = join(dir, "home");
const fakeClaude = join(here, "fake-claude.ts");
chmodSync(fakeClaude, 0o755);

const env: Record<string, string> = {};
for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
delete env.ANTHROPIC_API_KEY;
Object.assign(env, {
  HOME: home,
  COMB_HOME: join(home, ".comb"),
  HIVE_HOME: join(home, ".hive"),
  // The page reads Claude's settings.json to see whether comb's status line is in (D28); keep it the fixture's.
  CLAUDE_CONFIG_DIR: join(home, ".claude"),
  COMB_CLAUDE_BIN: fakeClaude,
  COMB_HIVE_MCP: `${process.execPath} ${join(here, "fake-hive-mcp.ts")}`,
  COMB_REX_BIN: "/nonexistent",
  // The fixture's PRs are invented, so the page must not ask GitHub about them.
  COMB_GH_BIN: "/nonexistent",
  // Pinned either way, so the fixture never depends on whether this machine has hive.
  COMB_HIVE: noHive ? "off" : "on",
  COMB_HIVE_BIN: noHive ? "/nonexistent" : "hive",
});

console.log(`comb page (fixture${noHive ? ", no hive" : ""}) at http://127.0.0.1:${port}`);
const child = Bun.spawn([process.execPath, join(repo, "src", "cli.ts"), "page", "--serve", "--port", port], { env, stdout: "inherit", stderr: "inherit" });
process.on("SIGINT", () => child.kill());
process.on("SIGTERM", () => child.kill());
await child.exited;
