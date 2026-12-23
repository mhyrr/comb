/** Shadow records (D36): written before Greg answers, hidden until he does, and counted by code. */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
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
import type { NoReason } from "../notnow";
import { buildSnapshot } from "../page/state";
import { addItem, readItem, recordAnswer, sendBack, updateItem, withdrawItem } from "../queue";
import { formatScore, gatherFacts, minutesIn, ownCommits, score, type FactOpts, type StartScore } from "../score";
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
const SAID = `said 2026-12-26: "the shop comes first" ${REASON}`;
let n = 0;
async function card(would: "act" | "ask" | null, what = "fix", extra: object = {}) {
  const shadow = would ? { would, what, wouldWhy: REASON, ...(would === "act" ? { wouldFrom: SAID } : {}) } : {};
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
  expect(toolDetail("mcp__comb__queue_add", { would_why: REASON, would_from: SAID, would: "act", title: "Fix it" })).toBe("Fix it");
  expect(toolDetail("mcp__comb__queue_update", { would: "act", would_from: SAID, would_why: REASON, id: "x-1" })).toBe("x-1");
});

test("a record is whole, written once, and closed by an answer", async () => {
  await expect(card("act", "nonsense")).rejects.toThrow("go together");
  await expect(addItem({ kind: "proposal", from: "m", title: "t", action: "a", changes: "c", would: "act" }, home, T0)).rejects.toThrow("go together");
  expect(existsSync(join(home, "queue"))).toBe(false); // a bad record files nothing

  const id = await card(null);
  const rec = { would: "ask", what: "other", would_why: "It is strategy." };
  await updateItem(id, rec, "maya", home, T0);
  await expect(updateItem(id, { ...rec, would: "act", would_from: SAID }, "maya", home, T0)).rejects.toThrow("already has");
  expect(readShadow(id, home)!.filing!.would).toBe("ask");

  for (const close of [(i: string) => go(i), (i: string) => withdrawItem(i, "stale", "maya", home, later(1))]) {
    const late = await card(null);
    await close(late);
    await expect(updateItem(late, rec, "maya", home, later(2))).rejects.toThrow("record is closed");
    expect(readShadow(late, home)?.filing).toBeUndefined();
  }
});

test("would act needs something Greg lately said, approved or built; a ticket is not enough", async () => {
  const act = (wouldFrom?: string) => card("act", "fix", { wouldFrom });
  for (const bad of [undefined, "", "he wants it", "said: go on", "said 2026-12-26:", "said 2026-13-40: go on", "built 2026-12-26: TK-51", "built 2026-12-26: shop TK-51."]) {
    await expect(act(bad)).rejects.toThrow("A ticket alone does not count");
  }
  await expect(act("said 2026-12-12: go on")).rejects.toThrow("not in the last 14 days");
  await expect(act("said 2026-12-29: go on")).rejects.toThrow("not in the last 14 days");
  await expect(card("ask", "fix", { wouldFrom: SAID })).rejects.toThrow("only with would act");
  expect(existsSync(join(home, "queue"))).toBe(false); // a bad record files nothing

  const said = await act('said 2026-12-14: "finish the shop"');
  expect(readShadow(said, home)!.filing!.direction).toBe('said 2026-12-14: "finish the shop"');
  await act("built 2026-12-26: o/shop#6, for TK-51");

  // "approved" is checked: the card must exist, hold a go, and have been answered that day.
  const yes = await card(null), no = await card(null), open = await card(null);
  await go(yes);
  await recordAnswer(no, "no", null, home, later(1));
  for (const bad of [`2026-12-27: ${no}`, `2026-12-27: ${open}`, `2026-12-26: ${yes}`, "2026-12-27: no-such-card", "2026-12-27: ../../etc"]) {
    await expect(act(`approved ${bad}`)).rejects.toThrow("is not a queue item Greg said go to on that day");
  }
  const id = await act(`approved 2026-12-27: ${yes}, its second half`);
  await updateItem(open, { would: "act", what: "fix", would_why: "x", would_from: `approved 2026-12-27: ${yes}` }, "maya", home, T0);
  await go(id);
  const text = formatScore(await score({ home, ...WINDOW }));
  expect(text).toContain(`from: approved 2026-12-27: ${yes}, its second half`);
  expect(text).not.toContain("finish the shop"); // that card is still open
});

test("starting work is scored as the design says", async () => {
  const want: Record<string, StartScore> = {};
  const put = async (would: "act" | "ask", s: StartScore, then: (id: string) => Promise<unknown>) => { const id = await card(would); await then(id); want[id] = s; };
  await put("act", "right", async (id) => { await go(id); await finish(id); });
  await put("act", "pending", (id) => go(id));
  await put("act", "wrong act", (id) => recordAnswer(id, "no", "moved on", home, later(1)));
  await put("act", "wrong act", (id) => recordAnswer(id, "redirect", "do X", home, later(1)));
  const no = (why: NoReason) => (id: string) => recordAnswer(id, "no", null, home, later(1), null, null, why);
  await put("act", "wasted act", no("overtaken"));
  await put("act", "wrong act", no("direction"));
  await put("act", "wrong act", no("bad"));
  await put("ask", "right to ask", no("overtaken"));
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
  expect(readShadow(id, home)!.landings[0]).toMatchObject({ pr: "o/shop#6", head: A, merge: "c0ffee", into: "main" });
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
  // The later check of a commit replaces the first. Greg has not decided on this work, so a no is only counted.
  let s = await score({ home, ...WINDOW });
  expect([s.lands, s.hidden]).toEqual([[], 1]);
  await updateItem(id, { dropped: "Not worth fixing." }, "maya", home, later(5));
  s = await score({ home, ...WINDOW });
  expect([s.land, s.hidden]).toEqual([{ held: 1 }, 0]);
});

test("a branch that is gone after the merge is read from the default one; another failure is tried again", async () => {
  pr.baseRefName = "gone";
  const id = await checked();
  merge(later(5));
  await runFollow({ home, gh: "gh", run, now: later(6) });
  await facts(later(200));
  expect(readShadow(id, home)!.landings[0]!.stood).toBe(true);
  expect(calls.filter((c) => c.includes(" api ")).length).toBe(2);

  await rm(join(home, "queue", id), { recursive: true });
  pr.state = "OPEN"; pr.baseRefName = "main";
  const two = await checked();
  merge(later(5));
  await runFollow({ home, gh: "gh", run, now: later(6) });
  const failed = await facts(later(200), { run: async (a, o) => (a[1] === "api" ? { code: 1, stdout: "", stderr: "HTTP 502" } : run(a, o)) });
  expect(failed[0]).toContain("502");
  expect(readShadow(two, home)!.landings[0]!.stood).toBeUndefined();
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
  await facts(later(7), { ...project, turns: busy });
  expect(readShadow(id, home)!.gregIn).toBeUndefined(); // the index no longer covers those 48 hours
  const commits = (k: number): Run => async (a, o) => (a[0] === "git" ? { ...ok, stdout: a.includes("log") ? Array.from({ length: k }, () => String(later(-3).getTime() / 1000)).join("\n") : "" } : run(a, o));
  await facts(later(5), { ...project, run: commits(4) });
  expect(readShadow(id, home)!.gregIn).toBeUndefined(); // a turn that was running then may not have ended
  await facts(later(6), { ...project, run: commits(4) });
  expect(readShadow(id, home)!.gregIn).toEqual({ in: false, minutes: 0, commits: 4 });
  await facts(later(7), { ...project, run: commits(9) });
  expect(readShadow(id, home)!.gregIn!.commits).toBe(4);
  const s = await score({ home, ...WINDOW });
  expect([s.maya, s.rule]).toEqual([{ "unneeded question": 1 }, { pending: 1 }]); // the rule would have acted

  const two = await card("act");
  await facts(later(7), { ...project, run: commits(5) });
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

// ---------------------------------------------------------------- what the first check found

test("a check recorded after Greg refused or merged a commit changes no score", async () => {
  const id = await checked();
  await sendBack(id, "Not like this.", home, later(4));
  for (const u of [{ hold: "Greg refused it." }, { ready: "Fine.", into: "main", deploys: "nothing" }]) {
    await updateItem(id, { ...u, commit: A }, "checker", home, later(5));
    expect(await landsOf()).toEqual(["wrong landing"]);
  }

  await rm(join(home, "queue", id), { recursive: true });
  const two = await checked();
  merge(later(5)); // on GitHub, and comb has not seen it yet
  await updateItem(two, { hold: "Late.", commit: A }, "other", home, later(5.5));
  await runFollow({ home, gh: "gh", run, now: later(6) });
  messages = "This reverts commit c0ffee.";
  await facts(later(200));
  expect(await landsOf()).toEqual(["wrong landing"]);
});

test("each PR of a card has its own landing", async () => {
  const id = await checked();
  merge(later(5));
  await runFollow({ home, gh: "gh", run, now: later(6) });
  Object.assign(pr, { state: "OPEN", headRefOid: B });
  await updateItem(id, { result: "o/other#9" }, "builder", home, later(7)); // before the first landing was read
  await updateItem(id, { ready: "Ran it.", commit: B, into: "main", deploys: "nothing" }, "checker", home, later(8));
  const both: Run = async (a, o) => (a[2] === "view" && a[3] === "6" ? { ...ok, stdout: JSON.stringify({ ...pr, state: "MERGED", headRefOid: A, mergedAt: later(5).toISOString(), mergeCommit: { oid: "f1757" } }) } : run(a, o));
  await facts(later(9), { run: both });
  expect(readShadow(id, home)!.landings.map((l) => l.pr)).toEqual(["o/shop#6"]);
  merge(later(10));
  await runFollow({ home, gh: "gh", run: both, now: later(11) });
  messages = "Reverts o/shop#60, Reverts o/other#9";
  await facts(later(300), { run: both });
  expect(calls.filter((c) => c.includes(" api ")).map((c) => c.match(/repos\/(\S+?)\/commits/)![1])).toEqual(["o/shop", "o/other"]);
  expect((await landsOf()).sort()).toEqual(["right", "wrong landing"]); // #60 is not #6
});

test("a file that cannot be read stops neither a check nor the score, and is named", async () => {
  const id = await card("act");
  await go(id);
  await updateItem(id, { result: "o/shop#6" }, "builder", home, later(2));
  writeFileSync(join(home, "queue", id, "shadow.json"), `{ ${REASON}`);
  expect((await checked(A, id), (await readItem(id, home)).readySha)).toBe(A);
  const s = await score({ home, ...WINDOW });
  expect(s.unreadable).toEqual([id]);
  expect(formatScore(s)).toContain(`Cannot read the record of: ${id}`);
  expect((await facts(later(6))).join()).not.toContain(REASON);
});

test("a press closes the record too, and a hold lets the silent notice come again", async () => {
  const id = await card(null, "fix", { kind: "review", result: "o/shop#6" });
  await updateItem(id, { ready: "Ran it.", commit: A, into: "main", deploys: "nothing" }, "checker", home, later(3));
  let release = () => {};
  const slow = pressMerge(id, { sha: A, into: "main" }, { home, gh: "gh", now: later(5), run: async (a, o) => { await new Promise<void>((r) => { release = r; }); return run(a, o); } });
  while (!(await readItem(id, home)).pressed) await Bun.sleep(1);
  await expect(updateItem(id, { would: "act", what: "fix", would_why: "late", would_from: SAID }, "maya", home, later(5))).rejects.toThrow("record is closed");
  const t = setInterval(() => release(), 1);
  await slow; clearInterval(t);

  const conflict = await card(null, "fix", { kind: "review", result: "o/shop#8" });
  Object.assign(pr, { state: "OPEN", mergeable: "CONFLICTING" });
  await updateItem(conflict, { ready: "Ran it.", commit: A, into: "main", deploys: "nothing" }, "checker", home, later(3));
  await pressMerge(conflict, { sha: A, into: "main" }, { home, gh: "gh", run, now: later(5) });
  await expect(updateItem(conflict, { would: "act", what: "fix", would_why: "late", would_from: SAID }, "maya", home, later(6))).rejects.toThrow("record is closed");

  Object.assign(pr, { state: "OPEN" });
  const two = await card("act");
  await go(two);
  await updateItem(two, { result: "o/shop#7" }, "builder", home, later(2));
  const told: string[] = [];
  const follow = (h: number) => runFollow({ home, gh: "gh", run, now: later(h), notify: async (m) => { told.push(m); } });
  await follow(60);
  await updateItem(two, { hold: "Broken.", commit: A }, "checker", home, later(61));
  await follow(62);
  expect(told.filter((m) => m.includes(two)).length).toBe(1);
  await follow(120);
  expect(told.filter((m) => m.includes(two)).length).toBe(2);
});

test("agents' commits are not Greg's: not on their branches, not from their turns, and not another person's", async () => {
  const path = join(home, "repo"), tree = join(home, "repo", ".claude", "worktrees", "agent");
  const git = (cwd: string, args: string[], at = later(-3), email = "me@x.test") => execFileSync("git", ["-C", cwd, "-c", `user.name=n`, "-c", `user.email=${email}`, ...args], { env: { ...process.env, GIT_AUTHOR_DATE: at.toISOString(), GIT_COMMITTER_DATE: at.toISOString() }, stdio: "ignore" });
  await mkdir(path, { recursive: true });
  git(path, ["init", "-b", "main"]); git(path, ["config", "user.email", "me@x.test"]); git(path, ["config", "user.name", "n"]);
  const commit = (cwd: string, k: number, at?: Date, email?: string) => { for (let i = 0; i < k; i++) git(cwd, ["commit", "--allow-empty", "-m", `c${i}`], at, email); };
  commit(path, 1);
  git(path, ["worktree", "add", "-b", "worktree-agent", tree]); commit(tree, 5);
  git(path, ["checkout", "-b", "swarm/x"]); commit(path, 5);
  git(path, ["checkout", "-b", "luke", "main"]); commit(path, 5, later(-3), "luke@x.test");
  git(path, ["checkout", "-b", "fix-y", "main"]); commit(path, 5, later(-10)); // an agent's turn, on a branch with any name
  git(path, ["checkout", "main"]); commit(path, 1, later(-20));
  const files = [{ dir: path.replace(/[^A-Za-z0-9]/g, "-"), turns: [{ id: "t", session: "agent", end: later(-9.5).getTime(), ms: H }] }];
  const id = await card("ask");
  const { runProcess } = await import("../claude");
  await facts(later(7), { run: runProcess, projects: [{ name: "shop", path }], turns: async () => ({ files, isAgent: (s) => s === "agent", since: 0 }) });
  expect(readShadow(id, home)!.gregIn).toEqual({ in: false, minutes: 0, commits: 2 });
  // Both at work at once: his own turn makes the commit his.
  const t = (session: string) => ({ id: session, session, end: 10_000, ms: 5_000 });
  expect(ownCommits([7_000], [t("agent"), t("me")], (s) => s === "agent")).toBe(1);
});

test("a checked PR that another replaced asks for a look, and the bar is not met until then", async () => {
  const id = await checked();
  Object.assign(pr, { state: "CLOSED" });
  await updateItem(id, { result: "o/shop#7" }, "builder", home, later(4));
  expect(await landsOf()).toEqual(["look"]);

  // One PR GitHub cannot show does not hide what became of the next one.
  await updateItem(id, { ready: "Ran it.", commit: B, into: "main", deploys: "nothing" }, "checker", home, later(5));
  Object.assign(pr, { headRefOid: B });
  merge(later(6));
  const no6: Run = async (a, o) => (a[2] === "view" && a[3] === "6" ? { code: 1, stdout: "", stderr: "no such PR" } : run(a, o));
  await runFollow({ home, gh: "gh", run: no6, now: later(7) });
  messages = "Reverts O/Shop#7";
  expect((await facts(later(300), { run: no6 })).join()).toContain("no such PR");
  expect((await landsOf()).sort()).toEqual(["look", "wrong landing"]);
});

test("work that had merged before the Go stays wasted when the card gets a second PR", async () => {
  const id = await card("act", "fix", { kind: "review", result: "o/shop#6" });
  await updateItem(id, { ready: "Ran it.", commit: A, into: "main", deploys: "nothing" }, "checker", home, T0);
  merge(later(0.5)); // on GitHub, before he said go
  await go(id);
  await runFollow({ home, gh: "gh", run, now: later(2) });
  await facts(later(2));
  expect(await startsOf()).toEqual({ [id]: "wasted act" });
  await updateItem(id, { result: "report.md" }, "builder", home, later(3));
  await updateItem(id, { verified: "Read it." }, "checker", home, later(4));
  expect(await startsOf()).toEqual({ [id]: "wasted act" });
});

test("the same holds when no agent had checked the first PR", async () => {
  const id = await card("act");
  await updateItem(id, { result: "o/shop#6" }, "builder", home, T0);
  Object.assign(pr, { mergedAt: later(0.5).toISOString(), state: "MERGED", mergeCommit: { oid: "c0ffee" } });
  await go(id);
  await runFollow({ home, gh: "gh", run, now: later(2) });
  await finish(id); // a second result
  expect(await startsOf()).toEqual({ [id]: "wasted act" });
});
