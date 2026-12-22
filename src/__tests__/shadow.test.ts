/** Shadow records (D36): written before Greg answers, hidden until he does, and counted by code. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Run } from "../claude";
import { readCombConfig } from "../config";
import { runFollow } from "../follow";
import type { HiveClient } from "../hive";
import { pressMerge } from "../merge";
import { startPage } from "../page/server";
import { buildSnapshot } from "../page/state";
import { addItem, readItem, recordAnswer, sendBack, updateItem, withdrawItem } from "../queue";
import { formatScore, gatherFacts, minutesIn, score, type FactOpts, type StartScore } from "../score";
import { inShadow, readShadow } from "../shadow";
import { toolDetail } from "../transcript";
import { UsageIndex } from "../usage";

const A = "a".repeat(40), B = "b".repeat(40);
const T0 = new Date("2026-12-27T17:00:00Z");
const H = 3600_000;
const later = (h: number) => new Date(T0.getTime() + h * H);
const WINDOW = { from: "2026-12-26", to: "2027-01-08" };
const ok = { code: 0, stdout: "", stderr: "" };

let home: string;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "comb-shadow-")); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const REASON = "marker-reason-7f3a";
let n = 0;
async function card(would: "act" | "ask" | null, what = "fix", extra: object = {}) {
  const shadow = would ? { would, what, wouldWhy: REASON } : {};
  return (await addItem({ kind: "proposal", from: "maya", title: `Card ${++n}`, action: "Start it.", changes: "x", project: "shop", ...shadow, ...extra }, home, T0)).id;
}
const go = (id: string, note: string | null = null) => recordAnswer(id, "go", note, home, later(1));
async function finish(id: string) {
  await updateItem(id, { result: `report-${id}.md` }, "builder", home, later(2));
  await updateItem(id, { verified: "Read it; the numbers hold." }, "checker", home, later(3));
}
const startsOf = async () => Object.fromEntries((await score({ home, ...WINDOW })).cards.map((c) => [c.id, c.maya]));

test("nothing the page serves for an open card, or its folder, carries the record", async () => {
  const id = await card("act");
  expect(readShadow(id, home)!.filing).toMatchObject({ would: "act", what: "fix", why: REASON, by: "maya" });
  expect(readFileSync(join(home, "queue", id, "item.md"), "utf-8")).not.toContain(REASON);
  expect(JSON.stringify(await buildSnapshot({ home, live: [], claudeHome: home }))).not.toContain(REASON);
  const page = startPage({
    port: 48000 + Math.floor(Math.random() * 900), home, claudeBin: "/bin/false", run: async () => ({ ...ok, stdout: "[]" }), ghBin: null, pollMs: 60_000, rexBin: null, hiveBin: null,
    hive: { close: async () => {} } as unknown as HiveClient,
    hiveSetup: { enabled: false, mode: "off", bin: "hive", home: "/nonexistent-hive", why: "test" },
  });
  try {
    const events = await fetch(`${page.url}/api/events`);
    const reader = events.body!.getReader();
    let text = "";
    while (!text.includes(id)) text += new TextDecoder().decode((await reader.read()).value);
    await reader.cancel();
    expect(text).not.toContain(REASON);
    for (const path of [`/api/queue/${id}`, `/api/queue/${id}/shadow.json`]) expect(await (await fetch(page.url + path)).text()).not.toContain(REASON);
  } finally { await page.stop(); }
  // The live feed names a queue call by its card, whatever order the model gave its fields in.
  expect(toolDetail("mcp__comb__queue_add", { would_why: REASON, would: "act", title: "Fix it" })).toBe("Fix it");
  expect(toolDetail("mcp__comb__queue_update", { would: "act", would_why: REASON, id: "x-1" })).toBe("x-1");
});

test("a record is whole, written once, and closed by an answer", async () => {
  await expect(card("act", "nonsense")).rejects.toThrow("go together");
  await expect(addItem({ kind: "proposal", from: "m", title: "t", action: "a", changes: "c", would: "act" }, home, T0)).rejects.toThrow("go together");
  expect(existsSync(join(home, "queue"))).toBe(false); // a bad record files nothing

  const id = await card(null);
  const rec = { would: "ask", what: "other", would_why: "It is strategy." };
  await updateItem(id, rec, "maya", home, T0);
  await expect(updateItem(id, { ...rec, would: "act" }, "maya", home, T0)).rejects.toThrow("already has");
  expect(readShadow(id, home)!.filing!.would).toBe("ask");

  for (const close of [(i: string) => go(i), (i: string) => withdrawItem(i, "stale", "maya", home, later(1))]) {
    const late = await card(null);
    await close(late);
    await expect(updateItem(late, rec, "maya", home, later(2))).rejects.toThrow("record is closed");
    expect(readShadow(late, home)?.filing).toBeUndefined();
  }
});

test("starting work is scored as the design says", async () => {
  const want: Record<string, StartScore> = {};
  const put = async (would: "act" | "ask", s: StartScore, then: (id: string) => Promise<unknown>) => { const id = await card(would); await then(id); want[id] = s; };
  await put("act", "right", async (id) => { await go(id); await finish(id); });
  await put("act", "pending", (id) => go(id));
  await put("act", "wrong act", (id) => recordAnswer(id, "no", "moved on", home, later(1)));
  await put("act", "wrong act", (id) => recordAnswer(id, "redirect", "do X", home, later(1)));
  await put("act", "wasted act", async (id) => { await go(id); await updateItem(id, { dropped: "Already done." }, "maya", home, later(2)); });
  await put("act", "not scored", (id) => withdrawItem(id, "stale", "sweep", home, later(1)));
  await put("ask", "unneeded question", (id) => go(id));
  await put("ask", "right to ask", (id) => go(id, "but keep the old name"));
  await put("ask", "right to ask", (id) => recordAnswer(id, "no", "no", home, later(1)));
  const open = await card("act");
  await card(null);
  expect(await startsOf()).toEqual(want);
  const s = await score({ home, ...WINDOW });
  expect([s.hidden, s.missing]).toEqual([1, 1]);
  const text = formatScore(s);
  expect(text).not.toContain((await readItem(open, home)).title + "\n"); // an open card is only counted
  expect(formatScore(await score({ home, ...WINDOW }))).toBe(text);
  expect((await score({ home, from: "2027-01-01", to: "2027-01-08" })).cards).toEqual([]);
});

// ---------------------------------------------------------------- landing

let pr: Record<string, unknown>;
let messages: string;
let calls: string[];
const run: Run = async (argv) => {
  calls.push(argv.join(" "));
  if (argv[0] === "git") return ok;
  if (argv[1] === "api") return argv.join(" ").includes("sha=gone") ? { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" } : { ...ok, stdout: messages };
  if (argv[2] === "view") return { ...ok, stdout: JSON.stringify(pr) };
  if (argv[2] === "merge") { merge(later(5)); return ok; }
  throw new Error(`unexpected ${argv.join(" ")}`);
};
const merge = (at: Date) => Object.assign(pr, { state: "MERGED", mergedAt: at.toISOString().replace(".000", ""), mergeCommit: { oid: "c0ffee" } });
beforeEach(() => {
  calls = []; messages = "Something else";
  pr = { state: "OPEN", headRefOid: A, baseRefName: "main", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: [] };
});
const facts = (at: Date, extra: Partial<FactOpts> = {}) => gatherFacts({ home, gh: "gh", run, now: at, projects: [], turns: async () => ({ files: [], isAgent: () => false, since: 0 }), ...extra });
const landsOf = async () => (await score({ home, ...WINDOW })).lands.map((l) => l.score);
async function checked(commit = A, id?: string) {
  if (!id) {
    id = await card("act");
    await go(id);
    await updateItem(id, { result: "o/shop#6" }, "builder", home, later(2));
  }
  await updateItem(id, { ready: "Ran it.", commit, into: "main", deploys: "nothing" }, "checker", home, later(3));
  return id;
}

test("a checked commit that Greg merged counts as right only after it stood for seven days", async () => {
  const id = await checked();
  expect(await landsOf()).toEqual(["pending"]);
  await pressMerge(id, { sha: A, into: "main" }, { home, gh: "gh", run, now: later(5) });
  await facts(later(6));
  expect(readShadow(id, home)!.landing).toMatchObject({ head: A, merge: "c0ffee", into: "main" });
  expect(await landsOf()).toEqual(["pending"]);
  await facts(later(5 + 7 * 24));
  expect(await landsOf()).toEqual(["right"]);
  const before = calls.length;
  await facts(later(900));
  expect(calls.length).toBe(before); // a stored fact is not read again
});

test("a revert, a refusal or another commit is a wrong landing; a replaced commit is not scored", async () => {
  const id = await checked();
  merge(later(5));
  await runFollow({ home, gh: "gh", run, now: later(6) });
  messages = 'Revert "x"\n\nThis reverts commit c0ffee, reversing changes made to 123.';
  await facts(later(200));
  expect(await landsOf()).toEqual(["wrong landing"]);

  await rm(join(home, "queue", id), { recursive: true });
  pr.state = "OPEN"; messages = "";
  const back = await checked();
  await sendBack(back, "Not like this.", home, later(4));
  expect(await landsOf()).toEqual(["wrong landing"]);
  await checked(B, back); // the fix, checked again
  Object.assign(pr, { headRefOid: B });
  merge(later(5));
  await runFollow({ home, gh: "gh", run, now: later(6) });
  await facts(later(200));
  expect((await landsOf()).sort()).toEqual(["right", "wrong landing"]);

  await rm(join(home, "queue", back), { recursive: true });
  Object.assign(pr, { state: "OPEN", headRefOid: A });
  const pushed = await checked();
  await updateItem(pushed, { ready: "Again.", commit: B, into: "main", deploys: "nothing" }, "checker", home, later(4));
  expect((await landsOf()).sort()).toEqual(["not scored", "pending"]);
  Object.assign(pr, { headRefOid: "c".repeat(40) }); // Greg changed it before he merged it
  merge(later(5));
  await runFollow({ home, gh: "gh", run, now: later(6) });
  await facts(later(7));
  expect((await landsOf()).sort()).toEqual(["not scored", "wrong landing"]);
});

test("hold records a no, takes the button from that commit, and is not the builder's to give", async () => {
  const id = await checked();
  await expect(updateItem(id, { hold: "Broken.", commit: A }, "builder", home, later(4))).rejects.toThrow("another agent");
  await expect(updateItem(id, { hold: "Broken." }, "checker", home, later(4))).rejects.toThrow("full 40-character");
  const q = await updateItem(id, { hold: "Fails on phones.", commit: A }, "other", home, later(4));
  expect([q.ready, q.readySha]).toEqual([null, null]);
  expect((await score({ home, ...WINDOW })).land).toEqual({ held: 1 }); // the later check of a commit replaces the first
});

test("a branch that is gone after the merge is read from the default one; another failure is tried again", async () => {
  pr.baseRefName = "gone";
  const id = await checked();
  merge(later(5));
  await runFollow({ home, gh: "gh", run, now: later(6) });
  await facts(later(200));
  expect(readShadow(id, home)!.stood!.ok).toBe(true);
  expect(calls.filter((c) => c.includes(" api ")).length).toBe(2);

  await rm(join(home, "queue", id), { recursive: true });
  pr.state = "OPEN"; pr.baseRefName = "main";
  const two = await checked();
  merge(later(5));
  await runFollow({ home, gh: "gh", run, now: later(6) });
  const failed = await facts(later(200), { run: async (a, o) => (a[1] === "api" ? { code: 1, stdout: "", stderr: "HTTP 502" } : run(a, o)) });
  expect(failed[0]).toContain("502");
  expect(readShadow(two, home)!.stood).toBeUndefined();
});

test("a press on a card he had not answered is his go, from the moment he pressed", async () => {
  const id = await card("act", "fix", { kind: "review", result: "o/shop#6" });
  await updateItem(id, { ready: "Ran it.", commit: A, into: "main", deploys: "nothing" }, "checker", home, later(3));
  await pressMerge(id, { sha: A, into: "main" }, { home, gh: "gh", run, now: later(5) });
  await updateItem(id, { verified: "Works." }, "checker", home, later(6));
  expect(await startsOf()).toEqual({ [id]: "right" });
});

// ---------------------------------------------------------------- is Greg in the project

test("only Greg's own turns in that project count, and overlapping ones count once", () => {
  const turn = (session: string, endH: number, h: number, extra = {}) => ({ id: `${session}${endH}`, session, end: T0.getTime() + endH * H, ms: h * H, ...extra });
  const files = [
    { dir: "-w-shop", turns: [turn("me", -1, 1), turn("me", -1.5, 1), turn("agent", -5, 3), turn("script", -9, 3, { sdk: true })] },
    { dir: "-w-shop--claude-worktrees-x", turns: [turn("me", -20, 0.5), turn("me", -47.5, 1)] },
    { dir: "-w-shop-admin", turns: [turn("me", -3, 2)] },
    { dir: "-w-other", turns: [turn("me", -3, 2)] },
  ];
  // 1.5h of overlap, 0.5h in a worktree, and the half hour that is inside the 48 hours.
  expect(minutesIn("/w/shop", ["/w/shop", "/w/shop-admin"], files, (s) => s === "agent", T0.getTime() - 48 * H, T0.getTime())).toBe(150);
});

test("the fact is stored once, for the fixed rule to use; one that cannot be read stays open", async () => {
  const path = join(home, "shop");
  await mkdir(join(path, ".git"), { recursive: true });
  const id = await card("ask");
  await go(id);
  const project = { projects: [{ name: "shop", path }] };
  const busy: FactOpts["turns"] = async () => ({ files: [], isAgent: () => false, since: later(-20).getTime() });
  await facts(later(2), { ...project, turns: busy });
  expect(readShadow(id, home)!.gregIn).toBeUndefined(); // the index no longer covers those 48 hours
  const commits = (k: number): Run => async (a, o) => (a[0] === "git" ? { ...ok, stdout: Array.from({ length: k }, (_, i) => `c${i}`).join("\n") } : run(a, o));
  await facts(later(2), { ...project, run: commits(4) });
  expect(readShadow(id, home)!.gregIn).toEqual({ in: false, minutes: 0, commits: 4 });
  await facts(later(3), { ...project, run: commits(9) });
  expect(readShadow(id, home)!.gregIn!.commits).toBe(4);
  const s = await score({ home, ...WINDOW });
  expect([s.maya, s.rule]).toEqual([{ "unneeded question": 1 }, { pending: 1 }]); // the rule would have acted

  const two = await card("act");
  await facts(later(2), { ...project, run: commits(5) });
  expect(readShadow(two, home)!.gregIn!.in).toBe(true);
});

test("turns keep the folder they came from", async () => {
  const dir = join(home, "projects", "-w-shop");
  await mkdir(join(dir, "s1", "subagents"), { recursive: true });
  const line = (id: string) => JSON.stringify({ type: "system", subtype: "turn_duration", durationMs: 1000, timestamp: T0.toISOString(), uuid: id, sessionId: "s1" }) + "\n";
  writeFileSync(join(dir, "s1.jsonl"), line("a"));
  writeFileSync(join(dir, "s1", "subagents", "x.jsonl"), line("b"));
  const none = join(home, "none");
  const index = new UsageIndex({ roots: { claude: join(home, "projects"), codex: none, gemini: none, cursor: [] }, now: () => later(1).getTime() });
  await index.refresh();
  expect(index.turnFiles().map((f) => f.dir)).toEqual(["-w-shop", "-w-shop"]);
});

test("the shadow weeks come from config.json, both days included; a bad value is off and said", async () => {
  const put = (shadow: unknown) => writeFileSync(join(home, "config.json"), JSON.stringify({ shadow }));
  put(WINDOW);
  const c = readCombConfig(home);
  const at = (s: string) => inShadow(c, new Date(s));
  expect([at("2026-12-25T12:00"), at("2026-12-26T00:01"), at("2027-01-08T23:59"), at("2027-01-09T00:01")]).toEqual([false, true, true, false]);
  const said: string[] = [];
  put({ from: "2027-01-08", to: "2026-12-26" });
  expect(readCombConfig(home, (m) => said.push(m)).shadow).toBeNull();
  expect(said[0]).toContain('"shadow" must be');
});
