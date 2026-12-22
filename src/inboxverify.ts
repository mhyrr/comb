/**
 * `comb inbox verify` (TK-016): whether a message still reaches a live session
 * byte for byte on the Claude Code version this machine runs. It starts one
 * throwaway session, sends it a message through the inbox, reads the message
 * back from the session's transcript, and always removes the session. A pass
 * records the version (inbox.ts, trustVersion). Anything else records nothing,
 * so the relay stays in use.
 *
 * noticeVersion is the other half: one queue card when a version appears that
 * comb has not checked, so the fallback to the relay does not go unnoticed.
 */
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import {
  childEnv, findClaudeBin, isBusy, launchBackground, listLiveSessions, NotTrustedError, runProcess, stopSession,
  type LiveSession, type Run,
} from "./claude";
import { claudeHome, distrustVersion, type InboxDeps, sendToInbox, testedFile, testedVersions, TESTED_VERSIONS, trustVersion, unwrap } from "./inbox";
import { resolveCombHome } from "./paths";
import { addItem, readItem, withdrawItem } from "./queue";

const PROMPT = "This is an automatic delivery check. Reply with the single word READY. One more message follows; reply to it with the single word OK.";

/**
 * What the check sends. It holds what a retyping model or a cleaning step
 * changes: leading, trailing and double spaces, tabs, blank lines (at both ends
 * too), curly quotes, composed and decomposed accents, joined emoji, scripts
 * other than Latin, markup and backslashes. `nonce` finds it in the transcript.
 */
export function probeMessage(nonce: string): string {
  return [
    "",
    "    Four leading spaces, after a blank first line.",
    `comb delivery check ${nonce}. Reply with the single word OK.`,
    "",
    "",
    "Two blank lines above.  Two spaces here, three at the end.   ",
    "\tA tab first,\tand one inside.",
    "Curly “quotes”, it’s an apostrophe, straight \"quotes\" and 'these', an em dash — and an ellipsis…",
    "Composed \u00e9 and decomposed e\u0301; a no-break\u00a0space; Ümlaut, ñ, ß.",
    "Emoji 🐝🍯 and joined 👩🏽‍💻; 日本語, Ελληνικά, עברית.",
    "Markup <b>&amp;</b> x < 3 && y > 2, a backslash \\ and a written-out \\n.",
    "```ts",
    "  const a = { b: `c` };",
    "```",
    "  ",
    "",
  ].join("\n");
}

export type VerifyResult = {
  /** Every byte matched. */
  ok: boolean;
  /** The throwaway session's Claude Code version; null when the check stopped before the send. */
  version: string | null;
  bytes: number;
  /** Why it did not pass. */
  why: string | null;
  /** Where the pass is recorded. */
  recorded: string | null;
  /** The throwaway session, when it could not be removed. */
  left: string | null;
};

export type VerifyOpts = {
  home?: string;
  /** Where the throwaway session runs. Claude must trust it. */
  cwd?: string;
  claudeBin?: string;
  run?: Run;
  wait?: (ms: number) => Promise<void>;
  inbox?: InboxDeps;
  signal?: AbortSignal;
  log?: (line: string) => void;
};

/** The bytes came back different. Only this is evidence against a version. */
class Mismatch extends Error {}

export async function verifyInbox(opts: VerifyOpts = {}): Promise<VerifyResult> {
  const home = opts.home ?? resolveCombHome();
  const claude = opts.claudeBin ?? findClaudeBin();
  const run = opts.run ?? runProcess;
  const wait = opts.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const log = opts.log ?? (() => {});
  const cwd = opts.cwd ?? process.cwd();
  const nonce = crypto.randomUUID().slice(0, 8);
  const name = `comb-inbox-verify-${nonce}`;
  const text = probeMessage(nonce);
  const result: VerifyResult = { ok: false, version: null, bytes: Buffer.byteLength(text), why: null, recorded: null, left: null };
  const checkStop = () => { if (opts.signal?.aborted) throw new Error("it was interrupted"); };

  let id: string | null = null;
  let mayExist = true;
  try {
    // No tools, hooks, MCP servers or CLAUDE.md: the session only has to receive a message.
    const argv = [claude, "--bg", "--safe-mode", "--strict-mcp-config", "--tools", "", "-n", name, "--permission-mode", "auto", "--model", "haiku", PROMPT];
    id = await launchBackground(argv, cwd, run);
    log(`Started a throwaway session, ${name} (${id}).`);

    let row: LiveSession | undefined;
    for (let i = 0; ; i++) {
      checkStop();
      row = (await listLiveSessions(claude, run, true)).find((s) => s.id === id);
      if (row?.state === "failed") throw new Error("the throwaway session failed at start");
      // A finished first turn reads as "done" with a pid: the process is up and takes messages.
      if (row?.pid && !isBusy(row)) break;
      if (i === 60) throw new Error("the throwaway session was not ready in time");
      await wait(1000);
    }

    result.version = await sendToInbox({ pid: row.pid, sessionId: row.sessionId }, text, { combHome: home, ...opts.inbox, anyVersion: true });
    log(`Sent it ${result.bytes} bytes through the inbox (Claude Code ${result.version}).`);

    let content: string | null = null;
    for (let i = 0; ; i++) {
      checkStop();
      content = await recorded(opts.inbox?.claudeHome ?? claudeHome(), row.sessionId, nonce);
      if (content !== null) break;
      if (i === 60) throw new Error("the message never appeared in the session's transcript");
      await wait(500);
    }
    const got = unwrap(content);
    if (got === null) throw new Mismatch("the message arrived outside its envelope");
    const diff = firstDifference(text, got);
    if (diff) throw new Mismatch(diff);
    result.ok = true;
  } catch (err) {
    // Ctrl+C also kills the claude command that was running, so its error says nothing useful.
    result.why = opts.signal?.aborted ? "it was interrupted" : err instanceof Error ? err.message : String(err);
    if (err instanceof NotTrustedError) {
      mayExist = false;
      result.why = `Claude has not trusted ${err.cwd}. Run this in a folder you have opened in claude`;
    }
    // A version trusted earlier on this machine goes back to the relay.
    if (err instanceof Mismatch && result.version) await distrustVersion(result.version, home);
  } finally {
    if (mayExist) result.left = await removeThrowaway(claude, name, id, run, wait);
  }
  if (result.ok && result.version) {
    await trustVersion(result.version, home);
    result.recorded = testedFile(home);
    await withdrawCard(result.version, `comb inbox verify passed on Claude Code ${result.version}`, home);
  }
  return result;
}

/** The message with `nonce` as the session's transcript holds it, envelope and all. Null until it is there. */
async function recorded(claudeDir: string, sessionId: string, nonce: string): Promise<string | null> {
  const projects = join(claudeDir, "projects");
  for (const dir of await readdir(projects).catch(() => [] as string[])) {
    const path = join(projects, dir, `${sessionId}.jsonl`);
    if (!existsSync(path)) continue;
    for (const line of (await readFile(path, "utf-8")).split("\n")) {
      if (!line.includes(nonce)) continue;
      let d: Record<string, any>;
      try {
        d = JSON.parse(line);
      } catch {
        continue; // intentional: a partly written last line is whole on the next read
      }
      // A message to an idle session is a user turn; one that arrives mid-turn is a queued command.
      const content = d.type === "user" ? d.message?.content
        : d.type === "attachment" && d.attachment?.type === "queued_command" ? d.attachment.prompt : null;
      const texts: unknown[] = Array.isArray(content) ? content.map((b) => b?.text) : [content];
      const hit = texts.find((t): t is string => typeof t === "string" && t.includes(nonce));
      if (hit !== undefined) return hit;
    }
  }
  return null;
}

/** Null when every byte matches; else where the first difference is, with a few characters from each side. */
export function firstDifference(sent: string, got: string): string | null {
  const a = Buffer.from(sent), b = Buffer.from(got);
  if (a.equals(b)) return null;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  const near = (x: Buffer) => JSON.stringify(x.subarray(Math.max(0, i - 8), i + 12).toString("utf-8"));
  return `the text changed at byte ${i} (${a.length} sent, ${b.length} read back): sent ${near(a)}, read back ${near(b)}`;
}

/**
 * Stops and removes the throwaway session, and looks again until it is gone.
 * Its name is unique, so nothing else can match. Returns its id or name when it
 * is still there. A start that failed can still show a session late, so without
 * an id it keeps looking for a few seconds.
 */
async function removeThrowaway(claude: string, name: string, id: string | null, run: Run, wait: (ms: number) => Promise<void>): Promise<string | null> {
  let known = id;
  let left: string | null = id;
  for (let i = 0; i < 10; i++) {
    if (i) await wait(500);
    if (known) {
      await stopSession(claude, known, run).catch(() => {}); // intentional: already stopped; the list below decides
      await run([claude, "rm", known], { cwd: process.cwd(), env: childEnv() }).catch(() => null);
    }
    try {
      const row = (await listLiveSessions(claude, run, true)).find((s) => s.name === name || (id !== null && s.id === id));
      if (!row && known) return null;
      left = row?.id ?? null;
      known = row?.id ?? known;
    } catch {
      left = known ?? name; // intentional: cannot tell, so try again, and say so if it stays that way
    }
  }
  return left;
}

export function formatVerify(r: VerifyResult): string {
  const lines: string[] = [];
  if (r.ok) {
    lines.push(`PASS: all ${r.bytes} bytes came back unchanged on Claude Code ${r.version}.`, `Recorded in ${r.recorded}. comb now writes to sessions on ${r.version} directly.`);
  } else {
    lines.push(`FAIL${r.version ? ` on Claude Code ${r.version}` : ""}: ${r.why?.replace(/\.$/, "")}.`);
    lines.push(r.version && TESTED_VERSIONS.includes(r.version)
      ? `Nothing was recorded, but ${r.version} is in comb's shipped list (TESTED_VERSIONS in src/inbox.ts), so comb still writes to it directly. Take it off that list if this repeats.`
      : "Nothing was recorded. comb keeps using the relay for untested versions.");
  }
  lines.push(r.left ? `The throwaway session is still there. Remove it: claude stop ${r.left}; claude rm ${r.left}` : "No throwaway session is left.");
  return lines.join("\n");
}

// --- A new version, told once ---------------------------------------------------

/** Who files the card, and so who acts on the answer. */
const FROM = "maya";

type Told = { [version: string]: { at: string; card: string } };

function toldFile(home: string): string {
  return join(home, "nightly", "claude-versions.json");
}

async function readTold(home: string): Promise<Told> {
  const path = toldFile(home);
  return existsSync(path) ? JSON.parse(await readFile(path, "utf-8")) as Told : {};
}

async function withdrawCard(version: string, reason: string, home: string): Promise<void> {
  // A card Greg answered, or one that is gone, stays as it is. Nor may a card problem undo a pass.
  try {
    const card = (await readTold(home))[version]?.card;
    if (card && (await readItem(card, home)).status === "open") await withdrawItem(card, reason, "comb", home);
  } catch (err) {
    console.error(`comb: could not withdraw the card for Claude Code ${version}:`, err);
  }
}

export type VersionNotice = { version: string; state: "tested" | "told" | "new"; filed: string | null };

/**
 * Files one queue card the first time the installed Claude Code is a version
 * comb has not tested. The version is recorded, so it is never told twice; a
 * card for an older version that is still open is withdrawn.
 */
export async function noticeVersion(opts: { home?: string; claudeBin?: string; run?: Run; now?: Date } = {}): Promise<VersionNotice> {
  const home = opts.home ?? resolveCombHome();
  const now = opts.now ?? new Date();
  const res = await (opts.run ?? runProcess)([opts.claudeBin ?? findClaudeBin(), "--version"], { cwd: process.cwd(), env: childEnv() });
  const version = res.stdout.match(/^(\d+\.\d+\.\d+)\b/)?.[1];
  if (res.code !== 0 || !version) throw new Error(`claude --version failed (exit ${res.code}): ${res.stderr.trim() || res.stdout.trim()}`);
  if ((await testedVersions(home)).includes(version)) return { version, state: "tested", filed: null };
  const told = await readTold(home);
  if (told[version]) return { version, state: "told", filed: null };

  const card = await addItem({
    kind: "decision",
    from: FROM,
    project: "comb",
    title: `Claude Code ${version} is new: check exact-words delivery`,
    action: "Maya runs `comb inbox verify` and tells you whether it passed.",
    changes: "On a pass, agents get your messages exactly as you wrote them. Until then a model passes them on and can change words, and the page flags each one.",
    onNo: `Messages keep going through the model on ${version}. comb asks again at the next version.`,
    body: [
      `Claude Code is now ${version}. comb writes straight to a session only on versions it has tested, because that path is undocumented.`,
      "",
      "The check starts one throwaway session, sends it a message, compares every byte and removes the session. It costs two short Haiku turns on the subscription and takes under a minute.",
    ].join("\n"),
  }, home, now);
  const path = toldFile(home);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(`${path}.tmp`, JSON.stringify({ ...told, [version]: { at: now.toISOString(), card: card.id } }, null, 2) + "\n", "utf-8");
  await rename(`${path}.tmp`, path);
  for (const old of Object.keys(told)) await withdrawCard(old, `Claude Code ${version} replaced ${old}`, home);
  return { version, state: "new", filed: card.id };
}
