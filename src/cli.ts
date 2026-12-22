#!/usr/bin/env bun
/**
 * comb: a supervision tree of Claude Code background agents. Best with hive
 * (who you are and what you know); comb is who is working on what (D24).
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import { formatAgentList, GREG, listAgents, retypedNote, sendToAgent, startAgent } from "./agents";
import { UsageError } from "./errors";
import { combInit, runInitSteps } from "./init";
import { detectHive, HIVE_URL, HiveClient, hiveProjectPaths, listHiveProjects } from "./hive";
import { formatVerify, verifyInbox } from "./inboxverify";
import { formatMorning, formatNightly, NIGHTLY_EVERY_MS, NIGHTLY_FROM, runMorning, runNightly } from "./nightly";
import { startPage } from "./page/server";
import { installPageService, PAGE_PORT } from "./page/service";
import { readCombConfig } from "./config";
import { resolveCombHome } from "./paths";
import { addItem, formatSyncReport, syncAllPrecedents, withdrawItem, type NewItem } from "./queue";
import { formatLand, landChecks } from "./land";
import { pause } from "./authority";
import { formatScore, score } from "./score";
import { FOLLOW_EVERY_MS, formatFollow, runFollow } from "./follow";
import { findGhBin } from "./github";
import { deadlineRunner, frameGoal, listSwarms, newSwarm, readMeta, readRuns, runSwarm, scanTree, formatReport, swarmsDir } from "./swarm";
import { claudeSettingsPath, installStatusLine, runTee, statusLineStatus, undoStatusLine } from "./statusline";

const usage = `comb: Claude Code background agents with one job each, a live page and a queue.
Best with hive (${HIVE_URL}) for identity, memory, tickets and nightly picks.

Usage:
  comb init                      Create ~/.comb and Maya's workspace; link comb-handoff;
                                 install (or reload) the service that keeps the page up;
                                 offer the status-line tee that feeds the page's limit bars
  comb init --install-statusline Install the tee without asking: statusLine.command in
                                 ~/.claude/settings.json becomes \`comb statusline\`
  comb init --undo-statusline    Put back the status line the tee replaced
  comb statusline                What Claude Code's status line runs once the tee is in:
                                 saves rate_limits to ~/.comb/cache, then runs the old command
  comb start <name> --charter "<text>" [--cwd DIR] [--worktree] [--model M] [--prompt "<text>"]
  comb start <name> --charter-file PATH [...]
  comb start <name> [--fresh]    Restart an agent from its workspace; --fresh starts a new
                                 conversation instead of resuming (after a comb upgrade)
  comb list                      The roster: each agent, working or ready, what it is for
  comb send <name> "<message>"   Message an agent; an asleep one wakes with it
  comb inbox verify              Check that messages reach a session byte for byte on this Claude Code
                                 version: starts a throwaway session (two short Haiku turns), sends it a
                                 message, reads it back, removes the session. On a pass, comb trusts
                                 the version; until then a model relays messages and may retype them.
                                 Run it in a folder Claude trusts
  comb page                      Open comb's page (http://127.0.0.1:4747). It runs as a
                                 login service; if it is not up, this serves it until stopped
  comb page --serve [--port N]   Serve only (what the service runs). With hive, it also files hive's
                                 nightly picks into the queue, hourly
  comb nightly [--dry-run]       With hive: file hive's new Act picks into the queue now (briefing asks
                                 too if config.json sets nightlyAsks), after withdrawing open cards
                                 whose ticket is closed, taken or already done on a branch;
                                 --dry-run prints what it would withdraw and file, and why it skips.
                                 Then the morning wake: once today's hive nightly has finished,
                                 Maya gets one message naming the briefing (or saying it failed)
  comb queue add --kind K --title "<t>" --action "<a>" [--changes "<c>"] [--why "<case>"]
                [--project P] [--ticket T] [--model M] [--model-why "<w>"] [--on-no "<n>"] [--on-redirect "<r>"]
                                 File a queue item, as queue_add does. A proposal needs --changes:
                                 what changes for you on go, from your side of the screen
  comb follow [--dry-run]        Check approved work now: which PRs merged, closed or stalled. The page
                                 does this hourly and tells Maya once per event
  comb land <pr>                 A dry run: every check a PR must pass before it could merge without
                                 you, with its result. It merges nothing. "authority" in config.json
                                 says where that could ever be allowed; no row means ask you
  comb pause "<why>"             Put every row of that table back to asking you, at once. Undo it by
                                 deleting ~/.comb/paused
  comb score [--from D] [--to D] Compare what agents said they would do without you with what you did
                                 and what came of it. Days are YYYY-MM-DD; the default is "shadow" in
                                 config.json. Reads files only; no model runs
  comb queue withdraw <id> "<reason>"
                                 Take an open queue item away without an answer: its work is done
                                 or was taken elsewhere. Nothing reaches hive as a precedent
  comb precedents sync [--dry-run]
                                 With hive: queue each precedent not yet in hive memory as a
                                 decision candidate (Greg's answers save there as he gives them;
                                 this backfills and retries failures). --dry-run prints the entries
  comb swarm "<goal>" [--repo DIR] [--model M]
                                 Make a swarm folder in ~/.comb/swarms and have one agent (opus) write
                                 the goal's check. Starts nothing else: read goal/problem.md, fix it
                                 if it is wrong, then run the swarm. With --repo, agents work in their
                                 own copies of that repo and land on a branch swarm/<slug>
  comb swarm run <slug> [--agents N] [--max-runs N] [--max-usd X] [--model M]
                                 Start agents (3 at a time, sonnet, 24 runs at most) that each take one
                                 problem from the folder, until the goal is done, only your steps are
                                 left, or a limit is reached. Prints the tree and what it cost
  comb swarm show <slug>         The tree and the cost so far
  comb swarm list                Every swarm, its state and its cost

Agents are Claude Code background sessions. Watch one with: claude attach <id>
From a Claude session, use the comb MCP tools: agent_list, agent_send, agent_start.`;

async function main(args: string[]): Promise<void> {
  const [cmd, ...rest] = args;
  if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") {
    console.log(usage);
    return;
  }
  if (cmd === "statusline") {
    // Claude Code's statusLine command (D28). Kept lean: it runs on every assistant message.
    const result = await runTee(new Uint8Array(await Bun.stdin.arrayBuffer()), { home: resolveCombHome() });
    if (result.stdout.length) process.stdout.write(result.stdout);
    if (result.stderr.length) process.stderr.write(result.stderr);
    process.exitCode = result.code;
    return;
  }
  if (cmd === "init") {
    const install = rest.includes("--install-statusline");
    const undo = rest.includes("--undo-statusline");
    const unknown = rest.find((a) => a !== "--install-statusline" && a !== "--undo-statusline");
    if (unknown || (install && undo)) throw new UsageError(`${unknown ? `Unknown flag: ${unknown}` : "Pick one of --install-statusline and --undo-statusline."}\n\n${usage}`);
    const home = resolveCombHome();
    if (undo) {
      console.log((await undoStatusLine({ home })).message);
      return;
    }
    // Each step runs whatever the one before did (D28): a failed page reload never skips the status line.
    await runInitSteps([
      { label: "init", run: async () => (await combInit()).lines },
      { label: "page service", run: () => installPageService({ home }) },
      { label: "statusline", run: () => offerStatusLine(home, install) },
    ], (line) => console.log(line));
    return;
  }
  if (cmd === "list") {
    console.log(formatAgentList(await listAgents()));
    return;
  }
  if (cmd === "send") {
    const [name, ...words] = rest;
    if (!name || words.length === 0) throw new UsageError(usage);
    const { woke, forwardedTo, reason, retyped } = await sendToAgent({ name, message: words.join(" ") });
    console.log(forwardedTo
      ? `Could not wake ${name} (${reason}). The message is in its log.md, and went to ${forwardedTo}.`
      : woke ? `${name} was asleep and is waking with the message.`
        : retyped ? `Delivered to ${name}. ${retypedNote(retyped)}` : `Delivered to ${name}.`);
    return;
  }
  if (cmd === "inbox") {
    if (rest.length !== 1 || rest[0] !== "verify") throw new UsageError(usage);
    // An interrupt stops the check, not the clean-up: the throwaway session is still removed.
    const stop = new AbortController();
    for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"] as const) process.on(sig, () => stop.abort());
    const result = await verifyInbox({ run: deadlineRunner(60_000), signal: stop.signal, log: (line) => console.log(line) });
    console.log(formatVerify(result));
    process.exit(result.ok && !result.left ? 0 : 1);
  }
  if (cmd === "nightly") {
    const dryRun = rest.includes("--dry-run");
    const unknown = rest.find((a) => a !== "--dry-run");
    if (unknown) throw new UsageError(`Unknown flag: ${unknown}\n\n${usage}`);
    const hive = detectHive();
    if (!hive.enabled) {
      console.log(`hive is off (${hive.why}), so there are no nightly picks to file. Install hive: ${HIVE_URL}`);
      return;
    }
    const notify = (message: string) => sendToAgent({ name: NIGHTLY_FROM, message });
    console.log(formatNightly(await runNightly({ dryRun, hiveHome: hive.home, notify })));
    console.log(`\n${formatMorning(await runMorning({ dryRun, hiveHome: hive.home, notify }))}`);
    return;
  }
  if (cmd === "queue") {
    if (rest[0] === "add") {
      const item = await addItem(parseQueueAdd(rest.slice(1)));
      console.log(`Filed ${item.id}. The answer will go to "${item.from}" as a message.`);
      return;
    }
    const [sub, id, ...words] = rest;
    if (sub !== "withdraw" || !id || words.length === 0) throw new UsageError(usage);
    const item = await withdrawItem(id, words.join(" "), process.env.COMB_AGENT || "cli");
    console.log(`Withdrew ${item.id}: ${item.withdrawnWhy}`);
    return;
  }
  if (cmd === "follow") {
    const dryRun = rest[0] === "--dry-run";
    if (rest.length > (dryRun ? 1 : 0)) throw new UsageError(usage);
    const notify = (message: string) => sendToAgent({ name: NIGHTLY_FROM, message });
    console.log(formatFollow(await runFollow({ gh: findGhBin(), dryRun, notify })));
    return;
  }
  if (cmd === "land") {
    if (rest.length !== 1) throw new UsageError(usage);
    const r = await landChecks(rest[0]!, { gh: findGhBin(), projects: hiveProjectPaths(detectHive().home) });
    console.log(formatLand(r));
    if (!r.ok) process.exitCode = 1;
    return;
  }
  if (cmd === "pause") {
    if (rest.length !== 1) throw new UsageError(usage);
    const file = pause(rest[0]!, process.env.COMB_AGENT || GREG);
    console.log(`Paused. Every act asks first until ${file} is deleted.`);
    return;
  }
  if (cmd === "score") {
    const at = { ...readCombConfig().shadow } as { from?: string; to?: string };
    for (let i = 0; i < rest.length; i += 2) {
      const [flag, day] = [rest[i], rest[i + 1]];
      if ((flag !== "--from" && flag !== "--to") || !/^\d{4}-\d{2}-\d{2}$/.test(day ?? "")) throw new UsageError(usage);
      at[flag === "--from" ? "from" : "to"] = day;
    }
    if (!at.from || !at.to) throw new UsageError('Give --from and --to, or set "shadow" in config.json.');
    console.log(formatScore(await score({ from: at.from, to: at.to })));
    return;
  }
  if (cmd === "precedents") {
    const [sub, ...flags] = rest;
    const dryRun = flags.includes("--dry-run");
    const unknown = flags.find((a) => a !== "--dry-run");
    if (sub !== "sync" || unknown) throw new UsageError(`${unknown ? `Unknown flag: ${unknown}\n\n` : ""}${usage}`);
    const hive = detectHive();
    if (!hive.enabled) {
      console.log(`hive is off (${hive.why}), so precedents stay in ~/.comb/precedents. Install hive: ${HIVE_URL}`);
      return;
    }
    const client = new HiveClient();
    try {
      const report = await syncAllPrecedents({ writer: client, projects: listHiveProjects(hive.home) }, { dryRun });
      console.log(formatSyncReport(report, dryRun));
      if (report.failed.length) process.exitCode = 1;
    } finally {
      await client.close();
    }
    return;
  }
  if (cmd === "page") {
    let port = PAGE_PORT;
    let serveOnly = false;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === "--port") port = Number(rest[++i]);
      else if (rest[i] === "--serve") serveOnly = true;
      else throw new UsageError(`Unknown flag: ${rest[i]}\n\n${usage}`);
    }
    if (!Number.isInteger(port)) throw new UsageError("--port needs a number");
    const url = `http://127.0.0.1:${port}`;
    const open = () => { if (process.platform === "darwin") Bun.spawn(["open", url], { stdout: "ignore", stderr: "ignore" }); };
    if (!serveOnly && (await pageIsUp(url))) {
      console.log(`comb's page is at ${url}`);
      open();
      return;
    }
    startPage({ port, nightlyMs: NIGHTLY_EVERY_MS, followMs: FOLLOW_EVERY_MS, pullsMs: 60_000, versionMs: 3600_000 });
    console.log(`${new Date().toISOString()} comb's page is serving at ${url}`);
    if (!serveOnly) open();
    await new Promise(() => {}); // serve until stopped
  }
  if (cmd === "swarm") {
    await swarmCommand(rest);
    return;
  }
  if (cmd === "start") {
    const { session, restarted, dir } = await startAgent(await parseStart(rest));
    console.log(`${restarted ? "Restarted" : "Started"} ${session.name} (session ${session.id}) in ${session.cwd}`);
    console.log(`Workspace: ${dir}`);
    console.log(`Watch it: claude attach ${session.id}`);
    return;
  }
  throw new UsageError(`Unknown command: ${cmd}\n\n${usage}`);
}

/**
 * The status-line tee is never installed silently: --install-statusline is the
 * yes, a terminal is asked, and anything else only hears how to install it.
 */
async function offerStatusLine(home: string, yes: boolean): Promise<string> {
  const status = await statusLineStatus(claudeSettingsPath(), home);
  if (status.installed) return `statusline: comb's tee is installed (${status.command}). Undo: comb init --undo-statusline`;
  const what = `comb can show your plan limits (session and weekly) on its page. To get them, it runs your status line through \`comb statusline\`, which saves the limits and then runs ${status.command ? `your current status line ("${status.command}")` : "nothing else (you have no status line)"}. This changes statusLine.command in ${claudeSettingsPath()}; the old value is kept, and comb init --undo-statusline restores it.`;
  if (!yes) {
    if (!process.stdin.isTTY) return `statusline: not installed. ${what} Install: comb init --install-statusline`;
    const answer = prompt(`\n${what}\nInstall it? [y/N]`);
    if (!/^y(es)?$/i.test(answer?.trim() ?? "")) return "statusline: not installed. Install later with: comb init --install-statusline";
  }
  return (await installStatusLine({ home })).message;
}

/** Whether comb's page already answers at `url`. */
async function pageIsUp(url: string): Promise<boolean> {
  try {
    const res = await fetch(`${url}/api/projects`, { signal: AbortSignal.timeout(1500) });
    return res.ok;
  } catch {
    return false; // intentional: nothing listening
  }
}

/** `comb queue add`'s flags, named as queue_add's fields. The filer is $COMB_AGENT, else "cli". */
function parseQueueAdd(args: string[], from = process.env.COMB_AGENT || "cli"): NewItem {
  const flags: Record<string, keyof NewItem> = {
    "--kind": "kind", "--title": "title", "--action": "action", "--changes": "changes", "--why": "body",
    "--project": "project", "--ticket": "ticket", "--model": "model", "--model-why": "modelWhy",
    "--on-no": "onNo", "--on-redirect": "onRedirect",
    "--result": "result", "--claim": "claim", "--check": "check", "--due": "due",
  };
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const flag = args[i]!;
    const field = flags[flag];
    if (!field) throw new UsageError(`Unknown flag: ${flag}\n\n${usage}`);
    const v = args[++i];
    if (v === undefined) throw new UsageError(`${flag} needs a value`);
    out[field] = v;
  }
  if (!out.kind) throw new UsageError(`--kind is required\n\n${usage}`);
  return { title: "", action: "", ...out, kind: out.kind, from };
}

async function swarmCommand(rest: string[]): Promise<void> {
  const [first, ...more] = rest;
  if (!first) throw new UsageError(usage);
  if (first === "list") {
    console.log(await listSwarms());
    return;
  }
  const flags: Record<string, string> = {};
  const words: string[] = [];
  const allowed = first === "run" ? ["--agents", "--max-runs", "--max-usd", "--model"] : first === "show" ? [] : ["--repo", "--model"];
  const args = first === "run" || first === "show" ? more : rest;
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) { words.push(a); continue; }
    if (!allowed.includes(a)) throw new UsageError(`Unknown flag: ${a}\n\n${usage}`);
    const v = args[++i];
    if (v === undefined) throw new UsageError(`${a} needs a value`);
    flags[a] = v;
  }
  const num = (flag: string): number | undefined => {
    if (flags[flag] === undefined) return undefined;
    const n = Number(flags[flag]);
    if (!(n > 0)) throw new UsageError(`${flag} needs a number above 0`);
    return n;
  };
  const deps = { run: deadlineRunner(), log: (line: string) => console.log(line) };
  if (first === "run" || first === "show") {
    if (words.length !== 1) throw new UsageError(`comb swarm ${first} needs one swarm name. List them with: comb swarm list`);
    const dir = join(swarmsDir(), words[0]!);
    if (first === "show") {
      console.log(formatReport(await readMeta(dir), await scanTree(dir), await readRuns(dir), null));
      return;
    }
    const { report } = await runSwarm(dir, { agents: num("--agents"), maxRuns: num("--max-runs"), maxUsd: num("--max-usd") ?? null, model: flags["--model"] }, deps);
    console.log(`\n${report}\nSaved to ${join(dir, "report.md")}`);
    return;
  }
  const repo = flags["--repo"] ? resolve(flags["--repo"]) : null;
  const { dir, meta } = await newSwarm({ goal: words.join(" "), repo, run: deps.run });
  console.log(`Swarm folder: ${dir}\nOne agent is writing the goal's check...`);
  const frame = await frameGoal(dir, deps, flags["--model"]);
  if (frame.outcome === "error") throw new Error(`The check was not written: ${frame.error}`);
  console.log(`\n${await readFile(join(dir, "goal", "problem.md"), "utf-8")}`);
  console.log(`That took ${frame.minutes} minutes${frame.usd === null ? "" : ` and $${frame.usd.toFixed(2)}`}.`);
  console.log(`Nothing else has started. If the goal or its check is wrong, edit ${join(dir, "goal", "problem.md")}`);
  console.log(`Then: comb swarm run ${meta.slug}`);
}

async function parseStart(args: string[]) {
  const name = args[0];
  if (!name || name.startsWith("-")) throw new UsageError(usage);
  const opts: { name: string; charter?: string; cwd?: string; worktree?: boolean; prompt?: string; model?: string; fresh?: boolean } = { name };
  for (let i = 1; i < args.length; i++) {
    const flag = args[i]!;
    const value = () => {
      const v = args[++i];
      if (v === undefined) throw new UsageError(`${flag} needs a value`);
      return v;
    };
    if (flag === "--charter") opts.charter = value();
    else if (flag === "--charter-file") opts.charter = await readFile(value(), "utf-8");
    else if (flag === "--cwd") opts.cwd = value();
    else if (flag === "--prompt") opts.prompt = value();
    else if (flag === "--worktree") opts.worktree = true;
    else if (flag === "--model") opts.model = value();
    else if (flag === "--fresh") opts.fresh = true;
    else throw new UsageError(`Unknown flag: ${flag}\n\n${usage}`);
  }
  return opts;
}

main(process.argv.slice(2)).catch((err: unknown) => {
  if (err instanceof UsageError) {
    console.error(err.message);
    process.exit(2);
  }
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
