/**
 * Approved work is followed to an outcome. A fake gh answers `gh pr view`; no
 * test calls GitHub or wakes an agent. The cases replay what was lost or
 * missed between 2026-11-23 and 2026-12-21.
 */
import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Run } from "../claude";
import { runFollow } from "../follow";
import { pullUrl, stageOf } from "../page/ui/cards";
import { buildSnapshot } from "../page/state";
import { addItem, answerMessage, isUnfinished, parseItem, pullRef, readItem, recordAnswer, updateItem, withdrawItem, type PrecedentSink } from "../queue";

let home: string;
let sent: string[];
let calls: string[][];
let prs: Record<string, object | "down">;
beforeEach(async () => { home = await mkdtemp(join(tmpdir(), "comb-follow-")); sent = []; calls = []; prs = {}; });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

const T0 = new Date("2026-12-08T14:00:00Z");
const later = (h: number) => new Date(T0.getTime() + h * 3600_000);
const notify = async (m: string) => { sent.push(m); };
const run: Run = async (argv) => {
  calls.push(argv);
  const pr = prs[`${argv[argv.indexOf("-R") + 1]}#${argv[3]}`];
  return pr && pr !== "down" ? { code: 0, stdout: JSON.stringify(pr), stderr: "" } : { code: 1, stdout: "", stderr: "HTTP 502\nmore" };
};
const follow = (h: number, o: object = {}) => runFollow({ home, gh: "gh", run, notify, now: later(h), ...o });
const OPEN = { state: "OPEN", mergedAt: null, mergeCommit: null };
const MERGED = { state: "MERGED", mergedAt: "2026-12-09T03:12:27Z", mergeCommit: { oid: "533d009" } };
const CLOSED = { state: "CLOSED", mergedAt: null, mergeCommit: null };

const card = (o: object = {}) =>
  addItem({ kind: "review", from: "maya", title: "Merge shop #6", action: "Nothing.", project: "shop", result: "https://github.com/o/shop/pull/6", ...o }, home, T0);

test("a PR merged on GitHub takes its open card away and wakes maya once (hive #56)", async () => {
  const { id } = await card();
  prs["o/shop#6"] = MERGED;
  expect((await follow(1)).outcome).toBe("told maya");
  const q = await readItem(id, home);
  expect([q.status, q.withdrawnBy, q.withdrawnWhy, q.landed]).toEqual(["withdrawn", "sweep", "o/shop#6 merged on GitHub", "2026-12-09T03:12:27Z 533d009"]);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("o/shop#6 merged");
  for (const h of [2, 3, 24]) await follow(h);
  expect(sent).toHaveLength(1);
  expect(calls).toHaveLength(1); // a landed PR is not asked about again
  // Merged is not finished: two days with no check wakes her once more.
  await follow(50); await follow(51);
  expect(sent).toHaveLength(2);
  expect(sent[1]).toContain("nobody has recorded a check");
});

test("a PR closed without merging wakes maya once and stays on Now", async () => {
  const { id } = await card();
  await recordAnswer(id, "go", null, home, T0);
  prs["o/shop#6"] = CLOSED;
  await follow(1); await follow(2);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("closed without merging");
  const snap = await buildSnapshot({ home, live: [], claudeHome: home });
  expect(snap.unfinished.map((q) => [q.title, stageOf(q)])).toEqual([["Merge shop #6", "Closed without merging"]]);
});

test("a Go whose PR sits open is reported once after two days, and not before", async () => {
  const { id } = await card();
  await recordAnswer(id, "go", null, home, T0);
  prs["o/shop#6"] = OPEN;
  await follow(47);
  expect(sent).toEqual([]);
  await follow(48); await follow(49); await follow(300);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("nothing new on this card for two days. o/shop#6 is not finished");
});

test("a Go on work that never records a result is reported; a decision that starts no work is not", async () => {
  const p = await card({ kind: "proposal", title: "Fix the widget", changes: "x", result: null });
  const d = await card({ kind: "decision", title: "Skip the view", result: null });
  for (const { id } of [p, d]) await recordAnswer(id, "go", null, home, T0);
  await follow(49);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Fix the widget");
  expect(sent[0]).not.toContain("Skip the view");
  expect(calls).toEqual([]);
});

test("a Go on work that had already merged is seen on the next run (comb TK-009)", async () => {
  const { id } = await card({ kind: "proposal", title: "Start TK-009", changes: "x", result: null });
  await recordAnswer(id, "go", null, home, T0);
  await updateItem(id, { result: "o/shop#6" }, "shop-tk-009", home, later(1));
  prs["o/shop#6"] = MERGED;
  await follow(2);
  expect((await readItem(id, home)).landed).toContain("533d009");
  expect(sent[0]).toContain("merged");
});

test("when GitHub does not answer, the card does not change and the report says so", async () => {
  const { id } = await card();
  await recordAnswer(id, "go", null, home, T0);
  const file = join(home, "queue", id, "item.md");
  const before = await readFile(file, "utf-8");
  prs["o/shop#6"] = "down";
  const r = await follow(47);
  expect(r.failed).toEqual(["o/shop#6: HTTP 502"]);
  expect((await follow(47, { gh: null })).failed).toEqual(["o/shop#6: gh is not installed"]);
  expect(await readFile(file, "utf-8")).toBe(before);
  expect(sent).toEqual([]);
  // A PR GitHub can never show (a typo, a renamed repo) must not go quiet for good.
  await follow(48); await follow(49);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("GitHub could not show o/shop#6");
});

test("a gh that hangs fails that one read, and the run still ends", async () => {
  await card();
  const r = await follow(1, { run: () => new Promise<never>(() => {}), timeoutMs: 20 });
  expect(r.failed).toEqual(["o/shop#6: gh timed out after 0.02s"]);
});

test("a card the merge took away keeps its due check, and a later fix PR is followed to its own check", async () => {
  const { id } = await card({ claim: "a", check: "b", due: "2026-12-20" });
  prs["o/shop#6"] = MERGED;
  await follow(1);
  await updateItem(id, { result: "o/shop#7" }, "fixer", home, later(2));
  prs["o/shop#7"] = OPEN;
  expect((await follow(3)).followed).toBe(1);
  expect((await buildSnapshot({ home, live: [], claudeHome: home })).unfinished.map(stageOf)).toEqual(["PR open"]);
  prs["o/shop#7"] = MERGED;
  await follow(4);
  expect(sent).toHaveLength(2);
  await updateItem(id, { verified: "it holds" }, "checker", home, later(5));
  await follow(24 * 13); await follow(24 * 14);
  expect(sent).toHaveLength(3);
  expect(sent[2]).toContain("its check is due");
});

test("a due check is told once, though the work moves after it", async () => {
  const { id } = await card({ claim: "a", check: "b", due: "2026-12-09" });
  await recordAnswer(id, "go", null, home, T0);
  prs["o/shop#6"] = OPEN;
  await follow(24);
  prs["o/shop#6"] = MERGED;
  await follow(25);
  await updateItem(id, { verified: "ran it" }, "checker", home, later(26));
  await follow(27);
  expect(sent.map((m) => m.includes("its check is due"))).toEqual([true, false]);
});

test("a card taken back by an agent is not followed; one that later gets a result is", async () => {
  const { id } = await card({ result: null });
  await updateItem(id, { result: "o/shop#6" }, "builder", home, T0);
  await withdrawItem(id, "taken elsewhere", "maya", home, T0);
  expect(isUnfinished(await readItem(id, home))).toBe(false);
  expect(isUnfinished(await updateItem(id, { result: "o/shop#7" }, "builder", home))).toBe(true);
});

test("a PR reopened after a close is open again, and a second close is told", async () => {
  const { id } = await card();
  await recordAnswer(id, "go", null, home, T0);
  prs["o/shop#6"] = CLOSED;
  await follow(1);
  prs["o/shop#6"] = OPEN;
  await follow(2);
  expect(stageOf(await readItem(id, home))).toBe("PR open");
  prs["o/shop#6"] = CLOSED;
  await follow(3);
  expect(sent).toHaveLength(2);
});

test("a result recorded while Maya is being told is not marked as told", async () => {
  const { id } = await card();
  await recordAnswer(id, "go", null, home, T0);
  prs["o/shop#6"] = prs["o/shop#7"] = CLOSED;
  await follow(1, { notify: async () => { await updateItem(id, { result: "o/shop#7" }, "maya", home, later(1)); } });
  expect((await readItem(id, home)).told).toBeNull();
  await follow(2);
  expect(sent[0]).toContain("o/shop#7 was closed");
});

test("every link into a PR is that PR; one buried in text is refused", async () => {
  for (const s of ["https://github.com/o/shop/pull/6/files", "https://github.com/o/shop/pull/6?w=1", "https://github.com/o/shop/pull/6#issuecomment-1", "http://www.github.com/o/shop/pull/6/", "PR o/shop#6"]) {
    expect(pullRef(s)?.ref).toBe("o/shop#6");
  }
  await expect(card({ result: "opened o/shop#6, green" })).rejects.toThrow("Give the PR alone");
  expect((await card({ result: "commit 4be1c02 on main" })).result).toBe("commit 4be1c02 on main");
});

test("a slow hive sync does not write an old card back over newer news", async () => {
  const { id } = await card();
  const writer = { writeMemory: async () => { await updateItem(id, { result: "o/shop#9" }, "builder", home, later(1)); } };
  await recordAnswer(id, "go", null, home, T0, null, { writer: writer as unknown as PrecedentSink["writer"], projects: ["shop"] });
  const q = await readItem(id, home);
  expect(q.result).toBe("o/shop#9");
  expect(q.hiveSync).toStartWith("queued shop");
});

test("an agent comb cannot name cannot record a check, and a redirect clears an old one", async () => {
  const { id } = await card({ result: "commit abc" });
  await expect(updateItem(id, { verified: "ok" }, "unknown", home)).rejects.toThrow("cannot tell who you are");
  await updateItem(id, { verified: "ok" }, "checker", home);
  expect(isUnfinished(await recordAnswer(id, "redirect", "do it another way", home, T0))).toBe(true);
});

test("a failed wake is tried again next hour; a dry run writes and sends nothing", async () => {
  const { id } = await card();
  prs["o/shop#6"] = MERGED;
  const file = join(home, "queue", id, "item.md");
  const before = await readFile(file, "utf-8");
  expect((await follow(1, { dryRun: true })).events.map((e) => e.event)).toEqual(["merged"]);
  expect(await readFile(file, "utf-8")).toBe(before);
  expect((await follow(1, { notify: async () => { throw new Error("relay down"); } })).outcome).toBe("not told maya: relay down");
  await follow(2);
  expect(sent).toHaveLength(1);
});

test("the agent that recorded a result cannot verify it, and a PR is checked only after it merges", async () => {
  const { id } = await card({ kind: "proposal", changes: "x", result: null });
  await expect(updateItem(id, { result: "a", verified: "b" }, "x", home)).rejects.toThrow("exactly one");
  await recordAnswer(id, "go", null, home, T0);
  await expect(updateItem(id, { verified: "ran it" }, "checker", home)).rejects.toThrow("Record the result first");
  await updateItem(id, { result: "o/shop#6" }, "builder", home, later(1));
  await expect(updateItem(id, { verified: "ran it" }, "builder", home)).rejects.toThrow("another agent must check it");
  await expect(updateItem(id, { verified: "ran it" }, "checker", home)).rejects.toThrow("has not merged yet");
  prs["o/shop#6"] = MERGED;
  await follow(2);
  const q = await updateItem(id, { verified: "loaded the page, no widget" }, "checker", home, later(3));
  expect(q.verified).toBe(`${later(3).toISOString()} checker: loaded the page, no widget`);
  expect(isUnfinished(q)).toBe(false);
  await follow(100);
  expect(sent).toHaveLength(1);
});

test("a dropped card is finished; a declined one takes no reports", async () => {
  const a = await card();
  await expect(updateItem(a.id, { dropped: "moved past it" }, "maya", home)).rejects.toThrow("queue_withdraw");
  await recordAnswer(a.id, "go", null, home, T0);
  expect(isUnfinished(await updateItem(a.id, { dropped: "moved past it" }, "maya", home))).toBe(false);
  const b = await card();
  await recordAnswer(b.id, "no", null, home, T0);
  expect(isUnfinished(await readItem(b.id, home))).toBe(false);
  await expect(updateItem(b.id, { result: "o/shop#7" }, "maya", home)).rejects.toThrow("not now");
});

test("a claim needs a check and a real day, and falls due once, even on verified work", async () => {
  await expect(card({ claim: "traffic doubles" })).rejects.toThrow("go together");
  await expect(card({ claim: "a", check: "b", due: "2026-02-31" })).rejects.toThrow("YYYY-MM-DD");
  const { id } = await card({ kind: "proposal", changes: "x", result: null, claim: "traffic doubles", check: "visits >= 2x", due: "2026-12-20" });
  await expect(updateItem(id, { outcome: "1.1x" }, "maya", home)).resolves.toBeDefined();
  const b = await card({ kind: "proposal", title: "B", changes: "x", result: null, claim: "traffic doubles", check: "visits >= 2x", due: "2026-12-20" });
  await recordAnswer(b.id, "go", null, home, T0);
  await updateItem(b.id, { result: "commit abc" }, "builder", home, later(1));
  await updateItem(b.id, { verified: "it runs" }, "checker", home, later(2));
  await follow(24);
  expect(sent).toEqual([]);
  await follow(24 * 13); await follow(24 * 13 + 1);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toContain("Claim: traffic doubles. Check: visits >= 2x");
});

test("cards from before comb followed work load and stay unfollowed", async () => {
  const { id } = await card({ result: null });
  const file = join(home, "queue", id, "item.md");
  const old = (await readFile(file, "utf-8")).replace(/^(result|resultBy|landed|verified|dropped|claim|check|due|outcome|moved|told): .*\n/gm, "").replace("status: open", "status: approved");
  await writeFile(file, old);
  expect(parseItem(old).moved).toBeNull();
  await follow(500);
  expect(sent).toEqual([]);
  expect(await readFile(file, "utf-8")).toBe(old);
});

test("the answer tells the agent how to close the card; links and refs name the same PR", async () => {
  const q = await card();
  expect(answerMessage(q, "go", null)).toContain(`Record the result on ${q.id} with queue_update`);
  expect(answerMessage(q, "no", null)).not.toContain("queue_update");
  expect(answerMessage({ ...q, kind: "decision" }, "go", null)).not.toContain("queue_update");
  expect(q.result).toBe("o/shop#6");
  expect(pullUrl(q)).toBe("https://github.com/o/shop/pull/6");
  expect(pullRef("see shop #6")).toBeNull();
});
