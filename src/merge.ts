/**
 * Greg's press on Merge (D35). Only the page calls this: no comb-mcp tool and
 * no command does, so no agent has a merge to call. The press is written to
 * the card first, then GitHub merges exactly the commit the card showed, then
 * the result is written. A merge whose end comb did not see is never tried
 * again: the hourly follow-up (follow.ts) reads what GitHub did.
 */
import { runProcess, type Run } from "./claude";
import { UsageError } from "./errors";
import { ciOf, GH_TIMEOUT_MS, plainEnv, readinessOf, withTimeout } from "./github";
import { newsClears, patchItem, pullRef, type QueueItem } from "./queue";
import { isReady } from "./ready";

export type PullState = {
  state: "OPEN" | "CLOSED" | "MERGED";
  head: string | null;
  /** The branch it merges into. */
  base: string | null;
  mergedAt: string | null;
  sha: string | null;
  draft: boolean;
  /** From another repo than the one it merges into; true when GitHub does not say. */
  fork: boolean;
  /** Why GitHub would not merge it now; null when nothing stands in the way. */
  blocked: string | null;
  /** Whether waiting may clear `blocked`, so no agent has to act on it. */
  wait: boolean;
};

const FIELDS = "state,mergedAt,mergeCommit,headRefOid,baseRefName,isDraft,isCrossRepository,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup";
const BLOCKED = {
  failing: "a check failed",
  conflicts: "the branch conflicts with its base",
  running: "a check is still running",
  review: "GitHub wants a review first",
  unknown: "GitHub has not worked out yet whether it can merge. Try again in a minute",
} as const;

export async function readPull(gh: string, repo: string, number: number, run: Run, ms = GH_TIMEOUT_MS): Promise<PullState> {
  const res = await withTimeout(run([gh, "pr", "view", String(number), "-R", repo, "--json", FIELDS], { cwd: process.cwd(), env: plainEnv() }), ms, `gh timed out after ${ms / 1000}s`);
  if (res.code !== 0) throw new Error(firstLine(res.stderr) || `gh exited ${res.code}`);
  const p = JSON.parse(res.stdout) as {
    state?: string; mergedAt?: string | null; mergeCommit?: { oid?: string } | null; headRefOid?: string; baseRefName?: string; isDraft?: boolean; isCrossRepository?: boolean;
    mergeable?: string; mergeStateStatus?: string; reviewDecision?: string | null; statusCheckRollup?: unknown;
  };
  if (p.state !== "OPEN" && p.state !== "CLOSED" && p.state !== "MERGED") throw new Error(`unknown PR state ${String(p.state)}`);
  // GitHub calls a draft BLOCKED or DRAFT. Agents open drafts, and the press takes the draft mark off first.
  const mergeState = p.isDraft && (p.mergeStateStatus === "BLOCKED" || p.mergeStateStatus === "DRAFT") ? "CLEAN" : p.mergeStateStatus ?? "UNKNOWN";
  const r = readinessOf({ ci: ciOf(p.statusCheckRollup), mergeable: p.mergeable ?? "UNKNOWN", mergeState, review: p.reviewDecision || null });
  return {
    state: p.state, head: p.headRefOid ?? null, base: p.baseRefName ?? null, mergedAt: p.mergedAt ?? null, sha: p.mergeCommit?.oid ?? null,
    draft: !!p.isDraft, fork: p.isCrossRepository !== false, blocked: r === "ready" ? null : BLOCKED[r], wait: r === "running" || r === "unknown",
  };
}

/** Writes on the card that its PR merged. A press on a card he had not answered is his answer. */
export function land(q: QueueItem, pull: PullState, now: Date): void {
  q.landed = `${pull.mergedAt ?? now.toISOString()} ${pull.sha ?? "unknown"}`;
  q.moved = now.toISOString();
  q.told = newsClears(q.told);
  if (q.pressed && q.status === "open") { q.status = "approved"; q.answered = q.pressed.split(" ")[0]!; }
  q.pressed = q.mergeError = null;
}

export type MergeResult = { item: QueueItem; outcome: "merged" | "refused" | "unknown"; notice: string | null };
export type MergeOpts = { home?: string; gh: string | null; run?: Run; now?: Date; timeoutMs?: number };

export async function pressMerge(id: string, shown: { sha: string; into: string }, o: MergeOpts): Promise<MergeResult> {
  const { sha } = shown;
  const now = o.now ?? new Date();
  const run = o.run ?? runProcess;
  const ms = o.timeoutMs ?? GH_TIMEOUT_MS;
  // Checked and written with no await in between, so two clicks merge once.
  const card = await patchItem(id, (q) => {
    if (q.pressed) throw new UsageError("It is already merging.");
    if (q.landed) throw new UsageError("It already merged.");
    if (!isReady(q) || !pullRef(q.result ?? "")) throw new UsageError("This card has no checked PR to merge.");
    if (q.readySha !== sha || q.readyInto !== shown.into) throw new UsageError("The card changed since the page showed it. Look at it again.");
    q.pressed = `${now.toISOString()} ${sha}`;
    q.mergeError = null;
    q.moved = now.toISOString();
    q.told = newsClears(q.told);
  }, o.home);
  const pr = pullRef(card.result!)!;
  const mine = (q: QueueItem) => q.pressed === card.pressed;

  /** `then`: what follows. "press" he can press again; "wait" the same, and no agent need act; "check" it needs a new check; "over" the PR is closed. */
  const refuse = async (why: string, then: "press" | "wait" | "check" | "over" = "press"): Promise<MergeResult> => {
    const item = await patchItem(id, (q) => {
      if (!mine(q)) return;
      q.pressed = null;
      q.mergeError = why;
      if (then === "wait") q.told = [...(q.told ?? "").split(" ").filter(Boolean), "refused"].join(" ");
      if (then === "check") q.ready = null; // readySha stays, so the follow-up can say what changed
      if (then === "over") q.ready = q.readySha = q.readyInto = q.deploys = q.mergeError = null;
    }, o.home);
    return { item, outcome: "refused", notice: `Not merged: ${why}.` };
  };
  const landed = async (pull: PullState): Promise<MergeResult> =>
    ({ item: await patchItem(id, (q) => { if (!q.landed && q.result === pr.ref) land(q, pull, now); }, o.home), outcome: "merged", notice: `Merged ${pr.ref}.` });
  const unknown = (why: string): MergeResult =>
    ({ item: card, outcome: "unknown", notice: `comb could not see whether ${pr.ref} merged (${why}). It will not try again; it reads the PR within the hour.` });

  if (!o.gh) return refuse("gh is not installed");
  let pull: PullState;
  try {
    pull = await readPull(o.gh, pr.repo, pr.number, run, ms);
  } catch (err) {
    return refuse(`GitHub could not show ${pr.ref} (${text(err)})`);
  }
  if (pull.state === "MERGED") return landed(pull);
  if (pull.state === "CLOSED") return refuse(`${pr.ref} was closed`, "over");
  if (pull.head !== sha) return refuse(`${pr.ref} changed after it was checked`, "check");
  if (pull.base !== card.readyInto) return refuse(`${pr.ref} now merges into ${pull.base}, and it was checked against ${card.readyInto}`, "check");
  if (pull.blocked) return refuse(pull.blocked, pull.wait ? "wait" : "press");

  const gh = (args: string[]) => withTimeout(run([o.gh!, "pr", ...args, "-R", pr.repo], { cwd: process.cwd(), env: plainEnv() }), ms, `gh timed out after ${ms / 1000}s`);
  let failed: string | null = null;
  try {
    if (pull.draft) {
      const r = await gh(["ready", String(pr.number)]);
      if (r.code !== 0) return refuse(`GitHub would not take the draft mark off (${firstLine(r.stderr) || `gh exited ${r.code}`})`);
    }
    const r = await gh(["merge", String(pr.number), "--merge", "--match-head-commit", sha]);
    if (r.code !== 0) failed = firstLine(r.stderr) || firstLine(r.stdout) || `gh exited ${r.code}`;
  } catch (err) {
    return unknown(text(err)); // gh may still be running, so the PR may yet merge
  }
  try {
    const after = await readPull(o.gh, pr.repo, pr.number, run, ms);
    if (after.state === "MERGED") return landed(after);
    return failed ? refuse(failed) : unknown("GitHub still shows it open");
  } catch (err) {
    return unknown(failed ?? text(err));
  }
}

const firstLine = (s: string) => (s.trim().split("\n")[0] ?? "").trim().replace(/\.$/, "").slice(0, 200);
const text = (err: unknown) => firstLine(err instanceof Error ? err.message : String(err));
