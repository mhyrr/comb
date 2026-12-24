/**
 * Shadow records (D36): what an agent would have done without Greg, written
 * down before he acts, so `comb score` can compare the two. Nothing here acts.
 *
 * A record lives in its own file beside the card, `shadow.json`, never in
 * item.md. The page reads only item.md, so no record reaches Greg's browser.
 * A record is written once: a filing record with the card, a verdict before
 * the PR lands. Neither can be changed later.
 */
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { CombConfig } from "./config";
import { UsageError } from "./errors";
import { getCombPaths } from "./paths";

export const WHATS = ["fix", "check", "other"] as const;
export type What = (typeof WHATS)[number];

export type Shadow = {
  /** `day` is the local day it was written, so a score does not depend on the time zone it is run in. */
  filing?: { at: string; day: string; by: string; would: "act" | "ask"; what: What; why: string; direction?: string };
  /** Whether Greg was working in the card's project in the 48 hours before it was filed (score.ts). */
  gregIn?: { in: boolean; minutes: number; commits: number };
  verdicts: { at: string; day: string; by: string; pr: string; commit: string; would: "land" | "hold"; why: string }[];
  /** What `comb land` said of a commit (land.ts): the software checks that failed, or none. */
  software: { at: string; commit: string; failed: string[] }[];
  /** Commits Greg refused to merge after a check said land. */
  refused: { at: string; commit: string }[];
  /** When a result landed that the card has since replaced with another; the earliest. */
  landedBefore?: string;
  /** Set by Greg's answer: whether it was a Go with no note. sendBack reuses the card's note, so it is kept here. */
  plainGo?: boolean;
  /**
   * One per PR that merged (a card can get a second PR): the branch's commit, the merge itself, the branch
   * it went into, and, seven days later, whether it is still in.
   */
  landings: { pr: string; at: string; head: string; merge: string; into: string | null; stood?: boolean }[];
};

const empty = (): Shadow => ({ verdicts: [], software: [], refused: [], landings: [] });
const pathOf = (id: string, home?: string) => join(getCombPaths(home).queueDir, id, "shadow.json");

export function readShadow(id: string, home?: string): Shadow | null {
  const path = pathOf(id, home);
  if (!existsSync(path)) return null;
  try {
    return { ...empty(), ...(JSON.parse(readFileSync(path, "utf-8")) as Partial<Shadow>) };
  } catch {
    throw new Error(`The shadow record of ${id} cannot be read.`); // not the parser's words: they quote the file
  }
}

/** Read, change, write, with no await in between. */
export function patchShadow(id: string, change: (s: Shadow) => void, home?: string): Shadow {
  const s = readShadow(id, home) ?? empty();
  change(s);
  const path = pathOf(id, home);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  renameSync(tmp, path);
  return s;
}

/** For Greg's answers and for checks: a record that cannot be written is logged, and stops neither. Without `create`, only a card that has a record gets one. */
export function noteShadow(id: string, change: (s: Shadow) => void, home?: string, create = false): void {
  try {
    if (create || readShadow(id, home)) patchShadow(id, change, home);
  } catch (err) {
    console.error(`comb: the shadow record of ${id} was not updated:`, err);
  }
}

/** `direction`: with act, what Greg lately said, approved or built that this serves (D39): "said 2026-12-22: …". */
export type Filing = { would: "act" | "ask"; what: What; why: string; direction?: string };

/** How far back a direction may reach. Older than that, it may be what he wanted then, which is what a ticket already says. */
export const DIRECTION_DAYS = 14;
const DIRECTION_HOW =
  `With would act, give would_from: what Greg said, approved or built in the last ${DIRECTION_DAYS} days that this work finishes or protects, ` +
  'as "said YYYY-MM-DD: <his words>", "approved YYYY-MM-DD: <queue item id>" or "built YYYY-MM-DD: <commit or PR>". ' +
  "A ticket alone does not count. If you have nothing to point to, record ask.";

/** Checks the shape and the day of a direction. Whether it truly points at this work is for a person to read. */
export function checkDirection(v: string | null | undefined, now: Date): { kind: "said" | "approved" | "built"; ref: string; text: string } {
  const text = (v ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  const m = text.match(/^(said|approved|built) (\d{4}-\d{2}-\d{2}): (.+)$/);
  if (!m || !isDay(m[2]!) || /^\W*([\w-]+ )?[A-Z]+-\d+\W*$/i.test(m[3]!)) throw new UsageError(DIRECTION_HOW);
  const oldest = new Date(now);
  oldest.setDate(oldest.getDate() - DIRECTION_DAYS);
  if (m[2]! < localDay(oldest) || m[2]! > localDay(now)) throw new UsageError(`${m[2]} is not in the last ${DIRECTION_DAYS} days. ${DIRECTION_HOW}`);
  return { kind: m[1] as "said" | "approved" | "built", ref: m[3]!, text };
}

/** Checks a filing record before its card is written, so a bad one files nothing. */
export function checkFiling(f: { would?: string | null; what?: string | null; why?: string | null; direction?: string | null }, now: Date): Filing | null {
  if (!f.would && !f.what && !f.why && !f.direction) return null;
  const why = (f.why ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if ((f.would !== "act" && f.would !== "ask") || !(WHATS as readonly string[]).includes(f.what ?? "") || !why) {
    throw new UsageError(`would, what and would_why go together: act or ask; ${WHATS.join(", ")}; and the reason in one line.`);
  }
  if (f.would === "ask" && f.direction) throw new UsageError("would_from goes only with would act.");
  return { would: f.would, what: f.what as What, why, ...(f.would === "act" ? { direction: checkDirection(f.direction, now).text } : {}) };
}

export function recordFiling(id: string, f: Filing, by: string, home: string | undefined, now: Date): void {
  patchShadow(id, (s) => {
    if (s.filing) throw new UsageError("This card already has its filing record.");
    s.filing = { at: now.toISOString(), day: localDay(now), by, ...f };
  }, home);
}

/** Whether `now` is inside the shadow weeks of config.json (`shadow: { from, to }`, days, both included). */
export function inShadow(config: Pick<CombConfig, "shadow">, now = new Date()): boolean {
  if (!config.shadow) return false;
  const day = localDay(now);
  return config.shadow.from <= day && day <= config.shadow.to;
}

export const isDay = (s: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s)) && new Date(s).toISOString().startsWith(s);
export const localDay = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
