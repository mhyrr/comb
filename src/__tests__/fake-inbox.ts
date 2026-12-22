/**
 * A fake Claude Code session inbox for tests (TK-014): a Unix socket that
 * records every frame written to it, and the session and key files that
 * point at it, in a fake Claude config folder. Nothing here touches ~/.claude.
 */
import type { Socket } from "bun";
import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { InboxDeps } from "../inbox";

export const PROC_START = "Sat Nov 28 17:58:37 2026";
export const TOKEN = "0123456789abcdef0123456789abcdef";

export type FakeInbox = {
  claudeHome: string;
  sock: string;
  pid: number;
  sessionId: string;
  /** Each connection's bytes, as written. */
  frames: string[];
  deps: InboxDeps;
  /** Rewrites the session file with these fields changed. */
  setRecord: (fields: Record<string, unknown>) => Promise<void>;
  /** Waits for `n` closed connections. */
  received: (n: number) => Promise<string[]>;
  close: () => Promise<void>;
};

export async function fakeInbox(opts: { pid?: number; sessionId?: string; version?: string } = {}): Promise<FakeInbox> {
  // macOS caps a socket path at 104 bytes, so the folder is short and in /tmp.
  const claudeHome = await mkdtemp("/tmp/comb-inbox-");
  const pid = opts.pid ?? 4242;
  const sessionId = opts.sessionId ?? "s-live";
  const sock = join(claudeHome, `${pid}.sock`);
  const frames: string[] = [];
  const open = new Map<Socket<undefined>, string>();
  const server = Bun.listen<undefined>({
    unix: sock,
    socket: {
      data(s, chunk) { open.set(s, (open.get(s) ?? "") + new TextDecoder().decode(chunk)); },
      close(s) { frames.push(open.get(s) ?? ""); open.delete(s); },
    },
  });
  const sessions = join(claudeHome, "sessions");
  await Bun.write(join(sessions, ".keep"), "");
  let record: Record<string, unknown> = {
    pid, sessionId, version: opts.version ?? "2.1.332", peerProtocol: 1, kind: "bg",
    messagingSocketPath: sock, procStart: PROC_START, name: "maya",
  };
  const setRecord = async (fields: Record<string, unknown>) => {
    record = { ...record, ...fields };
    await writeFile(join(sessions, `${pid}.json`), JSON.stringify(record));
  };
  await setRecord({});
  const keyName = `${pid}.${createHash("sha256").update(sock).digest("hex")}.key`;
  await writeFile(join(sessions, keyName), JSON.stringify({ peerToken: TOKEN, procStart: PROC_START }));

  return {
    claudeHome, sock, pid, sessionId, frames, setRecord,
    deps: {
      claudeHome,
      combHome: join(claudeHome, "comb"), // never the real ~/.comb
      holds: async (p, path) => p === pid && path === sock,
      procStart: async (p) => (p === pid ? PROC_START : null),
    },
    received: async (n) => {
      for (let i = 0; i < 200 && frames.length < n; i++) await Bun.sleep(10);
      return frames;
    },
    close: async () => {
      server.stop(true);
      await rm(claudeHome, { recursive: true, force: true });
    },
  };
}

/** The long message the byte-equality tests send: curly quotes, code, tabs, emoji and an attachment line. */
export const LONG_MESSAGE = [
  "From Greg, on the page: here’s the “long” one — please don’t ‘fix’ the quotes.",
  "",
  "Step 1: run `bun test` and paste the output.",
  "```ts",
  "const a = { b: \"c\" }; // it’s fine",
  "if (x < 3 && y > 2) console.log('ok');",
  "```",
  "Tabs\there, trailing spaces here   ",
  `Ümlaut, emoji 🐝🍯, and a long line: ${"lorem ipsum ".repeat(60).trim()}`,
  "",
  "[Screenshot: /Users/greg/.comb/inbox/2026-11-28T15-51-00-000Z-abcd1234.png]",
].join("\n");
