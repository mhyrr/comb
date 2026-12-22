/**
 * Claude Code adapter for comb agents: start a background session, list live
 * ones, deliver a message to one (deliverMessage: the inbox, else the relay).
 * Flags verified against Claude Code 2.1.322; see docs/design.md.
 */
import { execSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { claudeHome, type InboxDeps, sendToInbox } from "./inbox";

export type RunResult = { code: number; stdout: string; stderr: string };
export type Run = (
  argv: string[],
  opts: { cwd: string; env: Record<string, string>; stdin?: string },
) => Promise<RunResult>;

export const runProcess: Run = async (argv, opts) => {
  const proc = Bun.spawn(argv, {
    cwd: opts.cwd,
    env: opts.env,
    stdin: opts.stdin === undefined ? "ignore" : new Blob([opts.stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { code, stdout, stderr };
};

export function findClaudeBin(): string {
  if (process.env.COMB_CLAUDE_BIN) return process.env.COMB_CLAUDE_BIN;
  try {
    return execSync("which claude", { encoding: "utf-8" }).trim();
  } catch {
    // intentional: not on PATH — try the installer's default location
    const fallback = join(process.env.HOME || "", ".local", "bin", "claude");
    if (existsSync(fallback)) return fallback;
    throw new Error("Could not find the claude CLI. Is it installed?");
  }
}

/** One row of `claude agents --json`. Only the fields comb reads. */
export type LiveSession = {
  id: string;
  sessionId: string;
  name: string;
  cwd: string;
  kind?: string;
  state?: string;
  status?: string;
  pid?: number;
};

/**
 * Whether a session has ended. Claude's daemon retires a background session
 * after 3h at an idle prompt and logs it as done, but `claude agents` can keep
 * its last state ("blocked") with no status and no pid. A live background row
 * always has a status, so a background row without one has ended.
 */
export function isEnded(row: LiveSession): boolean {
  if (row.state === "done" || row.state === "failed") return true;
  return row.kind === "background" && !row.status;
}

/**
 * Whether a live session is mid-turn. `status` is current; `state` can lag
 * (a finished session can keep state "working" with status "idle"). So
 * `status` decides when present, and `state` is only the fallback.
 */
export function isBusy(row: LiveSession): boolean {
  if (row.status) return row.status === "busy" || row.status === "working";
  return row.state === "working";
}

/**
 * Whether a live session is a script's `claude -p` run. `claude agents --json`
 * calls those "interactive"; only the session file's entrypoint ("sdk-cli")
 * tells them from a session a person opened. No file, or a file for another
 * session on a reused pid, means not scripted.
 */
export function isScripted(row: Pick<LiveSession, "sessionId" | "pid">, home = claudeHome()): boolean {
  if (row.pid === undefined) return false;
  try {
    const f = JSON.parse(readFileSync(join(home, "sessions", `${row.pid}.json`), "utf-8")) as { sessionId?: unknown; entrypoint?: unknown };
    return f.sessionId === row.sessionId && f.entrypoint === "sdk-cli";
  } catch {
    return false; // intentional: the session ended between the list and this read, or Claude Code writes no file
  }
}

/** Live sessions, or with `all` also finished and failed ones. */
export async function listLiveSessions(
  claude: string,
  run: Run = runProcess,
  all = false,
): Promise<LiveSession[]> {
  const argv = [claude, "agents", "--json", ...(all ? ["--all"] : [])];
  const res = await run(argv, { cwd: process.cwd(), env: childEnv() });
  if (res.code !== 0) {
    throw new Error(`claude agents --json failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
  }
  const parsed = JSON.parse(res.stdout) as unknown;
  if (!Array.isArray(parsed)) throw new Error("claude agents --json did not return a list");
  return parsed as LiveSession[];
}

/** How a message reached a live session. `relay`: by the Haiku relay, so the text may have been retyped, with why the inbox was not used. */
export type Delivery = { via: "inbox" } | { via: "relay"; why: string };

/**
 * Delivers a message to a live session: straight to its inbox socket, byte
 * for byte (inbox.ts, TK-014), or, when the inbox refuses, by the relay. The
 * relay is a model and may retype the text, so the caller flags it.
 */
export async function deliverMessage(
  claude: string,
  to: Pick<LiveSession, "name" | "sessionId" | "pid">,
  text: string,
  run: Run = runProcess,
  inbox: InboxDeps = {},
): Promise<Delivery> {
  let why = "the session has no pid";
  if (to.pid !== undefined) {
    try {
      await sendToInbox({ pid: to.pid, sessionId: to.sessionId }, text, inbox);
      return { via: "inbox" };
    } catch (err) {
      why = err instanceof Error ? err.message : String(err);
    }
  }
  await relayMessage(claude, to.name, text, run);
  return { via: "relay", why };
}

/**
 * Delivers a message to a live session by name, through a model: the
 * fallback for deliverMessage. Claude has no CLI for SendMessage, so a
 * one-shot `claude -p` that may only use SendMessage does the send (about 5
 * seconds). Haiku retypes the text into the tool call and can change it
 * (TK-013 saw curly quotes straightened). The prompt goes on stdin because
 * --allowedTools takes a list and would swallow it.
 */
export async function relayMessage(claude: string, to: string, text: string, run: Run = runProcess): Promise<void> {
  const prompt = [
    `Call the SendMessage tool exactly once, to "${to}", with the text between the markers as the message, unchanged.`,
    "Then reply with the single word SENT if it succeeded, or FAILED and the tool's error if it did not.",
    "<<<MESSAGE",
    text,
    "MESSAGE>>>",
  ].join("\n");
  const argv = [claude, "-p", "--model", "haiku", "--allowedTools", "SendMessage"];
  const res = await run(argv, { cwd: process.cwd(), env: childEnv(), stdin: prompt });
  const out = res.stdout.trim();
  if (res.code !== 0 || !/\bSENT\b/.test(out) || /\bFAILED\b/.test(out)) {
    throw new Error(`Could not deliver to ${to}: ${out || res.stderr.trim() || `exit ${res.code}`}`);
  }
}

/**
 * Stops a background session. A finished turn can leave the process alive
 * as `done` with a pid; a wake must stop it first, or two sessions share the
 * agent's name and SendMessage cannot tell them apart.
 */
export async function stopSession(claude: string, id: string, run: Run = runProcess): Promise<void> {
  const res = await run([claude, "stop", id], { cwd: process.cwd(), env: childEnv() });
  if (res.code !== 0) throw new Error(`Could not stop session ${id}: ${res.stderr.trim() || res.stdout.trim() || `exit ${res.code}`}`);
}

/**
 * Environment for a detached agent. Subscription OAuth only (D12): an API key
 * in the environment would silently switch billing. Identity arrives through
 * the system prompt, so the SessionStart hook must not emit it again.
 */
export function childEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined && k !== "ANTHROPIC_API_KEY") env[k] = v;
  }
  env.HIVE_IDENTITY_IN_PROMPT = "1";
  return env;
}

export type StartSpec = {
  name: string;
  cwd: string;
  systemPromptFile: string;
  mcpConfigFile: string;
  prompt: string;
  permissionMode: string;
  /** Model alias or ID ("opus", "sonnet", "fable"). Omitted, Claude Code's default. */
  model?: string;
  /** Session ID to resume instead of starting fresh. */
  resume?: string;
  /** Ask Claude to make a git worktree (named after the agent). */
  worktree?: boolean;
};

export function buildStartArgv(claude: string, spec: StartSpec): string[] {
  // --mcp-config takes a list and would swallow the prompt as a second config
  // file, so a single-value flag must always follow it.
  const argv = [
    claude, "--bg",
    "--mcp-config", spec.mcpConfigFile,
    "-n", spec.name,
    "--permission-mode", spec.permissionMode,
    ...(spec.model ? ["--model", spec.model] : []),
    "--append-system-prompt-file", spec.systemPromptFile,
  ];
  if (spec.resume) argv.push("--resume", spec.resume);
  else if (spec.worktree) argv.push("-w", spec.name);
  argv.push(spec.prompt);
  return argv;
}

/** Parses `backgrounded · 17e458d3 · smoke`. */
export function parseBackgrounded(stdout: string): string | null {
  const m = stdout.match(/backgrounded\s*·\s*([0-9a-f]{6,})\s*·/);
  return m ? m[1]! : null;
}

/**
 * Runs a `claude --bg` command and returns the new session's id. The session
 * may exist even when this throws, so a caller that must not leave one behind
 * looks for it by name.
 */
export async function launchBackground(argv: string[], cwd: string, run: Run = runProcess): Promise<string> {
  const res = await run(argv, { cwd, env: childEnv() });
  const out = `${res.stdout}\n${res.stderr}`;
  if (/not trusted/i.test(out)) throw new NotTrustedError(cwd);
  const id = parseBackgrounded(out);
  if (res.code !== 0 || !id) throw new Error(`claude --bg failed (exit ${res.code}): ${out.trim()}`);
  return id;
}

export type Started = { id: string; sessionId: string; cwd: string };

/** Claude Code refused to start in `cwd` because its trust prompt was never accepted there. */
export class NotTrustedError extends Error {
  constructor(readonly cwd: string) {
    super(`Claude has not trusted ${cwd}. Open claude there once and accept the trust prompt, then start the agent again.`);
    this.name = "NotTrustedError";
  }
}

export async function startBackground(
  claude: string,
  spec: StartSpec,
  run: Run = runProcess,
  wait: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
): Promise<Started> {
  const id = await launchBackground(buildStartArgv(claude, spec), spec.cwd, run);
  // The session shows up in `claude agents` a moment after --bg returns. A
  // session that dies at once only appears under --all, as "failed".
  for (let attempt = 0; attempt < 20; attempt++) {
    const row = (await listLiveSessions(claude, run, true)).find((s) => s.id === id);
    if (row?.state === "failed") {
      throw new Error(`Session ${id} failed at start. Inspect it with: claude agents --all`);
    }
    if (row) return { id, sessionId: row.sessionId, cwd: row.cwd };
    await wait(500);
  }
  throw new Error(`Session ${id} started but never appeared in claude agents --json.`);
}
