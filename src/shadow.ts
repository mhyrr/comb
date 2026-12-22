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
  filing?: { at: string; by: string; would: "act" | "ask"; what: What; why: string };
  /** Whether Greg was working in the card's project in the 48 hours before it was filed (score.ts). */
  gregIn?: { in: boolean; minutes: number; commits: number };
  verdicts: { at: string; by: string; commit: string; would: "land" | "hold"; why: string }[];
  /** Commits Greg refused to merge after a check said land. */
  refused: { at: string; commit: string }[];
  /** Set by Greg's answer: whether it was a Go with no note. sendBack reuses the card's note, so it is kept here. */
  plainGo?: boolean;
  /** The commit of the branch that merged, the merge itself, and the branch it went into. */
  landing?: { at: string; head: string; merge: string; into: string | null };
  /** Seven days after the merge: whether it is still in. */
  stood?: { at: string; ok: boolean };
};

const pathOf = (id: string, home?: string) => join(getCombPaths(home).queueDir, id, "shadow.json");

export function readShadow(id: string, home?: string): Shadow | null {
  const path = pathOf(id, home);
  if (!existsSync(path)) return null;
  return { verdicts: [], refused: [], ...(JSON.parse(readFileSync(path, "utf-8")) as Partial<Shadow>) };
}

/** Read, change, write, with no await in between. */
export function patchShadow(id: string, change: (s: Shadow) => void, home?: string): Shadow {
  const s = readShadow(id, home) ?? { verdicts: [], refused: [] };
  change(s);
  const path = pathOf(id, home);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  renameSync(tmp, path);
  return s;
}

/** For Greg's own answers: a record that cannot be written is logged, and never stops him. */
export function noteShadow(id: string, change: (s: Shadow) => void, home?: string): void {
  try {
    if (readShadow(id, home)) patchShadow(id, change, home);
  } catch (err) {
    console.error(`comb: the shadow record of ${id} was not updated:`, err);
  }
}

export type Filing = { would: "act" | "ask"; what: What; why: string };

/** Checks a filing record before its card is written, so a bad one files nothing. */
export function checkFiling(f: { would?: string | null; what?: string | null; why?: string | null }): Filing | null {
  if (!f.would && !f.what && !f.why) return null;
  const why = (f.why ?? "").replace(/\s+/g, " ").trim().slice(0, 300);
  if ((f.would !== "act" && f.would !== "ask") || !(WHATS as readonly string[]).includes(f.what ?? "") || !why) {
    throw new UsageError(`would, what and would_why go together: act or ask; ${WHATS.join(", ")}; and the reason in one line.`);
  }
  return { would: f.would, what: f.what as What, why };
}

export function recordFiling(id: string, f: Filing, by: string, home: string | undefined, now: Date): void {
  patchShadow(id, (s) => {
    if (s.filing) throw new UsageError("This card already has its filing record.");
    s.filing = { at: now.toISOString(), by, ...f };
  }, home);
}

/** Whether `now` is inside the shadow weeks of config.json (`shadow: { from, to }`, days, both included). */
export function inShadow(config: Pick<CombConfig, "shadow">, now = new Date()): boolean {
  if (!config.shadow) return false;
  const day = localDay(now);
  return config.shadow.from <= day && day <= config.shadow.to;
}

export const localDay = (d: Date): string => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
