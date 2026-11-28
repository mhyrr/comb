import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { envelope, findInbox, inboxFrame, InboxRefused, sendToInbox } from "../inbox";
import { fakeInbox, LONG_MESSAGE, TOKEN, type FakeInbox } from "./fake-inbox";

describe("the session inbox (TK-014)", () => {
  let inbox: FakeInbox;
  beforeEach(async () => { inbox = await fakeInbox(); });
  afterEach(async () => { await inbox.close(); });
  const target = () => ({ pid: inbox.pid, sessionId: inbox.sessionId });

  test("a long message arrives byte for byte: the auth line, then the text inside the envelope", async () => {
    await sendToInbox(target(), LONG_MESSAGE, inbox.deps);
    const [frame] = await inbox.received(1);
    const lines = frame!.split("\n");
    expect(lines).toHaveLength(3); // auth, message, and the newline that ends it
    expect(lines[2]).toBe("");
    expect(JSON.parse(lines[0]!)).toEqual({ type: "auth", token: TOKEN });
    const msg = JSON.parse(lines[1]!);
    expect(msg).toMatchObject({ msgV: 1, type: "user", priority: "next", message: { role: "user" } });
    expect(msg.msg_id).toMatch(/^[0-9a-f-]{36}$/);
    const content: string = msg.message.content;
    expect(content).toBe(envelope(LONG_MESSAGE));
    // The words between the envelope's lines are exactly what was sent.
    const open = '<cross-session-message from-name="comb" from-mode="prompting">\n';
    expect(content.startsWith(open)).toBe(true);
    expect(content.slice(open.length, -"\n</cross-session-message>".length)).toBe(LONG_MESSAGE);
    expect(Buffer.from(content.slice(open.length, -"\n</cross-session-message>".length))).toEqual(Buffer.from(LONG_MESSAGE));
  });

  test("the frame is one auth line and one message line, whatever newlines the text holds", () => {
    const frame = inboxFrame(TOKEN, "a\nb\r\nc", "00000000-0000-0000-0000-000000000000");
    expect(frame.split("\n")).toHaveLength(3);
    expect(JSON.parse(frame.split("\n")[1]!).message.content).toBe(envelope("a\nb\r\nc"));
  });

  const refusals: [string, (i: FakeInbox) => Promise<unknown>, RegExp][] = [
    ["an untested Claude Code version", (i) => i.setRecord({ version: "2.1.400" }), /2\.1\.400 is not a version comb has tested/],
    ["another peer protocol", (i) => i.setRecord({ peerProtocol: 2 }), /peer protocol 2/],
    ["a pid now used by another session", (i) => i.setRecord({ sessionId: "s-other" }), /now another session/],
    ["a session file with no start time", (i) => i.setRecord({ procStart: undefined }), /no process start time/],
    ["no socket in the session file", (i) => i.setRecord({ messagingSocketPath: undefined }), /no inbox socket/],
    ["a recycled pid", async (i) => { i.deps.procStart = async () => "Sun Nov 29 01:00:00 2026"; }, /not the process that started/],
    ["a socket the process does not hold", async (i) => { i.deps.holds = async () => false; }, /does not hold/],
    ["a socket owned by someone else", async (i) => { i.deps.uid = 12345; }, /not owned by this user/],
    ["a missing key", (i) => rm(join(i.claudeHome, "sessions", `${i.pid}.${new Bun.CryptoHasher("sha256").update(i.sock).digest("hex")}.key`)), /published no inbox key/],
    ["a key in an unknown format", (i) => writeFile(join(i.claudeHome, "sessions", `${i.pid}.${new Bun.CryptoHasher("sha256").update(i.sock).digest("hex")}.key`), JSON.stringify({ peerToken: "nope" })), /not in a known format/],
    ["a key left by an earlier process", (i) => writeFile(join(i.claudeHome, "sessions", `${i.pid}.${new Bun.CryptoHasher("sha256").update(i.sock).digest("hex")}.key`), JSON.stringify({ peerToken: TOKEN, procStart: "Mon Nov 23 09:00:00 2026" })), /earlier process/],
  ];
  for (const [what, setup, why] of refusals) {
    test(`refuses, and writes nothing, for ${what}`, async () => {
      await setup(inbox);
      const err = await sendToInbox(target(), "hello", inbox.deps).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(InboxRefused);
      expect((err as Error).message).toMatch(why);
      expect((err as Error).message).not.toContain(TOKEN);
      expect(inbox.frames).toEqual([]);
    });
  }

  test("refuses a symlink where the socket should be", async () => {
    const link = join(inbox.claudeHome, "link.sock");
    await symlink(inbox.sock, link);
    await inbox.setRecord({ messagingSocketPath: link });
    await expect(findInbox(target(), { ...inbox.deps, holds: async () => true })).rejects.toThrow(/is not a socket/);
  });

  test("refuses when there is no session file at all", async () => {
    await expect(findInbox({ pid: 99, sessionId: "x" }, inbox.deps)).rejects.toThrow(/no readable session file for pid 99/);
  });

  test("an inbox that is gone is a refusal, not a hang", async () => {
    await inbox.close();
    inbox = await fakeInbox();
    await rm(inbox.sock);
    await writeFile(inbox.sock, ""); // a plain file: not a socket
    await expect(sendToInbox(target(), "hello", inbox.deps)).rejects.toThrow(InboxRefused);
  });
});
