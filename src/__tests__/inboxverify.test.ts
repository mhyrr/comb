import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { LiveSession, Run } from "../claude";
import { sendToInbox, testedFile, testedVersions, trustVersion, unwrap } from "../inbox";
import { firstDifference, formatVerify, noticeVersion, probeMessage, verifyInbox } from "../inboxverify";
import { startPage } from "../page/server";
import { listItems, recordAnswer } from "../queue";
import { fakeInbox, type FakeInbox } from "./fake-inbox";

const NEW = "2.1.400";

describe("comb inbox verify (TK-016)", () => {
  let inbox: FakeInbox;
  let home: string;
  let sessions: LiveSession[];
  let calls: string[][];
  /** What the fake session does to a message before it records it. */
  let record: (content: string) => string | null;
  let onBg: (row: LiveSession) => { code: number; stdout: string; stderr: string };
  let rmWorks: boolean;

  beforeEach(async () => {
    inbox = await fakeInbox({ version: NEW });
    home = inbox.deps.combHome!;
    sessions = [{ id: "aaaa1111", sessionId: "s-greg", name: "gregs-own", cwd: "/w", kind: "background", status: "idle", state: "done" }];
    calls = [];
    record = (c) => c;
    onBg = (row) => { sessions.push(row); return { code: 0, stdout: `backgrounded · ${row.id} · ${row.name}\n`, stderr: "" }; };
    rmWorks = true;
  });
  afterEach(async () => { await inbox.close(); });

  const run: Run = async (argv, o) => {
    calls.push(argv);
    expect(o.env.ANTHROPIC_API_KEY).toBeUndefined();
    const ok = { code: 0, stdout: "", stderr: "" };
    if (argv[1] === "--bg") {
      return onBg({ id: "abc12345", sessionId: inbox.sessionId, name: argv[argv.indexOf("-n") + 1]!, cwd: o.cwd, kind: "background", status: "idle", state: "done", pid: inbox.pid });
    }
    if (argv[1] === "agents") return { ...ok, stdout: JSON.stringify(sessions) };
    if (argv[1] === "stop") return ok;
    if (argv[1] === "rm") {
      if (rmWorks) sessions = sessions.filter((s) => s.id !== argv[2]);
      return ok;
    }
    throw new Error(`unexpected claude call: ${argv.join(" ")}`);
  };
  /** Between looks, the fake session writes what it received to its transcript. */
  const wait = async () => {
    await Bun.sleep(5);
    const frame = inbox.frames[0];
    if (!frame) return;
    const content = record(JSON.parse(frame.split("\n")[1]!).message.content);
    const dir = join(inbox.claudeHome, "projects", "-w");
    await mkdir(dir, { recursive: true });
    const lines = [{ type: "queue-operation", content: "noise" }, ...(content === null ? [] : [{ type: "user", isMeta: true, message: { role: "user", content } }])];
    await writeFile(join(dir, `${inbox.sessionId}.jsonl`), lines.map((l) => JSON.stringify(l)).join("\n") + "\n");
  };
  const verify = (more: Partial<Parameters<typeof verifyInbox>[0]> = {}) =>
    verifyInbox({ home, cwd: "/w", claudeBin: "claude", run, wait, inbox: inbox.deps, ...more });
  const onlyGregsLeft = () => expect(sessions.map((s) => s.name)).toEqual(["gregs-own"]);

  test("a byte-for-byte pass trusts the version, and the throwaway session is removed", async () => {
    const target = { pid: inbox.pid, sessionId: inbox.sessionId };
    await expect(sendToInbox(target, "hi", inbox.deps)).rejects.toThrow(/not a version comb has tested/);
    // The real session puts its own words around the envelope.
    record = (c) => `Another Claude session sent a message:\n${c}\n\nThis came from another Claude session.`;
    const r = await verify();
    expect(r).toMatchObject({ ok: true, version: NEW, why: null, left: null, recorded: testedFile(home) });
    expect(await testedVersions(home)).toEqual(["2.1.332", NEW]);
    await sendToInbox(target, "hi", inbox.deps); // now trusted, with every other guard still in place
    onlyGregsLeft();
    expect(calls.filter((c) => c[1] === "rm")).toEqual([["claude", "rm", "abc12345"]]);
    expect(formatVerify(r)).toContain(`PASS: all ${r.bytes} bytes`);
  });

  const changes: [string, (c: string) => string][] = [
    ["straightened quotes", (c) => c.replace(/[“”]/g, '"')],
    ["trimmed text", (c) => c.replace(/>\n\s+/, ">\n")],
    ["a lost blank line", (c) => c.replace("\n\n\n", "\n\n")],
    ["recomposed accents", (c) => c.normalize("NFC")],
    ["no envelope", (c) => unwrap(c)!],
  ];
  for (const [what, change] of changes) {
    test(`fails, records nothing and removes the session, for ${what}`, async () => {
      record = change;
      const r = await verify();
      expect(r).toMatchObject({ ok: false, version: NEW, recorded: null, left: null });
      expect(r.why).toMatch(/changed at byte|outside its envelope/);
      expect(existsSync(testedFile(home))).toBe(false);
      onlyGregsLeft();
    });
  }

  test("a version this machine trusted goes back to the relay when its bytes no longer match", async () => {
    await trustVersion(NEW, home);
    await trustVersion("2.1.399", home);
    record = (c) => c.replaceAll("“", '"');
    expect((await verify()).ok).toBe(false);
    expect(await testedVersions(home)).toEqual(["2.1.332", "2.1.399"]);
  });

  test("a check that proves nothing (no message seen) leaves an earlier pass alone", async () => {
    await trustVersion(NEW, home);
    record = () => null;
    const r = await verify();
    expect(r.why).toMatch(/never appeared/);
    expect(await testedVersions(home)).toContain(NEW);
    onlyGregsLeft();
  });

  test("only the version guard is lifted: another peer protocol is still refused, and nothing is written", async () => {
    await inbox.setRecord({ peerProtocol: 2 });
    const r = await verify();
    expect(r).toMatchObject({ ok: false, version: null, why: "peer protocol 2 is not 1", left: null });
    expect(inbox.frames).toEqual([]);
    onlyGregsLeft();
  });

  test("a start that errors but made a session anyway is found by name and removed", async () => {
    let late: LiveSession | null = null;
    onBg = (row) => { late = row; return { code: 1, stdout: "", stderr: "timed out" }; };
    let waits = 0;
    const r = await verify({ wait: async () => { if (++waits === 3) sessions.push(late!); } });
    expect(r).toMatchObject({ ok: false, left: null });
    expect(r.why).toContain("timed out");
    expect(calls.some((c) => c[1] === "rm" && c[2] === "abc12345")).toBe(true);
    onlyGregsLeft();
  });

  test("an interrupt stops the check and still removes the session", async () => {
    const stop = new AbortController();
    record = () => null;
    const r = await verify({ signal: stop.signal, wait: async () => { stop.abort(); } });
    expect(r).toMatchObject({ ok: false, why: "it was interrupted", left: null });
    onlyGregsLeft();
  });

  test("a session that cannot be removed is reported with the command that removes it", async () => {
    rmWorks = false;
    const r = await verify();
    expect(r).toMatchObject({ ok: true, left: "abc12345" });
    expect(formatVerify(r)).toContain("claude stop abc12345; claude rm abc12345");
  });

  test("a folder Claude does not trust says so, and starts nothing to remove", async () => {
    onBg = () => ({ code: 1, stdout: "", stderr: "Workspace not trusted" });
    const r = await verify();
    expect(r.why).toContain("Claude has not trusted /w");
    expect(calls).toHaveLength(1);
  });

  test("a damaged record trusts only the shipped versions", async () => {
    await mkdir(home, { recursive: true });
    for (const bad of ["{", "null", '{"versions":["2.1.400"]}', '{"versions":{"*":{},"2.1":{}}}']) {
      await writeFile(testedFile(home), bad);
      expect(await testedVersions(home)).toEqual(["2.1.332"]);
    }
  });

  test("the message holds what a retyper or a trim would change, and a difference names its byte", () => {
    const text = probeMessage("n0nce");
    expect(text.startsWith("\n    ")).toBe(true);
    expect(text.endsWith("  \n")).toBe(true);
    expect(text).toContain("\n\n\n");
    expect(text).not.toBe(text.normalize("NFC"));
    expect(firstDifference(text, text)).toBeNull();
    expect(firstDifference("a “b”", 'a "b"')).toStartWith("the text changed at byte 2 (9 sent, 5 read back)");
  });
});

describe("a new Claude Code version (TK-016)", () => {
  let inbox: FakeInbox;
  let home: string;
  let installed: string;
  beforeEach(async () => { inbox = await fakeInbox(); home = inbox.deps.combHome!; installed = NEW; });
  afterEach(async () => { await inbox.close(); });
  const run: Run = async (argv) => {
    if (argv[1] === "--version") return { code: 0, stdout: `${installed} (Claude Code)\n`, stderr: "" };
    return { code: 0, stdout: "[]", stderr: "" };
  };
  const notice = () => noticeVersion({ home, claudeBin: "claude", run });
  const cards = async () => (await listItems(home)).map((i) => [i.title.split(" ")[2], i.status]);

  test("files one card, once, from maya", async () => {
    expect((await notice()).state).toBe("new");
    expect((await notice()).state).toBe("told");
    const [card, ...rest] = await listItems(home);
    expect(rest).toEqual([]);
    expect(card).toMatchObject({ from: "maya", kind: "decision", status: "open", title: `Claude Code ${NEW} is new: check exact-words delivery` });
    expect(card!.action).toContain("comb inbox verify");
    // Answered, it still never comes back for the same version.
    await recordAnswer(card!.id, "no", null, home);
    expect((await notice()).filed).toBeNull();
  });

  test("a tested version, shipped or verified here, files nothing", async () => {
    installed = "2.1.332";
    expect((await notice()).state).toBe("tested");
    installed = NEW;
    await trustVersion(NEW, home);
    expect((await notice()).state).toBe("tested");
    expect(await cards()).toEqual([]);
  });

  test("the next version withdraws the older open card, and leaves an answered one alone", async () => {
    await notice();
    installed = "2.1.401";
    await notice();
    expect((await cards()).sort()).toEqual([[NEW, "withdrawn"], ["2.1.401", "open"]]);
    const open = (await listItems(home)).find((i) => i.status === "open")!;
    await recordAnswer(open.id, "go", null, home);
    installed = "2.1.402";
    await notice();
    expect((await cards()).sort()).toEqual([[NEW, "withdrawn"], ["2.1.401", "approved"], ["2.1.402", "open"]]);
  });

  test("a claude that cannot say its version files nothing", async () => {
    await expect(noticeVersion({ home, claudeBin: "claude", run: async () => ({ code: 1, stdout: "", stderr: "boom" }) })).rejects.toThrow(/boom/);
    expect(await cards()).toEqual([]);
  });

  test("the page server looks on start, without hive", async () => {
    const log = spyOn(console, "log").mockImplementation(() => {});
    const page = startPage({ port: 0, home, claudeBin: "claude", run, versionMs: 3600_000, hiveSetup: { enabled: false, mode: "off", home: join(home, "no-hive"), bin: "hive", why: "test" }, ghBin: null, rexBin: null });
    try {
      for (let i = 0; i < 100 && !(await cards()).length; i++) await Bun.sleep(10);
      expect(await cards()).toEqual([[NEW, "open"]]);
    } finally {
      await page.stop();
      log.mockRestore();
    }
    expect(JSON.parse(await readFile(join(home, "nightly", "claude-versions.json"), "utf-8"))[NEW].card).toContain("2-1-400");
  });
});
