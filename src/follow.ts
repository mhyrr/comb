/**
 * Follows approved work to an outcome. Once an hour the page server reads the
 * cards Greg said go to, asks GitHub about their PRs, and wakes Maya once per
 * event: a PR merged, a PR closed unmerged, nothing moved for two days, merged
 * work nobody checked, or a card's own check fell due. It reads GitHub with an
 * argv array, never a shell string, and it never merges. When GitHub does not
 * answer, comb does not guess what the PR did.
 */
import { runProcess, type Run } from "./claude";
import { land, readPull, type PullState } from "./merge";
import { isUnfinished, listItems, newsClears, patchItem, pullRef, type QueueItem } from "./queue";
import { isReady } from "./ready";

export const SILENT_AFTER_MS = 48 * 3600_000;
export const FOLLOW_EVERY_MS = 60 * 60_000;

/** How long a press on Merge may take before the sweep reads the PR and settles it. */
export const PRESS_MAX_MS = 10 * 60_000;

export type FollowEvent = "merged" | "closed" | "changed" | "refused" | "silent" | "unchecked" | "due";
export type FollowLine = { id: string; title: string; event: FollowEvent; text: string; result: string | null };
export type FollowReport = { dryRun: boolean; followed: number; events: FollowLine[]; failed: string[]; outcome: string };

export type FollowOpts = {
  home?: string;
  gh: string | null;
  run?: Run;
  notify?: (message: string) => Promise<unknown>;
  now?: Date;
  dryRun?: boolean;
  /** How long one gh call may take. */
  timeoutMs?: number;
};

/** In `told`: his press was his go on an unanswered card, and nobody has passed that to the filer. */
const OWES_GO = "owes-go";
const wasTold = (q: QueueItem, e: FollowEvent | typeof OWES_GO) => (q.told ?? "").split(" ").includes(e);
const localDay = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

/** What Maya should hear about this card now, if anything new. */
function eventOf(q: QueueItem, pull: PullState | null | undefined, now: Date): { event: FollowEvent; text: string } | null {
  if (q.due && !q.outcome && q.due <= localDay(now) && q.moved && q.status !== "open" && q.status !== "declined" && !q.dropped && !wasTold(q, "due")) {
    return { event: "due", text: `its check is due. Claim: ${q.claim}. Check: ${q.check}. Run it and record the outcome with queue_update.` };
  }
  const changed = !q.ready && q.readySha && !q.landed && pull?.state !== "CLOSED";
  if (changed && !wasTold(q, "changed") && (q.status === "open" || isUnfinished(q))) {
    return { event: "changed", text: `${q.result} changed after it was checked (new commits, or another base branch), so its Merge button is gone. Have an agent that did not build it check it as it is now, then record ready again.` };
  }
  if (q.status === "open" && pull?.state === "CLOSED" && !wasTold(q, "closed")) {
    return { event: "closed", text: `${q.result} was closed without merging, and its card still waits on Greg. Withdraw the card, or record the PR that replaced it.` };
  }
  if (q.pressed && pull === null && !wasTold(q, "silent") && now.getTime() - Date.parse(q.pressed.split(" ")[0]!) >= PRESS_MAX_MS) {
    return { event: "silent", text: `Greg pressed Merge on ${q.result}, and GitHub has not been able to show since whether it merged. Look at the PR.` };
  }
  if (q.mergeError && q.ready && !wasTold(q, "refused")) return { event: "refused", text: `Greg pressed Merge on ${q.result}, and it did not merge: ${q.mergeError}. Clear the cause; if the commit changes, have it checked again.` };
  if (q.status === "open" && q.moved && pull === null && !wasTold(q, "silent") && now.getTime() - Date.parse(q.moved) >= SILENT_AFTER_MS) {
    return { event: "silent", text: `GitHub could not show ${q.result}, and its card has waited on Greg for two days. Check that it is the right PR.` };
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
  if (q.pressed || isReady(q)) return null; // it waits on Greg, not on an agent
  if (!still || wasTold(q, "silent")) return null;
  return { event: "silent", text: !q.result ? "approved, but no result has been recorded for two days."
    : pull === null ? `nothing new on this card for two days, and GitHub could not show ${q.result} just now. Check that it is the right PR.`
    : `nothing new on this card for two days. ${q.result} is not finished.` };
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
      pulls.set(pr.ref, await readPull(o.gh, pr.repo, pr.number, run, o.timeoutMs));
    } catch (err) {
      pulls.set(pr.ref, null);
      report.failed.push(`${pr.ref}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  for (const seen of cards) {
    const pull = seen.result ? pulls.get(seen.result) : undefined;
    let q = seen;
    const pressing = seen.pressed && now.getTime() - Date.parse(seen.pressed.split(" ")[0]!) < PRESS_MAX_MS; // the page is still on it
    if (pull?.state === "MERGED" && !seen.landed && !pressing) {
      const settle = (c: QueueItem) => {
        if (c.result !== seen.result || c.landed) return; // someone recorded a new result meanwhile
        const owes = c.pressed && c.status === "open";
        land(c, pull, now); // his press, if there was one, is his answer; else the card leaves
        if (owes) c.told = [c.told, OWES_GO].filter(Boolean).join(" ");
        if (c.status === "open") {
          c.status = "withdrawn";
          c.withdrawn = now.toISOString();
          c.withdrawnBy = "sweep";
          c.withdrawnWhy = `${c.result} merged on GitHub`;
        }
      };
      if (dryRun) settle((q = { ...seen }));
      else q = await patchItem(seen.id, settle, o.home);
    }
    if (pull?.state === "OPEN" && wasTold(q, "closed")) {
      const reopen = (c: QueueItem) => { if (c.result === seen.result) { c.told = newsClears(c.told); c.moved = now.toISOString(); } };
      if (dryRun) reopen((q = { ...q }));
      else q = await patchItem(seen.id, reopen, o.home);
    }
    if (pull && pull.state !== "MERGED" && (q.pressed || q.ready)) {
      const check = (c: QueueItem) => {
        if (c.result !== seen.result || c.readySha !== seen.readySha) return;
        if (c.pressed && now.getTime() - Date.parse(c.pressed.split(" ")[0]!) >= PRESS_MAX_MS) {
          c.pressed = null;
          c.mergeError = "ten minutes after the press, GitHub still shows the PR open. comb did not try again";
          c.told = newsClears(c.told);
        }
        if (c.pressed) return; // still merging: leave it alone
        if (pull.state === "CLOSED") c.ready = c.readySha = c.readyInto = c.deploys = c.mergeError = null;
        else if (pull.head !== c.readySha || pull.base !== c.readyInto) c.ready = null; // readySha stays, so eventOf can tell Maya
      };
      if (dryRun) check((q = { ...q }));
      else q = await patchItem(seen.id, check, o.home);
    }
    const e = eventOf(q, pull, now);
    // The page tells the filer after a press it saw end. This press ended unseen, so Maya passes it on.
    if (e?.event === "merged" && wasTold(q, OWES_GO)) e.text += ` Greg's press was also his go on this card, and ${q.from} has not heard it: ${q.action}`;
    if (e) report.events.push({ id: q.id, title: q.title, result: q.result, ...e });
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
    await patchItem(e.id, (c) => {
      if (e.event !== "due" && c.result !== e.result) return; // a new result came while the message was on its way
      c.told = [...new Set([...(c.told ?? "").split(" ").filter(Boolean), e.event])].join(" ");
    }, o.home);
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
