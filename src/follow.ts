/**
 * Follows approved work to an outcome. Once an hour the page server reads the
 * cards Greg said go to, asks GitHub about their PRs, and wakes Maya once per
 * event: a PR merged, a PR closed unmerged, nothing moved for two days, merged
 * work nobody checked, or a card's own check fell due. It reads GitHub with an
 * argv array, never a shell string, and it never merges. A PR that GitHub
 * could not report on changes nothing on its card.
 */
import { runProcess, type Run } from "./claude";
import { plainEnv } from "./github";
import { isUnfinished, listItems, patchItem, pullRef, type QueueItem } from "./queue";

export const SILENT_AFTER_MS = 48 * 3600_000;
export const FOLLOW_EVERY_MS = 60 * 60_000;

type PullState = { state: "OPEN" | "CLOSED" | "MERGED"; mergedAt: string | null; sha: string | null };
export type FollowEvent = "merged" | "closed" | "silent" | "unchecked" | "due";
export type FollowLine = { id: string; title: string; event: FollowEvent; text: string };
export type FollowReport = { dryRun: boolean; followed: number; events: FollowLine[]; failed: string[]; outcome: string };

export type FollowOpts = {
  home?: string;
  gh: string | null;
  run?: Run;
  notify?: (message: string) => Promise<unknown>;
  now?: Date;
  dryRun?: boolean;
};

async function readPull(gh: string, repo: string, number: number, run: Run): Promise<PullState> {
  const res = await run([gh, "pr", "view", String(number), "-R", repo, "--json", "state,mergedAt,mergeCommit"], { cwd: process.cwd(), env: plainEnv() });
  if (res.code !== 0) throw new Error(res.stderr.trim().split("\n")[0] || `gh exited ${res.code}`);
  const p = JSON.parse(res.stdout) as { state?: string; mergedAt?: string | null; mergeCommit?: { oid?: string } | null };
  if (p.state !== "OPEN" && p.state !== "CLOSED" && p.state !== "MERGED") throw new Error(`unknown PR state ${String(p.state)}`);
  return { state: p.state, mergedAt: p.mergedAt ?? null, sha: p.mergeCommit?.oid ?? null };
}

const wasTold = (q: QueueItem, e: FollowEvent) => (q.told ?? "").split(" ").includes(e);
const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** What Maya should hear about this card now, if anything new. */
function eventOf(q: QueueItem, pull: PullState | null, now: Date): { event: FollowEvent; text: string } | null {
  if (q.due && !q.outcome && q.due <= localDay(now) && (q.status === "approved" || q.status === "redirected") && !q.dropped && !wasTold(q, "due")) {
    return { event: "due", text: `its check is due. Claim: ${q.claim}. Check: ${q.check}. Run it and record the outcome with queue_update.` };
  }
  if (!isUnfinished(q)) return null;
  const still = now.getTime() - Date.parse(q.moved!) >= SILENT_AFTER_MS;
  if (q.landed) {
    if (!wasTold(q, "merged")) return { event: "merged", text: `${q.result} merged. Install it if it needs that, then have an agent that did not build it check it.` };
    return still && !wasTold(q, "unchecked") ? { event: "unchecked", text: `${q.result} merged two days ago or more, and nobody has recorded a check.` } : null;
  }
  if (pull?.state === "CLOSED") {
    return wasTold(q, "closed") ? null : { event: "closed", text: `${q.result} was closed without merging. Find out where the work went, then record a new result or drop it.` };
  }
  if (!still || wasTold(q, "silent")) return null;
  return { event: "silent", text: q.result ? `${q.result} has not moved for two days.` : "approved, but no result has been recorded for two days." };
}

export async function runFollow(o: FollowOpts): Promise<FollowReport> {
  const now = o.now ?? new Date();
  const run = o.run ?? runProcess;
  const dryRun = o.dryRun ?? false;
  const cards = (await listItems(o.home, Infinity)).filter((q) => isUnfinished(q) || (q.status === "open" && q.result && pullRef(q.result)) || (q.due && !q.outcome));
  const report: FollowReport = { dryRun, followed: cards.length, events: [], failed: [], outcome: "nothing new" };

  const pulls = new Map<string, PullState | null>();
  for (const q of cards) {
    const pr = q.result && !q.landed ? pullRef(q.result) : null;
    if (!pr || pulls.has(pr.ref)) continue;
    try {
      if (!o.gh) throw new Error("gh is not installed");
      pulls.set(pr.ref, await readPull(o.gh, pr.repo, pr.number, run));
    } catch (err) {
      pulls.set(pr.ref, null);
      report.failed.push(`${pr.ref}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const seen of cards) {
    const pull = seen.result ? pulls.get(seen.result) : undefined;
    if (pull === null) continue; // GitHub did not answer for this one: change nothing, try next hour
    let q = seen;
    if (pull?.state === "MERGED" && !seen.landed) {
      const land = (c: QueueItem) => {
        if (c.result !== seen.result || c.landed) return; // someone recorded a new result meanwhile
        c.landed = `${pull.mergedAt ?? now.toISOString()} ${pull.sha ?? "unknown"}`;
        c.moved = now.toISOString();
        c.told = null;
        if (c.status === "open") {
          c.status = "withdrawn";
          c.withdrawn = now.toISOString();
          c.withdrawnBy = "sweep";
          c.withdrawnWhy = `${c.result} merged on GitHub`;
        }
      };
      if (dryRun) land((q = { ...seen }));
      else q = await patchItem(seen.id, land, o.home);
    }
    const e = eventOf(q, pull ?? null, now);
    if (e) report.events.push({ id: q.id, title: q.title, ...e });
  }

  if (!report.events.length) return report;
  if (dryRun || !o.notify) {
    report.outcome = dryRun ? "would tell maya" : "not told maya: no delivery";
    return report;
  }
  const message = ["Approved work that needs a next step (from comb's hourly follow-up):", ...report.events.map((e) => `- "${e.title}" (${e.id}): ${e.text}`)].join("\n");
  try {
    await o.notify(message);
  } catch (err) {
    report.outcome = `not told maya: ${err instanceof Error ? err.message : String(err)}`; // told is not recorded, so the next hour tries again
    return report;
  }
  for (const e of report.events) {
    await patchItem(e.id, (c) => { c.told = [...new Set([...(c.told ?? "").split(" ").filter(Boolean), e.event])].join(" "); }, o.home);
  }
  report.outcome = "told maya";
  return report;
}

export function formatFollow(r: FollowReport): string {
  return [
    `Approved work${r.dryRun ? " (dry run: nothing written or sent)" : ""}: ${r.followed} followed; ${r.outcome}.`,
    ...r.events.map((e) => `  ${e.event}: ${e.title}: ${e.text}`),
    ...r.failed.map((f) => `  could not read ${f}`),
  ].join("\n");
}
