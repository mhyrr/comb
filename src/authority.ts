/**
 * The authority table (D37): what may happen without Greg, one row per act
 * and set of projects, in `authority` in ~/.comb/config.json. Every doubt
 * means ask: no row, two rows, an expired one, a pause, a value it does not
 * know, a file that will not parse. Software reads it when it acts, not when
 * it plans. Nothing acts on it yet.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { configPath } from "./config";
import { UsageError } from "./errors";
import { resolveCombHome } from "./paths";
import { isDay, localDay } from "./shadow";

export const ACTS = ["start", "land"] as const;
export type Act = (typeof ACTS)[number];
/** The longest a row in `auto` may still have to run. Then it is Greg's to renew. */
export const AUTO_MAX_DAYS = 14;

type Common = { projects: string[]; mode: "ask" | "shadow" | "auto"; perNight: number; expires: string };
export type StartRow = Common & { act: "start" };
export type LandRow = Common & {
  act: "land";
  /** Added and removed lines together. */
  maxLines: number;
  /** The command that must pass in a clean copy of the PR merged with its base. */
  check: string;
  /** Paths no change may touch, as globs. `[]` says none, on purpose. */
  never: string[];
};
export type Row = StartRow | LandRow;
export type Standing<R> = { mode: "ask"; why: string } | { mode: "shadow" | "auto"; row: R };

const count = (v: unknown, min: number): v is number => typeof v === "number" && Number.isInteger(v) && v >= min;
const texts = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === "string" && x.trim());

/** What is wrong with a row, or null. A key it does not know counts: it can be a limit someone meant, misspelled. */
function flaw(r: Record<string, unknown>): string | null {
  const known = ["act", "projects", "mode", "perNight", "expires", ...(r.act === "land" ? ["maxLines", "check", "never"] : [])];
  const odd = Object.keys(r).find((k) => !known.includes(k));
  if (odd) return `it has "${odd}", which comb does not know`;
  if (!texts(r.projects) || !r.projects.length) return "projects must name at least one project";
  if (r.mode !== "ask" && r.mode !== "shadow" && r.mode !== "auto") return "mode must be ask, shadow or auto";
  if (!count(r.perNight, 1)) return "perNight must be 1 or more";
  if (typeof r.expires !== "string" || !isDay(r.expires)) return "expires must be a day, YYYY-MM-DD";
  if (r.act !== "land") return null;
  if (!count(r.maxLines, 1)) return "maxLines must be 1 or more";
  if (typeof r.check !== "string" || !r.check.trim()) return "check must be a command";
  if (!texts(r.never)) return "never must be a list of paths; [] says none";
  return null;
}

const pausePath = (home: string) => join(home, "paused");

/** Whether `act` in `project` may happen without Greg, right now. */
export function authorityFor<A extends Act>(act: A, project: string | null, home = resolveCombHome(), now = new Date()): Standing<Extract<Row, { act: A }>> {
  const ask = (why: string) => ({ mode: "ask" as const, why });
  if (existsSync(pausePath(home))) return ask(`everything is paused (${pausePath(home)})`);
  let table: unknown;
  try {
    table = (JSON.parse(readFileSync(configPath(home), "utf-8")) as { authority?: unknown } | null)?.authority;
  } catch (err) {
    return ask((err as NodeJS.ErrnoException)?.code === "ENOENT" ? "there is no config.json" : "config.json cannot be read");
  }
  if (table === undefined) return ask("config.json has no authority table");
  if (!Array.isArray(table)) return ask("authority in config.json is not a list");
  if (!project) return ask("the project is not known");
  const rows = table.filter((r): r is Record<string, unknown> => !!r && typeof r === "object" && !Array.isArray(r));
  // A row whose act or projects cannot be read could be about this one, and could be a limit.
  if (rows.length < table.length || rows.some((r) => !(ACTS as readonly unknown[]).includes(r.act) || !texts(r.projects))) return ask("a row of the table cannot be read");
  const mine = rows.filter((r) => r.act === act && (r.projects as string[]).includes(project));
  if (!mine.length) return ask(`no row lets anyone ${act} in ${project}`);
  if (mine.length > 1) return ask(`more than one row covers ${act} in ${project}`);
  const bad = flaw(mine[0]!);
  if (bad) return ask(`the row for ${act} in ${project} is wrong: ${bad}`);
  const row = mine[0] as unknown as Extract<Row, { act: A }>;
  if (row.mode === "ask") return ask(`the row for ${act} in ${project} says ask`);
  if (row.expires < localDay(now)) return ask(`the row for ${act} in ${project} expired on ${row.expires}`);
  const furthest = localDay(new Date(now.getFullYear(), now.getMonth(), now.getDate() + AUTO_MAX_DAYS));
  if (row.mode === "auto" && row.expires > furthest) return ask(`the row for ${act} in ${project} runs for more than ${AUTO_MAX_DAYS} days`);
  return { mode: row.mode, row };
}

/** Anyone may pause everything, at once. Only Greg undoes it, by removing the file. */
export function pause(why: string, by: string, home = resolveCombHome(), now = new Date()): string {
  const reason = why.replace(/\s+/g, " ").trim();
  if (!reason) throw new UsageError("Say why, in one line.");
  if (!existsSync(home)) throw new UsageError(`There is no ${home}. Run: comb init`);
  writeFileSync(pausePath(home), `${now.toISOString()} ${by}: ${reason}\n`, { flag: "a" });
  return pausePath(home);
}
