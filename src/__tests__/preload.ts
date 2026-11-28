/**
 * Runs before every test file (bunfig.toml). Points Claude Code's config
 * folder at an empty temp dir, so a send to a fake live session never finds,
 * or writes to, a real session's inbox. A test that wants an inbox passes its
 * own `inbox.claudeHome`.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "comb-test-claude-"));
