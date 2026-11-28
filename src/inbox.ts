/**
 * Claude Code's per-session inbox (TK-014). comb writes a message straight to
 * a live session's messaging socket, so it arrives byte for byte with no model
 * in the path. The Haiku relay (claude.ts relayMessage) retyped it.
 *
 * Half of this is documented: each session binds an inbox socket, and the
 * first line on it is `{"type":"auth","token":...}` (code.claude.com/docs/en/
 * cross-session-messaging). The rest is not: the session file, the key file
 * that holds the token, and the message frame were read from Claude Code
 * 2.1.332. So every guard below refuses anything it does not recognize, and the
 * caller falls back to the relay. This is the one module that knows the format.
 *
 * Never put the token in an error, a log line or a return value.
 */
import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, readFile } from "node:fs/promises";
import { connect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";

/**
 * Claude Code versions whose inbox comb has checked end to end. A session on
 * any other version gets the relay. Add a version only after sending to a
 * throwaway session on it and reading the turn back.
 */
export const TESTED_VERSIONS: readonly string[] = ["2.1.332"];

/** What the sender declares about itself. comb's page and agents are not bypass-mode senders. */
const FROM = `from-name="comb" from-mode="prompting"`;
const TAG = "cross-session-message";

export type InboxDeps = {
  /** Claude Code's config folder. Default: CLAUDE_CONFIG_DIR, else ~/.claude. */
  claudeHome?: string;
  /** Whether process `pid` holds the socket at `path` open. Default: lsof. */
  holds?: (pid: number, path: string) => Promise<boolean>;
  /** When process `pid` started, as `ps -o lstart=` prints it in UTC, or null if it is not running. */
  procStart?: (pid: number) => Promise<string | null>;
  /** Our uid. The socket must be ours. */
  uid?: number;
  /** How long a write may take. */
  timeoutMs?: number;
};

/** comb did not write to the inbox. The message was not sent; the relay can still send it. */
export class InboxRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InboxRefused";
  }
}

export function claudeHome(): string {
  return process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
}

const squash = (s: string) => s.replace(/\s+/g, " ").trim();

async function lsofHolds(pid: number, path: string): Promise<boolean> {
  const proc = Bun.spawn(["/usr/sbin/lsof", "-a", "-p", String(pid), "-U", "-F", "n"], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(proc.stdout).text();
  await proc.exited;
  return out.split("\n").some((line) => line === `n${path}`);
}

async function psStart(pid: number): Promise<string | null> {
  const proc = Bun.spawn(["/bin/ps", "-o", "lstart=", "-p", String(pid)], {
    stdout: "pipe", stderr: "ignore", env: { ...process.env, TZ: "UTC", LC_ALL: "C" },
  });
  const out = squash(await new Response(proc.stdout).text());
  return (await proc.exited) === 0 && out ? out : null;
}

type Inbox = { sock: string; token: string };

/**
 * Finds the inbox of the live session `target` and checks it is safe to
 * write to: the session file names this session, speaks peer protocol 1 on a
 * tested version, and its process is the one that started it (no recycled
 * pid) and holds the socket. The socket is ours and not a symlink.
 */
export async function findInbox(target: { pid: number; sessionId: string }, deps: InboxDeps = {}): Promise<Inbox> {
  const dir = join(deps.claudeHome ?? claudeHome(), "sessions");
  const { pid } = target;
  let rec: Record<string, unknown>;
  try {
    rec = JSON.parse(await readFile(join(dir, `${pid}.json`), "utf-8")) as Record<string, unknown>;
  } catch {
    throw new InboxRefused(`no readable session file for pid ${pid}`);
  }
  if (rec.sessionId !== target.sessionId) throw new InboxRefused(`pid ${pid} is now another session`);
  if (rec.peerProtocol !== 1) throw new InboxRefused(`peer protocol ${String(rec.peerProtocol)} is not 1`);
  if (typeof rec.version !== "string" || !TESTED_VERSIONS.includes(rec.version)) {
    throw new InboxRefused(`Claude Code ${String(rec.version)} is not a version comb has tested`);
  }
  const sock = rec.messagingSocketPath;
  if (typeof sock !== "string" || !sock.startsWith("/")) throw new InboxRefused("the session has no inbox socket");
  const started = typeof rec.procStart === "string" ? squash(rec.procStart) : null;
  if (!started) throw new InboxRefused("the session file has no process start time");

  const st = await lstat(sock).catch(() => null);
  if (!st || st.isSymbolicLink() || !st.isSocket()) throw new InboxRefused(`${sock} is not a socket`);
  const uid = deps.uid ?? process.getuid?.();
  if (uid === undefined || st.uid !== uid) throw new InboxRefused(`${sock} is not owned by this user`);
  if ((await (deps.procStart ?? psStart)(pid)) !== started) throw new InboxRefused(`pid ${pid} is not the process that started the session`);
  if (!(await (deps.holds ?? lsofHolds)(pid, sock))) throw new InboxRefused(`pid ${pid} does not hold ${sock}`);

  // The key file is named after the socket path, as the session wrote it.
  const keyName = `${pid}.${createHash("sha256").update(sock).digest("hex")}.key`;
  if (!(await readdir(dir).catch(() => [] as string[])).includes(keyName)) throw new InboxRefused("the session published no inbox key");
  let key: { peerToken?: unknown; procStart?: unknown };
  try {
    key = JSON.parse(await readFile(join(dir, keyName), "utf-8")) as typeof key;
  } catch {
    throw new InboxRefused("the inbox key is unreadable");
  }
  if (typeof key.peerToken !== "string" || !/^[0-9a-f]{32}$/.test(key.peerToken)) throw new InboxRefused("the inbox key is not in a known format");
  if (typeof key.procStart === "string" && squash(key.procStart) !== started) throw new InboxRefused("the inbox key belongs to an earlier process");
  return { sock, token: key.peerToken };
}

/** The message as the session records it: text inside the peer envelope, unchanged. */
export function envelope(text: string): string {
  return `<${TAG} ${FROM}>\n${text}\n</${TAG}>`;
}

/** The bytes written to the socket: the auth line, then the message, one line each. */
export function inboxFrame(token: string, text: string, msgId: string = randomUUID()): string {
  const message = {
    msgV: 1,
    msg_id: msgId,
    type: "user",
    message: { role: "user", content: envelope(text) },
    priority: "next",
  };
  return `${JSON.stringify({ type: "auth", token })}\n${JSON.stringify(message)}\n`;
}

/** One connection per message, as Claude Code's own sender does. Resolves once the frame is written and the socket closed. */
export function writeInbox(sock: string, frame: string, timeoutMs = 5_000): Promise<void> {
  return new Promise((resolve, reject) => {
    const s = connect({ path: sock });
    let settled = false;
    const fail = (why: string) => {
      if (settled) return;
      settled = true;
      s.destroy();
      reject(new InboxRefused(why));
    };
    s.setTimeout(timeoutMs, () => fail(`timed out writing to ${sock}`));
    s.on("error", (err) => fail(`could not write to ${sock}: ${(err as NodeJS.ErrnoException).code ?? err.message}`));
    s.on("connect", () => {
      // Claude Code waits a moment before closing on macOS, so the reader
      // takes the whole frame before it sees the end.
      s.write(frame, () => setTimeout(() => s.end(), 150));
    });
    s.on("close", () => {
      if (settled) return;
      settled = true;
      resolve();
    });
  });
}

/** Writes `text` to the session's inbox, or throws InboxRefused without writing. */
export async function sendToInbox(target: { pid: number; sessionId: string }, text: string, deps: InboxDeps = {}): Promise<void> {
  if (!text) throw new InboxRefused("the message is empty");
  const { sock, token } = await findInbox(target, deps);
  await writeInbox(sock, inboxFrame(token, text), deps.timeoutMs);
}
