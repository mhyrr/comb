/**
 * One piece of work, one card: a checked PR brings its card back, Greg's press
 * merges that commit or nothing (D35). A fake gh keeps the PR; no test calls
 * GitHub or wakes an agent.
 */
import { afterEach, beforeEach, expect, setSystemTime, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Run } from "../claude";
import { runFollow } from "../follow";
import type { HiveClient } from "../hive";
import { pressMerge } from "../merge";
import { mergeLead, splitQueue } from "../page/ui/cards";
import { startPage } from "../page/server";
import { buildSnapshot } from "../page/state";
import { addItem, isUnfinished, readItem, recordAnswer, sendBack, updateItem, withdrawItem } from "../queue";
import { isReady } from "../ready";

const SHA = "a".repeat(40), NEXT = "b".repeat(40);
const T0 = new Date("2026-12-22T14:00:00Z");
const later = (min: number) => new Date(T0.getTime() + min * 60_000);

let home: string;
let calls: string[];
let sent: string[];
let pr: Record<string, unknown>;
/** What `gh pr merge` does; the default merges. */
let onMerge: () => Promise<{ code: number; stdout: string; stderr: string }>;
const ok = { code: 0, stdout: "", stderr: "" };
const doMerge = () => { pr.state = "MERGED"; pr.mergedAt = "2026-12-22T14:05:00Z"; pr.mergeCommit = { oid: "c0ffee" }; };

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), "comb-merge-"));
  calls = []; sent = [];
  pr = { state: "OPEN", headRefOid: SHA, baseRefName: "main", isDraft: false, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", statusCheckRollup: [] };
  onMerge = async () => { doMerge(); return ok; };
});
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const run: Run = async (argv) => {
  calls.push(argv.slice(1).join(" "));
  if (argv[2] === "view") return { ...ok, stdout: JSON.stringify(pr) };
  if (argv[2] === "ready") { pr.isDraft = false; return ok; }
  if (argv[2] === "merge") return onMerge();
  throw new Error(`unexpected ${argv.join(" ")}`);
};
const o = { get home() { return home; }, gh: "gh", run };
const press = (id: string, extra: object = {}) => pressMerge(id, { sha: SHA, into: "main" }, { home, gh: "gh", run, now: later(5), ...extra });
const follow = (min: number) => runFollow({ ...o, now: later(min), notify: async (m) => { sent.push(m); } });
const merges = () => calls.filter((c) => c.startsWith("pr merge"));

/** Greg said go, the builder opened a PR, and a checker says it is ready. */
async function readyCard(extra: object = {}) {
  const { id } = await addItem({ kind: "proposal", from: "maya", title: "Fix the widget", action: "Start it.", changes: "x", project: "shop" }, home, T0);
  await recordAnswer(id, "go", null, home, T0);
  await updateItem(id, { result: "o/shop#6" }, "builder", home, T0);
  return updateItem(id, { ready: "Ran the page: no widget.", commit: SHA, into: "main", deploys: "nothing", ...extra }, "checker", home, later(1));
}
/** The page shows answers from the last day by the real clock, so this reads it on the day of the test's cards. */
const waiting = async () => {
  setSystemTime(later(10));
  const s = await buildSnapshot({ home, live: [], claudeHome: home }).finally(() => setSystemTime());
  return { open: splitQueue(s.queue).open.map((q) => q.id), unfinished: s.unfinished.map((q) => q.id), answered: splitQueue(s.queue).answered.map((q) => q.id) };
};

test("a checked PR brings back the card that started the work; the press merges that commit once", async () => {
  const { id } = await readyCard();
  expect(await waiting()).toEqual({ open: [id], unfinished: [], answered: [] });
  expect((await readdir(join(home, "queue"))).length).toBe(1);
  const precedents = await readdir(join(home, "precedents"));
  const r = await press(id);
  expect(r).toMatchObject({ outcome: "merged", notice: "Merged o/shop#6." });
  expect(merges()).toEqual([`pr merge 6 --merge --match-head-commit ${SHA} -R o/shop`]);
  const q = await readItem(id, home);
  expect([q.landed, q.pressed, q.mergeError]).toEqual(["2026-12-22T14:05:00Z c0ffee", null, null]);
  expect(await waiting()).toEqual({ open: [], unfinished: [id], answered: [id] });
  expect(await readdir(join(home, "precedents"))).toEqual(precedents); // the press is not a preference
  await follow(6);
  expect(sent[0]).toContain("o/shop#6 merged");
});

test("two clicks at once merge once, and the press is on the card before gh merges", async () => {
  const { id } = await readyCard();
  let pressed: string | null = null;
  onMerge = async () => { pressed = (await readItem(id, home)).pressed; doMerge(); return ok; };
  const both = await Promise.allSettled([press(id), press(id)]);
  expect(both.map((r) => r.status).sort()).toEqual(["fulfilled", "rejected"]);
  expect(merges()).toHaveLength(1);
  expect(pressed!).toContain(SHA);
  await expect(press(id)).rejects.toThrow("already merged");
});

test("a branch that moved is left alone, and Maya hears that it needs a new check", async () => {
  const { id } = await readyCard();
  pr.headRefOid = NEXT;
  expect((await press(id)).notice).toBe("Not merged: o/shop#6 changed after it was checked.");
  expect(merges()).toEqual([]);
  expect((await waiting()).unfinished).toEqual([id]);
  await follow(6); await follow(66);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("changed after it was checked");
  await updateItem(id, { ready: "Checked again.", commit: NEXT, into: "main", deploys: "nothing" }, "checker", home, later(70));
  expect((await waiting()).open).toEqual([id]);
});

test("the sweep takes the button away when the branch moves before any press", async () => {
  const { id } = await readyCard();
  pr.headRefOid = NEXT;
  await follow(10);
  expect(isReady(await readItem(id, home))).toBe(false);
  expect(sent[0]).toContain("Merge button is gone");
});

test("a conflict, a failing check or a GitHub refusal leaves the PR open and shows why", async () => {
  const { id } = await readyCard();
  pr.mergeable = "CONFLICTING";
  expect((await press(id)).notice).toBe("Not merged: the branch conflicts with its base.");
  pr.mergeable = "MERGEABLE";
  pr.statusCheckRollup = [{ status: "COMPLETED", conclusion: "FAILURE", name: "test" }];
  expect((await press(id)).notice).toBe("Not merged: a check failed.");
  expect(merges()).toEqual([]);
  pr.statusCheckRollup = [];
  onMerge = async () => ({ code: 1, stdout: "", stderr: "GraphQL: Merge commits are not allowed.\nmore" });
  expect((await press(id)).outcome).toBe("refused");
  const q = await readItem(id, home);
  expect([q.mergeError, q.pressed, isReady(q)]).toEqual(["GraphQL: Merge commits are not allowed", null, true]);
  await follow(6); await follow(66);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("it did not merge");
  onMerge = async () => { doMerge(); return ok; };
  expect((await press(id)).outcome).toBe("merged"); // he can press again
});

test("a merge whose end was not seen is never tried again; the sweep reads what happened", async () => {
  const { id } = await readyCard();
  onMerge = () => new Promise(() => {});
  const r = await press(id, { timeoutMs: 20 });
  expect(r.outcome).toBe("unknown");
  await expect(press(id)).rejects.toThrow("already merging");
  await expect(updateItem(id, { result: "o/shop#7" }, "builder", home)).rejects.toThrow("pressed Merge");
  doMerge(); // it went through after all
  await follow(6);
  expect((await readItem(id, home)).landed).toBeNull(); // the page may still be on it
  await follow(16);
  expect((await readItem(id, home)).landed).toContain("c0ffee");
  expect(merges()).toHaveLength(1);
});

test("a press that comb died in the middle of is settled after ten minutes, without a second merge", async () => {
  const { id } = await readyCard();
  onMerge = () => new Promise(() => {});
  await press(id, { timeoutMs: 20 });
  await follow(10);
  expect((await readItem(id, home)).pressed).not.toBeNull();
  await follow(16);
  const q = await readItem(id, home);
  expect([q.pressed, isReady(q)]).toEqual([null, true]);
  expect(q.mergeError).toContain("did not try again");
  expect(merges()).toHaveLength(1);
});

test("a PR someone already merged is recorded, not merged; a draft loses its draft mark first", async () => {
  const a = await readyCard();
  doMerge();
  expect((await press(a.id)).outcome).toBe("merged");
  expect(merges()).toEqual([]);
  pr = { ...pr, state: "OPEN", isDraft: true, mergeStateStatus: "DRAFT" };
  await rm(join(home, "queue"), { recursive: true });
  const b = await readyCard();
  expect((await press(b.id)).outcome).toBe("merged");
  expect(calls.slice(-4).map((c) => c.split(" ")[1])).toEqual(["view", "ready", "merge", "view"]);
});

test("only another agent's check of a full commit makes a PR ready", async () => {
  const { id } = await addItem({ kind: "review", from: "builder", title: "Widget", action: "Nothing.", result: "o/shop#6" }, home, T0);
  const u = { ready: "ok", commit: SHA, into: "main", deploys: "nothing" };
  await expect(updateItem(id, u, "builder", home)).rejects.toThrow("another agent must check it");
  await expect(updateItem(id, u, "unknown", home)).rejects.toThrow("cannot tell who you are");
  await expect(updateItem(id, { ...u, commit: "abc1234" }, "checker", home)).rejects.toThrow("40-character");
  await expect(updateItem(id, { ready: "ok", commit: SHA, into: "main" }, "checker", home)).rejects.toThrow("give deploys");
  await expect(pressMerge(id, { sha: SHA, into: "main" }, o)).rejects.toThrow("no checked PR");
  await updateItem(id, u, "checker", home);
  await expect(pressMerge(id, { sha: NEXT, into: "main" }, o)).rejects.toThrow("changed since the page showed it");
  expect(calls).toEqual([]);
});

test("one piece of work has one card", async () => {
  const { id } = await readyCard();
  await expect(addItem({ kind: "review", from: "maya", title: "Merge shop #6", action: "Merge.", result: "https://github.com/o/shop/pull/6" }, home)).rejects.toThrow(id);
});

test("a new result, a redirect and a send-back each take the button away", async () => {
  const { id } = await readyCard({ deploys: "The live shop" });
  await sendBack(id, "Keep the old colour.", home, later(2));
  let q = await readItem(id, home);
  expect([isReady(q), q.deploys, isUnfinished(q), q.status]).toEqual([false, null, true, "approved"]);
  await expect(pressMerge(id, { sha: SHA, into: "main" }, o)).rejects.toThrow("no checked PR");
  await updateItem(id, { ready: "ok", commit: SHA, into: "main", deploys: "no" }, "checker", home);
  q = await updateItem(id, { result: "o/shop#7" }, "builder", home);
  expect([isReady(q), q.readySha]).toEqual([false, null]);
});

test("the card names what goes live, who checked it, and the commit", async () => {
  const q = await readyCard({ deploys: "The live shop at <shop>" });
  const html = mergeLead(q, (n) => n);
  expect(html).toContain("Merging puts this live");
  expect(html).toContain("The live shop at &lt;shop&gt;");
  expect(html).toContain("By checker.");
  expect(html).toContain("aaaaaaa");
  expect(html).not.toContain("Not now");
});

test("a card that waits for Greg's merge is not called stalled", async () => {
  await readyCard();
  await follow(60 * 72);
  expect(sent).toEqual([]);
});

test("one card per PR holds for a recorded result too, whatever the case; a withdrawn card does not block a new one", async () => {
  await readyCard();
  const b = await addItem({ kind: "proposal", from: "maya", title: "Other", action: "x", changes: "x" }, home, T0);
  await expect(updateItem(b.id, { result: "O/Shop#6" }, "builder", home)).rejects.toThrow("already has a card");
  await rm(join(home, "queue"), { recursive: true });
  const old = await addItem({ kind: "review", from: "maya", title: "Widget", action: "x", result: "o/shop#6" }, home, T0);
  await withdrawItem(old.id, "filed too early", "maya", home, T0);
  expect((await addItem({ kind: "review", from: "maya", title: "Widget again", action: "x", result: "o/shop#6" }, home, T0)).status).toBe("open");
});

test("a PR that now merges into another branch needs a new check", async () => {
  const { id } = await readyCard();
  pr.baseRefName = "release";
  expect((await press(id)).notice).toBe("Not merged: o/shop#6 now merges into release, and it was checked against main.");
  expect(merges()).toEqual([]);
  expect(isReady(await readItem(id, home))).toBe(false);
});

test("a wait GitHub ends by itself wakes nobody; a PR closed at the press is told as closed", async () => {
  const { id } = await readyCard();
  pr.mergeable = "UNKNOWN";
  expect((await press(id)).notice).toContain("Try again in a minute");
  await follow(6);
  expect(sent).toEqual([]);
  pr.state = "CLOSED";
  expect((await press(id)).outcome).toBe("refused");
  await follow(7);
  expect(sent[0]).toContain("was closed without merging");
  pr = { ...pr, state: "OPEN", mergeable: "MERGEABLE" };
  await follow(67);
  expect(sent).toHaveLength(1);
});

test("a press on a card he had not answered is his answer only once it merges", async () => {
  const { id } = await addItem({ kind: "review", from: "builder", title: "Widget", action: "I mark TK-1 done.", result: "o/shop#6" }, home, T0);
  await updateItem(id, { ready: "ok", commit: SHA, into: "main", deploys: "nothing" }, "checker", home, later(1));
  pr.mergeable = "CONFLICTING";
  await press(id);
  expect((await readItem(id, home)).status).toBe("open");
  pr.mergeable = "MERGEABLE";
  onMerge = async () => {
    await expect(recordAnswer(id, "no", null, home)).rejects.toThrow("already merging");
    await expect(withdrawItem(id, "x", "maya", home)).rejects.toThrow("pressed Merge");
    doMerge();
    return ok;
  };
  await press(id);
  expect((await readItem(id, home)).status).toBe("approved");
});

test("an open card whose PR closes is told once; a press GitHub never shows the end of is told too", async () => {
  const { id } = await addItem({ kind: "review", from: "builder", title: "Widget", action: "x", result: "o/shop#6" }, home, T0);
  pr.state = "CLOSED";
  await follow(60); await follow(120);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("its card still waits on Greg");
  await withdrawItem(id, "closed", "maya", home);
  pr.state = "OPEN";
  const c = await readyCard();
  onMerge = () => new Promise(() => {});
  await press(c.id, { timeoutMs: 20 });
  const dead: Run = async () => ({ code: 1, stdout: "", stderr: "HTTP 502" });
  for (const m of [30, 90]) await runFollow({ home, gh: "gh", run: dead, now: later(m), notify: async (t) => { sent.push(t); } });
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("GitHub has not been able to show");
});

test("the branch on the button counts: a card checked again for another branch refuses the old press", async () => {
  const { id } = await readyCard();
  await updateItem(id, { ready: "ok", commit: SHA, into: "origin/production", deploys: "nothing" }, "checker", home, later(2));
  expect((await readItem(id, home)).readyInto).toBe("production");
  pr.baseRefName = "production";
  await expect(press(id)).rejects.toThrow("changed since the page showed it");
  expect(merges()).toEqual([]);
});

test("a refused press on a card he had not answered is told, and so is its PR that GitHub cannot show", async () => {
  const { id } = await addItem({ kind: "review", from: "builder", title: "Widget", action: "x", result: "o/shop#6" }, home, T0);
  await updateItem(id, { ready: "ok", commit: SHA, into: "main", deploys: "nothing" }, "checker", home, later(1));
  pr.statusCheckRollup = [{ status: "COMPLETED", conclusion: "FAILURE", name: "test" }];
  await press(id);
  await follow(6); await follow(66);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("it did not merge: a check failed");
  const dead: Run = async () => ({ code: 1, stdout: "", stderr: "Could not resolve to a PullRequest" });
  for (const h of [49, 50]) await runFollow({ home, gh: "gh", run: dead, now: later(60 * h), notify: async (t) => { sent.push(t); } });
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("GitHub could not show o/shop#6");
});

test("a press that ended unseen still passes his go to the filer, through Maya", async () => {
  const { id } = await addItem({ kind: "review", from: "builder", title: "Widget", action: "I mark TK-1 done.", result: "o/shop#6" }, home, T0);
  await updateItem(id, { ready: "ok", commit: SHA, into: "main", deploys: "nothing" }, "checker", home, later(1));
  onMerge = () => new Promise(() => {});
  await press(id, { timeoutMs: 20 });
  doMerge();
  await runFollow({ ...o, now: later(16), notify: async () => { throw new Error("relay down"); } });
  expect((await readItem(id, home)).status).toBe("approved");
  await follow(76); await follow(136);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("builder has not heard it: I mark TK-1 done.");
});

test("a withdrawn card that got a result later does not block a new card for that PR", async () => {
  const old = await addItem({ kind: "review", from: "maya", title: "Widget", action: "x" }, home, T0);
  await withdrawItem(old.id, "too early", "maya", home, T0);
  await updateItem(old.id, { result: "o/shop#6" }, "builder", home, T0);
  expect((await addItem({ kind: "review", from: "maya", title: "Widget again", action: "x", result: "o/shop#6" }, home, T0)).status).toBe("open");
});

test("no agent has a merge: only the page's server imports it", async () => {
  const src = join(import.meta.dir, "..");
  for (const f of ["mcp-server.ts", "cli.ts", "agents.ts", "swarm.ts", "nightly.ts"]) {
    expect(await readFile(join(src, f), "utf-8")).not.toMatch(/pressMerge|pr", "merge/);
  }
  expect(await readFile(join(src, "follow.ts"), "utf-8")).not.toContain("pressMerge");
});

test("the page's merge request: refused from another origin and for an old commit, merged once for the shown one", async () => {
  const { id } = await readyCard();
  const page = startPage({
    port: 48000 + Math.floor(Math.random() * 900), home, claudeBin: "/bin/false", run, ghBin: "gh", pollMs: 60_000, rexBin: null, hiveBin: null,
    hive: { close: async () => {} } as unknown as HiveClient,
    hiveSetup: { enabled: false, mode: "off", bin: "hive", home: "/nonexistent-hive", why: "test" },
  });
  const post = (path: string, body: object, origin = page.url) =>
    fetch(`${page.url}/api/queue/${id}/${path}`, { method: "POST", headers: { "content-type": "application/json", origin }, body: JSON.stringify(body) });
  try {
    expect((await post("merge", { sha: SHA, into: "main" }, "http://evil.example")).status).toBe(403);
    expect((await post("merge", {})).status).toBe(400);
    expect((await post("merge", { sha: NEXT, into: "main" })).status).toBe(409);
    expect((await post("answer", { answer: "go" })).status).toBe(409); // it is approved already; only a redirect is left
    expect(merges()).toEqual([]);
    const all = await Promise.all([post("merge", { sha: SHA, into: "main" }), post("merge", { sha: SHA, into: "main" })]);
    expect(all.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(merges()).toHaveLength(1);
    expect((await readItem(id, home)).landed).toContain("c0ffee");
  } finally {
    await page.stop();
  }
});
