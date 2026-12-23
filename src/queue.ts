/**
 * The queue: what waits on Greg (design §9). An agent files an item with
 * `queue_add`; Greg answers it on the page; the answer goes back to the agent
 * as a message, and into precedents/ with his reason.
 *
 * Each item is a folder Greg can read: ~/.comb/queue/<id>/item.md, a block of
 * `key: value` lines between --- fences, then the agent's case in Markdown.
 */
import { existsSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { UsageError } from "./errors";
import { isModel, MODELS, picksModel } from "./models";
import { isNoReason, reasonOf, type NoReason } from "./notnow";
import { isReady } from "./ready";
import type { MemoryWriter } from "./hive";
import { getCombPaths } from "./paths";
import { checkDirection, checkFiling, isDay, localDay as shadowDay, noteShadow, recordFiling } from "./shadow";

export const KINDS = ["proposal", "decision", "review", "blocker"] as const;
export type Kind = (typeof KINDS)[number];
export type Answer = "go" | "no" | "redirect";
export type Status = "open" | "approved" | "declined" | "redirected" | "withdrawn";
const STATUSES: readonly Status[] = ["open", "approved", "declined", "redirected", "withdrawn"];

export type QueueItem = {
  id: string;
  kind: Kind;
  /** The agent or session that filed it; Greg's answer goes back here. */
  from: string;
  title: string;
  /** What the agent does when Greg says go. One sentence. */
  action: string;
  /**
   * What "Not now" changes, when it changes something (a branch stays open, a
   * pick comes back tomorrow). One sentence. Null: the page says nothing
   * happens and the agent hears the reason (design doc 2026-11-17, decision 8a).
   */
  onNo: string | null;
  /** What a redirect is likely to be, when the filer can name it ("Say Redis and it ships Redis"). Null: the page's default line. */
  onRedirect: string | null;
  /**
   * What changes for Greg if he says go, from his side of the screen: what he
   * will see, do or stop doing (D31). Required on a proposal; null on items
   * filed before it existed, and optional on the other kinds.
   */
  changes: string | null;
  project: string | null;
  ticket: string | null;
  status: Status;
  created: string;
  answered: string | null;
  /** Greg's reason or redirection, if he gave one. */
  note: string | null;
  /** The reason he tapped on a Not now, if he tapped one (D38). */
  noWhy: NoReason | null;
  /**
   * The model for the work go starts (D25): the filer's pick while open,
   * Greg's pick once he says go. Null means config.json's defaultModel.
   */
  model: string | null;
  /** The filer's one-line reason for its model pick. */
  modelWhy: string | null;
  /**
   * Whether the precedent reached hive memory (D13): "queued <project> <when>",
   * or "not synced: <why>" for the page to flag. Null without hive.
   */
  hiveSync: string | null;
  /**
   * When the item left the queue without an answer from Greg (TK-008): the
   * sweep found the work done or taken, or an agent withdrew it. A withdrawn
   * item is never a precedent and never reaches hive.
   */
  withdrawn: string | null;
  /** Who withdrew it: "sweep", or the agent's name. */
  withdrawnBy: string | null;
  /** Why, in one line. */
  withdrawnWhy: string | null;
  /** What the work produced: a PR as `owner/repo#12`, else a commit or a report path. */
  result: string | null;
  /** Who recorded the result. That agent cannot also verify it. */
  resultBy: string | null;
  /** When the result's PR merged, and the commit: "<iso> <sha>". Written by the sweep (follow.ts). */
  landed: string | null;
  /** "<iso> <agent>: <the check that was run>", by an agent that did not record the result. */
  verified: string | null;
  /** "<iso> <agent>: <why it will not finish>". */
  dropped: string | null;
  /** What should be true later, how to test it, and the day to test it (YYYY-MM-DD). All three or none. */
  claim: string | null;
  check: string | null;
  due: string | null;
  /** "<iso> <agent>: <what the check showed>". */
  outcome: string | null;
  /** When the card last moved after its answer. Null on cards from before comb followed them, which stay unfollowed. */
  moved: string | null;
  /** "<iso> <agent>: <what it checked>", by an agent that did not record the result: the PR may merge at `readySha` (D35). */
  ready: string | null;
  /** The full commit that was checked. Merge takes this commit or nothing. */
  readySha: string | null;
  /** The branch it was checked against, and merges into. */
  readyInto: string | null;
  /** What the merge puts live, for people other than Greg. Null: nothing until someone installs it. */
  deploys: string | null;
  /** Greg's press on Merge, while its end is not known: "<iso> <sha>". */
  pressed: string | null;
  /** Why the last press did not merge. */
  mergeError: string | null;
  /** What the sweep already told Maya about this card (follow.ts), space separated. */
  told: string | null;
  /** The agent's case: why, its recommendation, the evidence. Markdown. */
  body: string;
};

const FIELDS = ["id", "kind", "from", "title", "action", "changes", "onNo", "onRedirect", "project", "ticket", "model", "modelWhy", "status", "created", "answered", "note", "noWhy", "hiveSync", "withdrawn", "withdrawnBy", "withdrawnWhy",
  "result", "resultBy", "landed", "verified", "dropped", "claim", "check", "due", "outcome", "ready", "readySha", "readyInto", "deploys", "pressed", "mergeError", "moved", "told"] as const;
export { picksModel };

/**
 * The model a go carries (D25): Greg's pick, else the filer's, else
 * config.json's default. Null for an answer that starts nothing.
 */
export function answerModel(item: QueueItem, answer: Answer, picked: string | null, defaultModel: string): string | null {
  if (answer !== "go" || !picksModel(item)) return null;
  return picked ?? item.model ?? defaultModel;
}
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim();

export function serializeItem(item: QueueItem): string {
  const head = FIELDS.map((k) => `${k}: ${oneLine(String(item[k] ?? ""))}`).join("\n");
  return `---\n${head}\n---\n\n${item.body.trim()}\n`;
}

export function parseItem(text: string): QueueItem {
  const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) throw new Error("queue item has no --- header");
  const f: Record<string, string> = {};
  for (const line of m[1]!.split("\n")) {
    const kv = line.match(/^(\w+):\s?(.*)$/);
    if (kv) f[kv[1]!] = kv[2]!.trim();
  }
  const orNull = (v: string | undefined) => (v ? v : null);
  return {
    id: f.id ?? "",
    kind: (KINDS as readonly string[]).includes(f.kind ?? "") ? (f.kind as Kind) : "proposal",
    from: f.from ?? "",
    title: f.title ?? "",
    action: f.action ?? "",
    changes: orNull(f.changes),
    onNo: orNull(f.onNo),
    onRedirect: orNull(f.onRedirect),
    project: orNull(f.project),
    ticket: orNull(f.ticket),
    model: orNull(f.model),
    modelWhy: orNull(f.modelWhy),
    status: (STATUSES as readonly string[]).includes(f.status ?? "") ? (f.status as Status) : "open",
    created: f.created ?? "",
    answered: orNull(f.answered),
    note: orNull(f.note),
    noWhy: isNoReason(f.noWhy) ? f.noWhy : null,
    hiveSync: orNull(f.hiveSync),
    withdrawn: orNull(f.withdrawn),
    withdrawnBy: orNull(f.withdrawnBy),
    withdrawnWhy: orNull(f.withdrawnWhy),
    result: orNull(f.result),
    resultBy: orNull(f.resultBy),
    landed: orNull(f.landed),
    verified: orNull(f.verified),
    dropped: orNull(f.dropped),
    claim: orNull(f.claim),
    check: orNull(f.check),
    due: orNull(f.due),
    outcome: orNull(f.outcome),
    ready: orNull(f.ready),
    readySha: orNull(f.readySha),
    readyInto: orNull(f.readyInto),
    deploys: orNull(f.deploys),
    pressed: orNull(f.pressed),
    mergeError: orNull(f.mergeError),
    moved: orNull(f.moved),
    told: orNull(f.told),
    body: m[2]!.trim(),
  };
}

function slug(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40).replace(/-+$/, "") || "item";
}

export type NewItem = {
  kind: string;
  from: string;
  title: string;
  action: string;
  body?: string;
  project?: string | null;
  ticket?: string | null;
  /** One of MODELS, for an item whose go starts work. */
  model?: string | null;
  modelWhy?: string | null;
  /** What "Not now" changes, if anything. One sentence. */
  onNo?: string | null;
  /** What a redirect is likely to say, if the filer can name it. One sentence. */
  onRedirect?: string | null;
  /** What changes for Greg on go, in plain words (D31). Required for a proposal. */
  changes?: string | null;
  /** The PR, commit or report this card is about, when the work already exists. */
  result?: string | null;
  /** What should be true later, how to test it, and when (YYYY-MM-DD). All three or none. */
  claim?: string | null;
  check?: string | null;
  due?: string | null;
  /** The shadow record (D36): what the filer would do without Greg. would, what and wouldWhy, or none; wouldFrom with act (D39). Never written to item.md. */
  would?: string | null;
  what?: string | null;
  wouldWhy?: string | null;
  wouldFrom?: string | null;
};

/** The refusal a proposal without `changes` gets (D31): what to write, with one good example. */
export const CHANGES_REQUIRED =
  "A proposal needs `changes`: what changes for Greg if he says go, from his side of the screen. " +
  "Say what he will see, do or stop doing differently, or \"nothing visible\" plus what changes underneath. " +
  "Not the implementation. E.g. \"The queue shows a 'What changes for you' line on every proposal.\"";

export async function addItem(n: NewItem, home?: string, now = new Date()): Promise<QueueItem> {
  if (!(KINDS as readonly string[]).includes(n.kind)) {
    throw new UsageError(`kind must be one of ${KINDS.join(", ")}`);
  }
  if (!oneLine(n.title)) throw new UsageError("Give the item a title: what Greg is saying yes or no to.");
  if (!oneLine(n.action)) throw new UsageError("Say what you will do when Greg says go.");
  const changes = n.changes ? oneLine(n.changes) || null : null;
  if (n.kind === "proposal" && !changes) throw new UsageError(CHANGES_REQUIRED);
  const model = n.model?.trim() || null;
  if (model && !isModel(model)) throw new UsageError(`model must be one of ${MODELS.join(", ")}`);
  if (model && (n.kind === "decision" || n.kind === "blocker")) {
    throw new UsageError(`A ${n.kind} starts no work, so it takes no model. Leave model off.`);
  }
  const bet = [n.claim, n.check, n.due].map((v) => (v ? oneLine(v) || null : null));
  if (bet.some(Boolean) && !bet.every(Boolean)) throw new UsageError("claim, check and due go together: what should be true, how to test it, and the day to test it.");
  if (bet[2] && !isDay(bet[2])) throw new UsageError("due must be a day, YYYY-MM-DD.");
  const filing = checkFiling({ would: n.would, what: n.what, why: n.wouldWhy, direction: n.wouldFrom }, now);
  if (filing?.direction) await approvedCard(filing.direction, now, home);
  const result = n.result ? normalResult(n.result) : null;
  if (result) await oneCard(result, null, home);
  const { queueDir } = getCombPaths(home);
  const stamp = now.toISOString().slice(0, 10);
  let id = `${stamp}-${slug(n.title)}`;
  for (let i = 2; existsSync(join(queueDir, id)); i++) id = `${stamp}-${slug(n.title)}-${i}`;
  const item: QueueItem = {
    id,
    kind: n.kind as Kind,
    from: n.from,
    title: oneLine(n.title),
    action: oneLine(n.action),
    changes,
    onNo: n.onNo ? oneLine(n.onNo) || null : null,
    onRedirect: n.onRedirect ? oneLine(n.onRedirect) || null : null,
    project: n.project?.trim() || null,
    ticket: n.ticket?.trim() || null,
    model,
    modelWhy: model ? (n.modelWhy ? oneLine(n.modelWhy) || null : null) : null,
    status: "open",
    created: now.toISOString(),
    answered: null,
    note: null,
    noWhy: null,
    hiveSync: null,
    withdrawn: null,
    withdrawnBy: null,
    withdrawnWhy: null,
    result,
    resultBy: result ? n.from : null,
    landed: null,
    verified: null,
    dropped: null,
    claim: bet[0]!,
    check: bet[1]!,
    due: bet[2]!,
    outcome: null,
    ready: null,
    readySha: null,
    readyInto: null,
    deploys: null,
    pressed: null,
    mergeError: null,
    moved: result ? now.toISOString() : null,
    told: null,
    body: n.body?.trim() ?? "",
  };
  await mkdir(join(queueDir, id, "evidence"), { recursive: true });
  if (filing) recordFiling(id, filing, n.from, home, now); // first, so the card is never there without it
  await writeFile(join(queueDir, id, "item.md"), serializeItem(item), "utf-8");
  return item;
}

/** An "approved" direction must name a card Greg said go to on that day (D39). The other two kinds are read by a person. */
async function approvedCard(direction: string, now: Date, home?: string): Promise<void> {
  const d = checkDirection(direction, now);
  if (d.kind !== "approved") return;
  const id = d.ref.split(/[\s,;:]/)[0]!;
  const card = await readItem(id, home).catch(() => null);
  if (card?.status !== "approved" || !d.text.startsWith(`approved ${localDay(card.answered)}:`)) {
    throw new UsageError(`would_from says approved, but ${id} is not a queue item Greg said go to on that day. Name one that is, or quote him with said.`);
  }
}

/** One piece of work has one card: refuses a PR that another live card already has. GitHub ignores case in names, so this does too. */
async function oneCard(result: string, self: string | null, home?: string): Promise<void> {
  if (!pullRef(result)) return;
  const other = (await listItems(home, Infinity)).find((q) => q.id !== self && q.result?.toLowerCase() === result.toLowerCase() && q.status !== "withdrawn" && (q.status === "open" || isUnfinished(q)));
  if (other) throw new UsageError(`${result} already has a card: ${other.id}. One piece of work has one card, so report on that one with queue_update${self ? ", and drop this one" : ""}.`);
}

/** When an item left the open queue: Greg's answer, or its withdrawal. */
export const closedAt = (i: Pick<QueueItem, "answered" | "withdrawn">): string | null => i.answered ?? i.withdrawn;

/** Open items, then answered and withdrawn ones from the last `answeredWithinMs`, newest first. */
export async function listItems(home?: string, answeredWithinMs = 24 * 3600_000, now = Date.now()): Promise<QueueItem[]> {
  const { queueDir } = getCombPaths(home);
  if (!existsSync(queueDir)) return [];
  const out: QueueItem[] = [];
  for (const e of readdirSync(queueDir, { withFileTypes: true })) {
    if (!e.isDirectory()) continue;
    const path = join(queueDir, e.name, "item.md");
    if (!existsSync(path)) continue;
    try {
      const item = parseItem(await readFile(path, "utf-8"));
      if (!item.id) item.id = e.name;
      const closed = closedAt(item);
      if (item.status === "open" || (closed && now - Date.parse(closed) < answeredWithinMs)) out.push(item);
    } catch {
      continue; // intentional: a hand-mangled item is skipped, not fatal to the page
    }
  }
  return out.sort((a, b) => (a.status === "open" ? 0 : 1) - (b.status === "open" ? 0 : 1) || b.created.localeCompare(a.created));
}

export async function readItem(id: string, home?: string): Promise<QueueItem> {
  if (!/^[a-z0-9-]+$/.test(id)) throw new UsageError("No such queue item.");
  const path = join(getCombPaths(home).queueDir, id, "item.md");
  if (!existsSync(path)) throw new UsageError("No such queue item.");
  return parseItem(await readFile(path, "utf-8"));
}

/**
 * Takes an open item out of the queue without an answer from Greg (TK-008):
 * the work is done, or it was taken elsewhere. It writes no precedent and
 * sends nothing to hive or to the filer. The page folds it into "Withdrawn".
 */
export async function withdrawItem(id: string, reason: string, by: string, home?: string, now = new Date()): Promise<QueueItem> {
  const why = oneLine(reason);
  if (!why) throw new UsageError("Give the reason it is withdrawn, in one line.");
  return patchItem(id, (item) => {
    if (item.status === "withdrawn") throw new UsageError(`Already withdrawn: ${item.withdrawnWhy ?? "no reason recorded"}.`);
    if (item.pressed) throw new UsageError(PRESSED);
    if (item.status !== "open") throw new UsageError(`Greg already answered it (${item.status}), so it stays.`);
    item.status = "withdrawn";
    item.withdrawn = now.toISOString();
    item.withdrawnBy = oneLine(by) || "unknown";
    item.withdrawnWhy = why.slice(0, 300);
    item.moved = null; // nobody approved it, so there is no work to follow
  }, home);
}

/** `owner/repo#12` from that form or from any link into a GitHub PR; null for anything else. */
export function pullRef(s: string): { repo: string; number: number; ref: string } | null {
  const m = s.trim().match(/^(?:PR\s+)?([\w.-]+\/[\w.-]+)#(\d+)$/i) ?? s.trim().match(/^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)(?:[/?#]\S*)?$/i);
  return m ? { repo: m[1]!, number: Number(m[2]), ref: `${m[1]}#${m[2]}` } : null;
}

/** A PR is stored in one form. One buried in other text is refused, or comb would take the card for plain work and never watch the PR. */
function normalResult(s: string): string | null {
  const pr = pullRef(s);
  if (pr) return pr.ref;
  if (/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+|(?:^|\s)[\w.-]+\/[\w.-]+#\d+/i.test(s)) throw new UsageError("Give the PR alone, as owner/repo#12 or its link, with no other text.");
  return oneLine(s).slice(0, 300) || null;
}

/**
 * Whether comb still follows this card's work: Greg said go (or redirected),
 * or its PR merged first, and nobody has checked it or dropped it. A decision or a
 * blocker is followed only once it has a result.
 */
export function isUnfinished(q: QueueItem): boolean {
  if (!q.moved || q.verified || q.dropped) return false;
  if (q.status === "withdrawn") return true; // its PR merged before Greg answered, or a result came later
  if (q.status !== "approved" && q.status !== "redirected") return false;
  return q.kind === "proposal" || q.kind === "review" || q.result !== null;
}

/**
 * Re-reads a card, changes it and writes it, with no await in between, so a
 * slow caller never writes back an old copy. The rename means nobody reads half
 * a card. There is no lock: two processes in the same instant can still collide.
 */
export async function patchItem(id: string, change: (q: QueueItem) => void, home?: string): Promise<QueueItem> {
  await readItem(id, home); // checks the id and that the card exists
  const path = join(getCombPaths(home).queueDir, id, "item.md");
  const item = parseItem(readFileSync(path, "utf-8"));
  change(item);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, serializeItem(item), "utf-8");
  renameSync(tmp, path);
  return item;
}

/** News about the work clears what Maya was told about it. The card's own check is separate, and is told once. */
export const newsClears = (told: string | null) => ((told ?? "").split(" ").includes("due") ? "due" : null);

export type CardUpdate = { result?: string; ready?: string; verified?: string; dropped?: string; outcome?: string; commit?: string; into?: string; deploys?: string; hold?: string; would?: string; what?: string; would_why?: string; would_from?: string };

const PRESSED = "Greg pressed Merge and it has not ended yet. Try again in a few minutes.";

const clearReady = (q: QueueItem) => { q.ready = q.readySha = q.readyInto = q.deploys = q.mergeError = null; };

/** Greg sends a card back that had returned for its merge: nothing merges, and it returns after the next check. */
export async function sendBack(id: string, note: string, home?: string, now = new Date()): Promise<QueueItem> {
  return patchItem(id, (q) => {
    if (q.pressed) throw new UsageError("It is already merging.");
    if (!isReady(q)) throw new UsageError("This card is not waiting for a merge.");
    const commit = q.readySha!;
    noteShadow(id, (s) => { s.refused.push({ at: now.toISOString(), commit }); }, home);
    clearReady(q);
    q.note = note.trim();
    q.moved = now.toISOString();
    q.told = newsClears(q.told);
  }, home);
}

/** An agent reports on a card's work: what it produced, that it was checked, why it stops, or what the later check showed. */
export async function updateItem(id: string, u: CardUpdate, by: string, home?: string, now = new Date()): Promise<QueueItem> {
  const given = (["result", "ready", "hold", "verified", "dropped", "outcome", "would"] as const).filter((k) => u[k] !== undefined);
  if (given.length !== 1) throw new UsageError("Give exactly one of result, ready, hold, verified, dropped, outcome or would.");
  const filing = checkFiling({ would: u.would, what: u.what, why: u.would_why, direction: u.would_from }, now);
  if (filing?.direction) await approvedCard(filing.direction, now, home);
  if (filing) return patchItem(id, (q) => {
    if (q.status !== "open" || q.pressed || q.mergeError) throw new UsageError("Greg already answered this card, or it was withdrawn, so its record is closed.");
    recordFiling(id, filing, oneLine(by) || "unknown", home, now);
  }, home);
  const into = u.into?.trim().replace(/^(refs\/heads\/|origin\/)/, "") ?? "";
  const commit = u.commit?.trim().toLowerCase() ?? "";
  if (u.hold !== undefined) {
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new UsageError("With hold, give commit: the full 40-character commit you checked.");
    if (u.into !== undefined || u.deploys !== undefined) throw new UsageError("into and deploys go only with ready.");
  } else if (u.ready !== undefined) {
    if (!/^[0-9a-f]{40}$/.test(commit)) throw new UsageError("With ready, give commit: the full 40-character commit you checked.");
    if (!/^[\w./-]+$/.test(into)) throw new UsageError("With ready, give into: the branch the PR merges into, which you tested it against.");
    if (!oneLine(u.deploys ?? "")) throw new UsageError("With ready, give deploys: what the merge puts live for other people, or \"nothing\".");
  } else if (u.commit !== undefined || u.into !== undefined || u.deploys !== undefined) throw new UsageError("commit, into and deploys go only with ready; commit also goes with hold.");
  if (u.result !== undefined) await oneCard(normalResult(u.result) ?? "", id, home);
  const text = oneLine(u[given[0]!]!).slice(0, 300);
  if (!text) throw new UsageError(`Say something in ${given[0]}.`);
  const who = oneLine(by) || "unknown";
  const stamped = `${now.toISOString()} ${who}: ${text}`;
  return patchItem(id, (q) => {
    if (q.status === "declined") throw new UsageError("Greg said not now to this card, so there is no work to report.");
    if (q.pressed && (u.result !== undefined || u.ready !== undefined || u.hold !== undefined || u.dropped !== undefined)) throw new UsageError(PRESSED);
    if (u.outcome !== undefined) {
      if (!q.due) throw new UsageError("This card has no claim to check, so it takes no outcome.");
      q.outcome = stamped;
      return;
    }
    if (u.result !== undefined) {
      const landed = q.landed?.split(" ")[0];
      if (landed) noteShadow(id, (s) => { s.landedBefore ??= landed; }, home);
      q.result = normalResult(u.result);
      q.resultBy = who;
      q.landed = q.verified = q.dropped = null;
      clearReady(q);
    } else if (u.ready !== undefined || u.hold !== undefined) {
      if (!q.result || !pullRef(q.result)) throw new UsageError("Only a PR can be ready to merge or held. Record the PR as the result first.");
      if (q.landed) throw new UsageError(`${q.result} already merged. Record verified instead.`);
      if (q.status === "withdrawn") throw new UsageError("This card was withdrawn, so it cannot come back to Greg.");
      if (who === "unknown") throw new UsageError("comb cannot tell who you are, so it cannot record you as the one who checked this.");
      if (q.resultBy === who) throw new UsageError(`${who} recorded this result, so another agent must check it.`);
      const pr = q.result;
      noteShadow(id, (s) => { s.verdicts.push({ at: now.toISOString(), day: shadowDay(now), by: who, pr, commit, would: u.hold === undefined ? "land" : "hold", why: text }); }, home, true);
      if (u.hold !== undefined) {
        if (q.readySha === commit) clearReady(q); // one check says no: the button goes
        q.moved = now.toISOString();
        q.told = newsClears(q.told);
        return;
      }
      q.ready = stamped;
      q.readySha = commit;
      q.readyInto = into;
      q.deploys = /^(no|none|nothing)\.?$/i.test(oneLine(u.deploys!)) ? null : oneLine(u.deploys!).slice(0, 300);
      q.mergeError = q.dropped = null;
    } else if (u.verified !== undefined) {
      if (!q.result) throw new UsageError("Record the result first: there is nothing to check yet.");
      if (who === "unknown") throw new UsageError("comb cannot tell who you are, so it cannot record you as the one who checked this.");
      if (q.resultBy === who) throw new UsageError(`${who} recorded this result, so another agent must check it.`);
      if (pullRef(q.result) && !q.landed) throw new UsageError(`${q.result} has not merged yet, as far as comb has seen. Check it after it lands.`);
      q.verified = stamped;
    } else {
      if (q.status === "open") throw new UsageError("Greg has not answered this card. Use queue_withdraw.");
      q.dropped = stamped;
    }
    q.moved = now.toISOString();
    q.told = newsClears(q.told);
  }, home);
}

/**
 * The message the asking agent gets. `model` is Greg's pick on a go that
 * starts work (picksModel); the message names it, and says to start with it.
 */
export function answerMessage(item: QueueItem, answer: Answer, note: string | null, model: string | null = null): string {
  const ref = `your ${item.kind} "${item.title}" (queue item ${item.id})`;
  if (answer === "go") {
    const run = model ? `\n\nRun the work on ${model}: pass model "${model}" to agent_start.` : "";
    return `Greg approved ${ref}. Go${model ? ` (model: ${model})` : ""}: ${item.action}${run}${note ? `\n\nHis note: ${note}` : ""}${followUp(item)}`;
  }
  if (answer === "no") {
    const reason = reasonOf({ noWhy: item.noWhy, note });
    return `Greg said not now to ${ref}. Do not do it.${reason ? `\n\nHis reason: ${reason}` : ""}`;
  }
  return `Greg redirected ${ref}. Do this instead: ${note}${followUp(item)}`;
}

/** What closes the card. A decision or a blocker starts no work, so it asks for nothing. */
function followUp(item: QueueItem): string {
  if (item.kind !== "proposal" && item.kind !== "review") return "";
  return `\n\nThe card stays open under "Approved, not finished" until its result is checked. Record the result on ${item.id} with queue_update ` +
    "(a PR, a commit or a report). For a PR, an agent that did not do the work checks it and records ready: the card then comes back to Greg with a Merge button. " +
    "Do not file a second card for the merge. After it lands, or for other work, that agent records verified. If it will not finish, record why.";
}

/** Where a precedent goes in hive memory, and through what. Null when hive is off (D24). */
export type PrecedentSink = {
  writer: MemoryWriter;
  /** hive's registered projects; an item outside them is scoped to comb. */
  projects: string[];
  /** Ms before a hung hive counts as a failed sync. */
  timeoutMs?: number;
};

export type SyncResult = { ok: true; project: string } | { ok: false; error: string };

/**
 * Records Greg's answer and his precedent. The page calls it before it
 * delivers the answer, so a failed delivery never loses it. With `hive`, it also
 * queues the precedent in hive memory (D13). A hive failure never fails the
 * answer: it is logged, and the item and the precedent say it was not synced.
 */
export async function recordAnswer(
  id: string, answer: Answer, note: string | null, home?: string, now = new Date(), model: string | null = null,
  hive: PrecedentSink | null = null, noWhy: NoReason | null = null,
): Promise<QueueItem> {
  const paths = getCombPaths(home);
  let proposedModel: string | null = null;
  const item = await patchItem(id, (q) => {
    // A withdrawal is not an answer: Greg's answer, if it raced the sweep, still counts and replaces it.
    if (q.pressed) throw new UsageError("It is already merging.");
    if (q.status !== "open" && q.status !== "withdrawn") throw new UsageError(`Already answered (${q.status}).`);
    q.withdrawn = q.withdrawnBy = q.withdrawnWhy = null;
    proposedModel = q.model;
    q.status = answer === "go" ? "approved" : answer === "no" ? "declined" : "redirected";
    q.answered = now.toISOString();
    q.moved = q.answered;
    q.told = newsClears(q.told);
    const refused = answer !== "go" && q.ready ? q.readySha : null;
    noteShadow(id, (s) => {
      s.plainGo = answer === "go" && !note?.trim();
      if (refused) s.refused.push({ at: now.toISOString(), commit: refused });
    }, home);
    if (answer !== "go") clearReady(q);
    if (answer === "redirect") q.verified = null; // a check of the old work says nothing about the new
    q.note = note?.trim() || null;
    q.noWhy = answer === "no" ? noWhy : null;
    if (answer === "go" && model) q.model = model;
  }, home);
  await mkdir(paths.precedentsDir, { recursive: true });
  const precedent = [
    `# ${item.title}`,
    "",
    `- Asked by: ${item.from} (${item.kind}${item.project ? `, ${item.project}` : ""}${item.ticket ? ` ${item.ticket}` : ""})`,
    `- Proposed: ${item.action}`,
    `- Greg: ${answerWord(answer)}`,
    ...(answer === "go" && model
      ? [`- Model: ${model}${proposedModel && proposedModel !== model ? ` (${item.from} proposed ${proposedModel})` : ""}`]
      : []),
    `- Why: ${reasonOf(item) ?? "(no reason given)"}`,
    `- When: ${item.answered}`,
    "",
  ].join("\n");
  await writeFile(join(paths.precedentsDir, `${id}.md`), precedent, "utf-8");
  if (hive) await syncPrecedent(item, hive, home, now);
  return item;
}

const answerWord = (a: Answer) => (a === "go" ? "go" : a === "no" ? "not now" : "redirect");

/** The answer an answered item holds; null while it is open. */
export function answerOf(item: QueueItem): Answer | null {
  if (item.status === "approved") return "go";
  if (item.status === "declined") return "no";
  if (item.status === "redirected") return "redirect";
  return null;
}

/** hive caps an entry at 1000 characters and refuses "## " (a section header). */
const MAX_ENTRY = 1000;
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1).trimEnd()}…` : s);
const safe = (s: string) => oneLine(s).replace(/#{2,}\s/g, "# ");

/**
 * The precedent as one hive memory entry: a decision a later agent can act on.
 * E.g. `Greg declined maya's proposal "Start instadash on TK-009" (instadash
 * TK-009) on 2026-11-18: not now. Proposed: … Reason: …`
 */
export function precedentEntry(item: QueueItem): string {
  const answer = answerOf(item);
  if (!answer) throw new Error(`queue item ${item.id} is not answered`);
  const verb = answer === "go" ? "approved" : answer === "no" ? "declined" : "redirected";
  const where = [item.project, item.ticket].filter(Boolean).join(" ");
  const day = localDay(item.answered);
  const said = answer === "go" && item.model && picksModel(item) ? `go (model: ${item.model})` : answerWord(answer);
  const head = `Greg ${verb} ${item.from}'s ${item.kind} "${safe(item.title)}"${where ? ` (${where})` : ""} on ${day}: ${said}.`;
  const reason = safe(reasonOf(item) ?? "");
  const tail = answer === "redirect" ? ` Do this instead: ${reason}` : reason ? ` Reason: ${reason}` : " No reason given.";
  const proposed = ` Proposed: ${safe(item.action)}`;
  // The decision and the reason stay whole; the proposed action gives way first.
  const room = MAX_ENTRY - head.length - tail.length;
  if (room >= 20) return head + clip(proposed, room) + tail;
  return clip(head + tail, MAX_ENTRY);
}

/** The day Greg answered, on his own clock (the machine's time zone), as YYYY-MM-DD. */
function localDay(iso: string | null): string {
  const d = new Date(iso ?? "");
  if (Number.isNaN(d.getTime())) return "an unknown day";
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** The project the entry is scoped to: the item's when hive knows it, else comb. */
export function precedentProject(item: QueueItem, projects: string[]): string {
  return item.project && projects.includes(item.project) ? item.project : "comb";
}

const SYNC_LINE = /^- Hive memory: .*$/m;

/** Whether a precedent file says it already went to hive memory. */
export function precedentSynced(text: string): boolean {
  return /^- Hive memory: queued /m.test(text);
}

/**
 * Queues one answered item's precedent in hive memory, then records the
 * outcome in comb's own files: a "- Hive memory:" line in the precedent and
 * the item's hiveSync field. A hive failure is logged and recorded, never thrown.
 */
export async function syncPrecedent(item: QueueItem, hive: PrecedentSink, home?: string, now = new Date()): Promise<SyncResult> {
  const paths = getCombPaths(home);
  const project = precedentProject(item, hive.projects);
  let result: SyncResult;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const content = precedentEntry(item);
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error("hive did not answer in time")), hive.timeoutMs ?? 20_000);
    });
    await Promise.race([
      hive.writer.writeMemory({
        project,
        type: "decision",
        content,
        tags: ["precedent", "queue"],
        provenanceNote: `Greg's answer on comb's page to queue item ${item.id}, filed by ${item.from}. From comb's precedents/${item.id}.md.`,
        // A queue answer is Greg's own call, not an agent's judgment: the verifier may place it, not drop it.
        directive: true,
      }),
      timeout,
    ]);
    result = { ok: true, project };
  } catch (err) {
    result = { ok: false, error: oneLine(err instanceof Error ? err.message : String(err)).slice(0, 300) || "unknown error" };
    console.error(`comb: precedent ${item.id} was not synced to hive memory: ${result.error}`);
  } finally {
    clearTimeout(timer);
  }
  const at = now.toISOString();
  item.hiveSync = result.ok ? `queued ${result.project} ${at}` : `not synced: ${result.error}`;
  const line = result.ok
    ? `- Hive memory: queued as a decision in ${result.project} at ${at}`
    : `- Hive memory: not synced at ${at} (${result.error}). Retry: comb precedents sync`;
  try {
    const sync = item.hiveSync;
    await patchItem(item.id, (q) => { q.hiveSync = sync; }, home); // hive may have taken 20 s; the card may have moved on
    const file = join(paths.precedentsDir, `${item.id}.md`);
    const text = existsSync(file) ? await readFile(file, "utf-8") : "";
    const next = SYNC_LINE.test(text) ? text.replace(SYNC_LINE, line) : `${text.replace(/\n*$/, "\n")}${line}\n`;
    await writeFile(file, next, "utf-8");
  } catch (err) {
    console.error(`comb: could not record the hive sync of precedent ${item.id}:`, err);
  }
  return result;
}

export type SyncReport = {
  synced: string[];
  /** Already in hive memory, so left alone. */
  already: string[];
  failed: { id: string; error: string }[];
  skipped: { id: string; why: string }[];
  /** A dry run's would-be writes. */
  planned: { id: string; project: string; entry: string }[];
};

/**
 * The backfill (`comb precedents sync`): each precedent not yet in hive memory,
 * once. Idempotent: a precedent whose file says "queued" is left alone. A dry
 * run writes nothing and lists the entries it would send.
 */
export async function syncAllPrecedents(hive: PrecedentSink, o: { home?: string; dryRun?: boolean; now?: Date } = {}): Promise<SyncReport> {
  const paths = getCombPaths(o.home);
  const out: SyncReport = { synced: [], already: [], failed: [], skipped: [], planned: [] };
  if (!existsSync(paths.precedentsDir)) return out;
  const ids = readdirSync(paths.precedentsDir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)).sort();
  for (const id of ids) {
    if (precedentSynced(await readFile(join(paths.precedentsDir, `${id}.md`), "utf-8"))) {
      out.already.push(id);
      continue;
    }
    let item: QueueItem;
    try {
      item = await readItem(id, o.home);
    } catch {
      out.skipped.push({ id, why: "no queue item to build the entry from" });
      continue;
    }
    if (!answerOf(item)) {
      out.skipped.push({ id, why: "the item is still open" });
      continue;
    }
    if (o.dryRun) {
      out.planned.push({ id, project: precedentProject(item, hive.projects), entry: precedentEntry(item) });
      continue;
    }
    const r = await syncPrecedent(item, hive, o.home, o.now);
    if (r.ok) out.synced.push(id);
    else out.failed.push({ id, error: r.error });
  }
  return out;
}

/** The backfill's report, for the terminal. */
export function formatSyncReport(r: SyncReport, dryRun: boolean): string {
  const lines: string[] = [];
  if (dryRun) {
    lines.push(`Would queue ${r.planned.length} precedent(s) in hive memory:`);
    for (const p of r.planned) lines.push(`  ${p.id} -> ${p.project}: ${p.entry}`);
  } else {
    lines.push(`Queued ${r.synced.length} precedent(s) in hive memory as decision candidates; hive's nightly verifier admits them.`);
  }
  lines.push(`Already synced: ${r.already.length}.`);
  for (const s of r.skipped) lines.push(`Skipped ${s.id}: ${s.why}.`);
  if (r.failed.length) {
    lines.push(`Not synced: ${r.failed.length}. Run it again to retry.`);
    for (const f of r.failed) lines.push(`  ${f.id}: ${f.error}`);
  }
  return lines.join("\n");
}
