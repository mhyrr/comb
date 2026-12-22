/**
 * comb swarm: many identical agents on one goal, with a folder as their only
 * shared memory. A problem is a folder; a sub-problem is a folder inside it.
 * The rules the agents follow are one page (templates/swarm-protocol.md),
 * copied into each swarm as PROTOCOL.md.
 *
 * This module holds no opinion about how a goal is solved. It reads the
 * folder, starts agents while there is something to pick, frees claims that
 * nobody holds, counts the cost, and stops.
 */
import { existsSync } from "node:fs";
import { appendFile, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";

import PROTOCOL from "../templates/swarm-protocol.md" with { type: "text" };
import { childEnv, findClaudeBin, type Run } from "./claude";
import { UsageError } from "./errors";
import { resolveCombHome } from "./paths";

export const CLAIM_TTL_MS = 30 * 60_000;
const STATE_FILES = ["done", "dropped", "needs-human", "claim", "solved"] as const;

export type SwarmMeta = { slug: string; goal: string; created: string; repo: string | null; branch: string | null };

export type ProblemState = "open" | "claimed" | "solved" | "done" | "dropped" | "needs-human";
export type Problem = {
  /** Path from the swarm folder, e.g. `goal/store-token`. */
  path: string;
  state: ProblemState;
  claim: { agent: string; at: number } | null;
  after: string[];
  children: Problem[];
};

export type AgentRun = {
  agent: string;
  role: "frame" | "agent";
  model: string;
  started: string;
  minutes: number;
  /** What Claude Code priced the run at. On a subscription this is the API-equivalent figure. */
  usd: number | null;
  tokens: { input: number; cacheWrite: number; cacheRead: number; output: number };
  turns: number | null;
  problem: string;
  outcome: string;
  error?: string;
};

export type StopReason = "done" | "waiting" | "stuck" | "runs" | "usd";

export function swarmsDir(home: string = resolveCombHome()): string {
  return join(home, "swarms");
}

export function slugFor(goal: string, date: string): string {
  const words = goal.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim().split(" ").filter(Boolean).slice(0, 6).join("-");
  return `${date}-${words || "swarm"}`.slice(0, 60).replace(/-+$/, "");
}

const LANDING = `
## Landing work

You are in your own copy of the repo, at the tip of branch \`{{branch}}\`.
Every agent has its own copy.

- Your work counts only when it is on \`{{branch}}\`. Your copy is deleted
  when you stop, with anything you did not land.
- To land: commit, run \`git merge {{branch}}\`, run the check again, then
  \`git push . HEAD:refs/heads/{{branch}}\`. If the push is refused, another
  agent landed first: merge and push again.
- Land before you write \`solved\`.
- To confirm a problem, run its check in your copy. It is already at the tip.
`;

export function protocolText(branch: string | null): string {
  return PROTOCOL.replace("{{landing}}", branch ? LANDING.replaceAll("{{branch}}", branch) : "").trimEnd() + "\n";
}

async function git(run: Run, repo: string, args: string[]): Promise<string> {
  const res = await run(["git", "-C", repo, ...args], { cwd: repo, env: childEnv() });
  if (res.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr.trim() || res.stdout.trim()}`);
  return res.stdout.trim();
}

/** Makes the swarm's folder. With a repo, also a branch at its HEAD for the agents to land on. */
export async function newSwarm(opts: { goal: string; repo?: string | null; home?: string; now?: Date; run: Run }): Promise<{ dir: string; meta: SwarmMeta }> {
  const goal = opts.goal.trim();
  if (!goal) throw new UsageError("A swarm needs a goal.");
  const root = swarmsDir(opts.home);
  const created = (opts.now ?? new Date()).toISOString();
  const base = slugFor(goal, created.slice(0, 10));
  let slug = base;
  for (let n = 2; existsSync(join(root, slug)); n++) slug = `${base}-${n}`;
  const dir = join(root, slug);
  const repo = opts.repo ?? null;
  const branch = repo ? `swarm/${slug}` : null;
  if (repo && branch) await git(opts.run, repo, ["branch", branch, "HEAD"]);
  await mkdir(join(dir, "goal"), { recursive: true });
  await mkdir(join(dir, "scratch"), { recursive: true });
  const meta: SwarmMeta = { slug, goal, created, repo, branch };
  await writeFile(join(dir, "swarm.json"), `${JSON.stringify(meta, null, 2)}\n`);
  await writeFile(join(dir, "PROTOCOL.md"), protocolText(branch));
  await writeFile(join(dir, "goal", "problem.md"), `# Goal\n\n${goal}\n\n## Check\n\n(not written yet)\n`);
  return { dir, meta };
}

export async function readMeta(dir: string): Promise<SwarmMeta> {
  if (!existsSync(join(dir, "swarm.json"))) throw new UsageError(`No swarm at ${dir}. List them with: comb swarm list`);
  return JSON.parse(await readFile(join(dir, "swarm.json"), "utf-8")) as SwarmMeta;
}

async function readProblem(swarmDir: string, dir: string): Promise<Problem> {
  const has = (f: string) => existsSync(join(dir, f));
  let claim: Problem["claim"] = null;
  if (has("claim")) {
    const [agent = "?", at = ""] = (await readFile(join(dir, "claim"), "utf-8")).trim().split(/\s+/);
    const parsed = Date.parse(at);
    claim = { agent, at: Number.isNaN(parsed) ? (await stat(join(dir, "claim"))).mtimeMs : parsed };
  }
  const state = (STATE_FILES.find(has) ?? "open") as (typeof STATE_FILES)[number] | "open";
  const text = has("problem.md") ? await readFile(join(dir, "problem.md"), "utf-8") : "";
  const after = [...text.matchAll(/^after:\s*(.+)$/gim)].flatMap((m) => m[1]!.split(",")).map((s) => s.trim()).filter(Boolean);
  const children: Problem[] = [];
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => a.name.localeCompare(b.name))) {
    if (entry.isDirectory() && existsSync(join(dir, entry.name, "problem.md"))) children.push(await readProblem(swarmDir, join(dir, entry.name)));
  }
  return { path: relative(swarmDir, dir), state: state === "claim" ? "claimed" : state, claim, after, children };
}

export function scanTree(swarmDir: string): Promise<Problem> {
  return readProblem(swarmDir, join(swarmDir, "goal"));
}

export function flatten(p: Problem): Problem[] {
  return [p, ...p.children.flatMap(flatten)];
}

const closed = (p: Problem) => p.state === "done" || p.state === "dropped";

/** Problems an agent could pick now: to solve (open) or to confirm (solved). */
export function pickable(root: Problem): Problem[] {
  const out: Problem[] = [];
  const walk = (p: Problem, siblings: Problem[]) => {
    const waits = p.after.some((name) => siblings.some((s) => s.path.endsWith(`/${name}`) && !closed(s)));
    if ((p.state === "open" || p.state === "solved") && p.children.every(closed) && !waits) out.push(p);
    for (const c of p.children) walk(c, p.children);
  };
  walk(root, []);
  return out;
}

/** Deletes claims older than the limit, and claims of this run's agents that have exited. */
export async function freeClaims(swarmDir: string, root: Problem, live: Set<string>, ours: Set<string>, now: number): Promise<string[]> {
  const freed: string[] = [];
  for (const p of flatten(root)) {
    if (!p.claim) continue;
    const exited = ours.has(p.claim.agent) && !live.has(p.claim.agent);
    if (exited || now - p.claim.at > CLAIM_TTL_MS) {
      await rm(join(swarmDir, p.path, "claim"), { force: true });
      freed.push(p.path);
    }
  }
  return freed;
}

/** Reads `claude -p --output-format json`'s result, and the agent's closing `SWARM <problem> <outcome>` line. */
export function parseRun(stdout: string): Pick<AgentRun, "usd" | "tokens" | "turns" | "problem" | "outcome"> & { text: string; isError: boolean } {
  let env: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(stdout) as unknown;
    env = (Array.isArray(parsed) ? parsed.findLast((e) => (e as { type?: string })?.type === "result") : parsed) as Record<string, unknown> ?? {};
  } catch {
    // intentional: a killed or failed run prints no JSON; the caller records the error
  }
  const u = (env.usage ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === "number" ? v : 0);
  const text = typeof env.result === "string" ? env.result : "";
  const last = [...text.matchAll(/^SWARM\s+(\S+)\s+([a-z-]+)\s*$/gim)].at(-1);
  return {
    usd: typeof env.total_cost_usd === "number" ? env.total_cost_usd : null,
    tokens: { input: n(u.input_tokens), cacheWrite: n(u.cache_creation_input_tokens), cacheRead: n(u.cache_read_input_tokens), output: n(u.output_tokens) },
    turns: typeof env.num_turns === "number" ? env.num_turns : null,
    problem: last?.[1] ?? "?",
    outcome: last?.[2]?.toLowerCase() ?? "?",
    text,
    isError: env.is_error === true,
  };
}

export type SwarmDeps = {
  run: Run;
  claude?: string;
  wait?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (line: string) => void;
};

async function runClaude(deps: SwarmDeps, spec: { agent: string; role: AgentRun["role"]; model: string; cwd: string; swarmDir: string; prompt: string }): Promise<AgentRun> {
  const now = deps.now ?? Date.now;
  const started = now();
  // --add-dir takes a list, so a single-value flag must follow it.
  const argv = [deps.claude ?? findClaudeBin(), "-p", "--output-format", "json", "--add-dir", spec.swarmDir, "--permission-mode", "auto", "--model", spec.model];
  const base = { agent: spec.agent, role: spec.role, model: spec.model, started: new Date(started).toISOString() };
  let res;
  try {
    res = await deps.run(argv, { cwd: spec.cwd, env: childEnv(), stdin: spec.prompt });
  } catch (err) {
    return { ...base, minutes: 0, usd: null, tokens: { input: 0, cacheWrite: 0, cacheRead: 0, output: 0 }, turns: null, problem: "?", outcome: "error", error: err instanceof Error ? err.message : String(err) };
  }
  const parsed = parseRun(res.stdout);
  const failed = res.code !== 0 || parsed.isError;
  const run: AgentRun = {
    ...base,
    minutes: Math.round(((now() - started) / 60_000) * 10) / 10,
    usd: parsed.usd, tokens: parsed.tokens, turns: parsed.turns, problem: parsed.problem,
    outcome: failed ? "error" : parsed.outcome,
  };
  if (failed) run.error = (res.stderr.trim() || parsed.text || `exit ${res.code}`).slice(0, 400);
  await appendFile(join(spec.swarmDir, "runs.jsonl"), `${JSON.stringify(run)}\n`);
  return run;
}

/**
 * The confirm step. One agent turns the user's words into a goal with a
 * check, runs the check to see it fail, and stops. The user reads
 * goal/problem.md, edits it if it is wrong, and only then starts the swarm.
 */
export async function frameGoal(dir: string, deps: SwarmDeps, model = "opus"): Promise<AgentRun> {
  const meta = await readMeta(dir);
  const prompt = [
    `A swarm of agents will work on a goal. Its folder is ${dir}. Read ${dir}/PROTOCOL.md to learn what a problem and a check are.`,
    `The user's goal, in their words, is in ${dir}/goal/problem.md.${meta.repo ? ` The work happens in the repo you are in (${meta.repo}); read what you need there.` : ""}`,
    "Your one job: rewrite goal/problem.md so the swarm can start. It must hold:",
    "1. The goal, in one or two exact sentences: what is true when it is done.",
    "2. The check: a command or procedure, and the result that shows the goal is met. Any agent must be able to run it.",
    "3. What the check gives today. Run it now. It should fail; record how. If it passes, say so plainly.",
    "4. What you assumed. If you cannot write an honest check, write your questions for the user instead of a weak check.",
    "Do not do the work. Do not make sub-problems. Change nothing outside goal/problem.md.",
    "End with one line: SWARM goal framed",
  ].join("\n");
  return runClaude(deps, { agent: "frame", role: "frame", model, cwd: meta.repo ?? dir, swarmDir: dir, prompt });
}

export async function readRuns(dir: string): Promise<AgentRun[]> {
  if (!existsSync(join(dir, "runs.jsonl"))) return [];
  return (await readFile(join(dir, "runs.jsonl"), "utf-8")).split("\n").filter(Boolean).map((l) => JSON.parse(l) as AgentRun);
}

export type RunOpts = { agents?: number; maxRuns?: number; maxUsd?: number | null; model?: string; pollMs?: number; staggerMs?: number };

/** Starts agents while there is something to pick. Stops on done, nothing left for an agent, or a limit. */
export async function runSwarm(dir: string, opts: RunOpts, deps: SwarmDeps): Promise<{ stop: StopReason; report: string }> {
  const meta = await readMeta(dir);
  const { agents = 3, maxRuns = 24, maxUsd = null, model = "sonnet", pollMs = 5000, staggerMs = 4000 } = opts;
  const wait = deps.wait ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const log = deps.log ?? (() => {});

  const lock = join(dir, "running");
  if (existsSync(lock)) {
    const pid = Number(await readFile(lock, "utf-8"));
    let alive = false;
    try { process.kill(pid, 0); alive = true; } catch { /* intentional: the process that wrote the lock is gone */ }
    if (alive) throw new UsageError(`This swarm is already running (pid ${pid}).`);
  }
  await writeFile(lock, String(process.pid));

  const prior = (await readRuns(dir)).filter((r) => r.role === "agent").length;
  const active = new Map<string, Promise<void>>();
  const ours = new Set<string>();
  const unclaimed = new Set<string>(); // started, not yet seen holding a claim
  let started = 0;
  let idle = 0; // agents in a row that found nothing to do
  let spent = 0;
  let ended = 0;
  let stop: StopReason;

  const launch = (agent: string) => {
    ours.add(agent);
    unclaimed.add(agent);
    const job = (async () => {
      let cwd = dir;
      const tree = join(dir, "trees", agent);
      if (meta.repo && meta.branch) {
        await mkdir(join(dir, "trees"), { recursive: true });
        await git(deps.run, meta.repo, ["worktree", "add", "--detach", tree, meta.branch]);
        cwd = tree;
      }
      const prompt = `You are agent ${agent} in a swarm. The swarm's folder is ${dir}. Read ${dir}/PROTOCOL.md and take one turn.${meta.repo ? ` You are in your own copy of the repo, at the tip of ${meta.branch}.` : ""}`;
      const run = await runClaude(deps, { agent, role: "agent", model, cwd, swarmDir: dir, prompt });
      if (cwd !== dir) await git(deps.run, meta.repo!, ["worktree", "remove", "--force", tree]).catch((e: unknown) => log(`could not remove ${tree}: ${e instanceof Error ? e.message : e}`));
      spent += run.usd ?? 0;
      idle = run.outcome === "nothing" || run.outcome === "error" || run.outcome === "?" ? idle + 1 : 0;
      log(`${agent}  ${run.outcome.padEnd(11)} ${run.problem}  ${run.minutes}m${run.usd === null ? "" : `  $${run.usd.toFixed(2)}`}${run.error ? `  (${run.error.split("\n")[0]})` : ""}`);
    })().catch((e: unknown) => { idle++; log(`${agent}  failed to start: ${e instanceof Error ? e.message : e}`); })
      .finally(() => { ended++; active.delete(agent); unclaimed.delete(agent); });
    active.set(agent, job);
  };

  try {
    for (;;) {
      const before = ended;
      let root = await scanTree(dir);
      const freed = await freeClaims(dir, root, new Set(active.keys()), ours, now());
      if (freed.length) root = await scanTree(dir);
      for (const p of flatten(root)) if (p.claim) unclaimed.delete(p.claim.agent);

      if (ended !== before) continue; // an agent ended during the scan, so what it wrote may be missing: look again

      if (root.state === "done") { stop = "done"; break; }
      const open = pickable(root).length - unclaimed.size;
      const overRuns = started >= maxRuns;
      const overUsd = maxUsd !== null && spent >= maxUsd;
      if (active.size === 0) {
        if (overUsd) { stop = "usd"; break; }
        if (overRuns) { stop = "runs"; break; }
        if (idle >= 3) { stop = "stuck"; break; }
        if (open <= 0) { stop = flatten(root).some((p) => p.state === "needs-human") ? "waiting" : "stuck"; break; }
      }
      if (active.size < agents && open > 0 && !overRuns && !overUsd && idle < 3) {
        launch(`a${String(prior + ++started).padStart(2, "0")}`);
        await wait(staggerMs); // two agents started together race for the same problem
        continue;
      }
      await Promise.race([...active.values(), wait(pollMs)]);
    }
    await Promise.all(active.values());
  } finally {
    await rm(lock, { force: true });
  }
  const report = formatReport(meta, await scanTree(dir), await readRuns(dir), stop);
  await writeFile(join(dir, "report.md"), report);
  return { stop, report };
}

const STOP_TEXT: Record<StopReason, string> = {
  done: "Done. The goal's check passed and a second agent confirmed it.",
  waiting: "Stopped: what is left needs you. Do the steps below, delete each `needs-human` file, and run the swarm again.",
  stuck: "Stopped: no agent found anything it could move. Read the notes; the goal or a check may need to change.",
  runs: "Stopped at the limit on agent runs. Run it again to continue.",
  usd: "Stopped at the cost limit. Run it again with a higher --max-usd to continue.",
};

export function formatTree(root: Problem): string {
  const line = (p: Problem, depth: number): string[] => [
    `${"  ".repeat(depth)}${p.path.split("/").at(-1)}  [${p.state}${p.claim ? ` by ${p.claim.agent}` : ""}]`,
    ...p.children.flatMap((c) => line(c, depth + 1)),
  ];
  return line(root, 0).join("\n");
}

export function formatReport(meta: SwarmMeta, root: Problem, runs: AgentRun[], stop: StopReason | null): string {
  const sum = (f: (r: AgentRun) => number) => runs.reduce((a, r) => a + f(r), 0);
  const usd = (v: number | null) => (v === null ? "?" : `$${v.toFixed(2)}`);
  const k = (v: number) => (v >= 1000 ? `${Math.round(v / 1000)}k` : String(v));
  const priced = runs.filter((r) => r.usd !== null);
  const byOutcome = new Map<string, { n: number; usd: number }>();
  for (const r of runs) {
    const row = byOutcome.get(r.outcome) ?? { n: 0, usd: 0 };
    byOutcome.set(r.outcome, { n: row.n + 1, usd: row.usd + (r.usd ?? 0) });
  }
  const waiting = flatten(root).filter((p) => p.state === "needs-human").map((p) => `- ${p.path}/needs-human`);
  return [
    `# ${meta.slug}`,
    "",
    meta.goal,
    "",
    ...(stop ? [STOP_TEXT[stop], ""] : []),
    ...(meta.branch ? [`Work is on branch \`${meta.branch}\` in ${meta.repo}.`, ""] : []),
    "## Tree",
    "",
    "```",
    formatTree(root),
    "```",
    "",
    ...(waiting.length ? ["## Needs you", "", ...waiting, ""] : []),
    "## Cost",
    "",
    `${runs.length} runs, ${usd(priced.length ? sum((r) => r.usd ?? 0) : null)}${priced.length < runs.length ? ` (${runs.length - priced.length} runs gave no price)` : ""}, ${Math.round(sum((r) => r.minutes))} agent-minutes.`,
    `Tokens: ${k(sum((r) => r.tokens.input))} input, ${k(sum((r) => r.tokens.cacheWrite))} cache write, ${k(sum((r) => r.tokens.cacheRead))} cache read, ${k(sum((r) => r.tokens.output))} output.`,
    "Dollars are Claude Code's own figure for each run. On a subscription they are what the API would have charged.",
    "",
    "| Outcome | Runs | Cost |",
    "|---|---|---|",
    ...[...byOutcome].sort((a, b) => b[1].usd - a[1].usd).map(([o, v]) => `| ${o} | ${v.n} | ${usd(v.usd)} |`),
    "",
    "| Agent | Model | Problem | Outcome | Minutes | Turns | Cost |",
    "|---|---|---|---|---|---|---|",
    ...runs.map((r) => `| ${r.agent} | ${r.model} | ${r.problem} | ${r.outcome} | ${r.minutes} | ${r.turns ?? "?"} | ${usd(r.usd)} |`),
    "",
  ].join("\n");
}

/** Every swarm, newest first, for `comb swarm list`. */
export async function listSwarms(home?: string): Promise<string> {
  const root = swarmsDir(home);
  if (!existsSync(root)) return "No swarms yet. Start one with: comb swarm \"<goal>\"";
  const rows: string[] = [];
  for (const slug of (await readdir(root)).sort().reverse()) {
    const dir = join(root, slug);
    if (!existsSync(join(dir, "swarm.json"))) continue;
    const all = flatten(await scanTree(dir));
    const runs = await readRuns(dir);
    const state = all[0]!.state === "done" ? "done" : existsSync(join(dir, "running")) ? "running" : runs.some((r) => r.role === "agent") ? "stopped" : "not started";
    rows.push(`${slug}  ${state}  ${all.filter((p) => p.state === "done").length}/${all.length} problems done  ${runs.length} runs  $${runs.reduce((a, r) => a + (r.usd ?? 0), 0).toFixed(2)}`);
  }
  return rows.length ? `${rows.join("\n")}\n\nThey live in ${root}` : "No swarms yet. Start one with: comb swarm \"<goal>\"";
}

/** A runner with a deadline: an agent that runs past its claim's life is stopped. */
export function deadlineRunner(timeoutMs = CLAIM_TTL_MS): Run {
  return async (argv, o) => {
    const proc = Bun.spawn(argv, { cwd: o.cwd, env: o.env, stdin: o.stdin === undefined ? "ignore" : new Blob([o.stdin]), stdout: "pipe", stderr: "pipe", timeout: timeoutMs });
    const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited]);
    return { code, stdout, stderr: proc.signalCode ? `${stderr}\nstopped after ${Math.round(timeoutMs / 60_000)} minutes` : stderr };
  };
}
