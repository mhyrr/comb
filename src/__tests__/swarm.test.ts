import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { Run } from "../claude";
import {
  CLAIM_TTL_MS, flatten, formatTree, frameGoal, freeClaims, listSwarms, newSwarm, parseRun, pickable, protocolText,
  readRuns, runSwarm, scanTree, slugFor,
} from "../swarm";

let home: string;
const noWait = async () => {};
const NOW = new Date("2026-12-13T12:00:00Z");

beforeEach(async () => { home = await realpath(await mkdtemp(join(tmpdir(), "comb-swarm-"))); });
afterEach(async () => { await rm(home, { recursive: true, force: true }); });

/** Makes a problem folder with the given state files. */
async function problem(dir: string, files: Record<string, string> = {}) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "problem.md"), files["problem.md"] ?? "A statement.\n\n## Check\n\n`true`\n");
  for (const [name, text] of Object.entries(files)) if (name !== "problem.md") await writeFile(join(dir, name), text);
}

/**
 * A stand-in for `claude -p` and `git`. Each agent run calls `act` with the
 * agent's id, so a test scripts what the swarm's agents do to the folder.
 */
function fakeRunner(act: (agent: string, call: number) => Promise<string> | string) {
  const calls: { argv: string[]; cwd: string; stdin?: string }[] = [];
  let n = 0;
  const run: Run = async (argv, opts) => {
    calls.push({ argv, cwd: opts.cwd, stdin: opts.stdin });
    if (argv[0] === "git") {
      if (argv.includes("worktree") && argv.includes("add")) await mkdir(argv[argv.indexOf("--detach") + 1]!, { recursive: true });
      return { code: 0, stdout: "", stderr: "" };
    }
    const agent = opts.stdin?.match(/You are agent (\S+)/)?.[1] ?? "frame";
    const line = await act(agent, n++);
    return {
      code: 0, stderr: "",
      stdout: JSON.stringify({ type: "result", is_error: false, num_turns: 7, total_cost_usd: 0.25, result: `Did it.\n${line}`, usage: { input_tokens: 10, cache_creation_input_tokens: 2000, cache_read_input_tokens: 30000, output_tokens: 400 } }),
    };
  };
  return { run, calls };
}

describe("the folder", () => {
  test("a new swarm holds the protocol, the goal in the user's words, and free space", async () => {
    const { run } = fakeRunner(() => "");
    const { dir, meta } = await newSwarm({ goal: "Connect an Instagram account to Dash!", home, now: NOW, run });
    expect(meta.slug).toBe("2026-12-13-connect-an-instagram-account-to-dash");
    expect(dir).toBe(join(home, "swarms", meta.slug));
    expect(await readFile(join(dir, "goal", "problem.md"), "utf-8")).toContain("Connect an Instagram account to Dash!");
    expect(await readFile(join(dir, "PROTOCOL.md"), "utf-8")).not.toContain("Landing work");
    expect(existsSync(join(dir, "scratch"))).toBe(true);
    // The same goal on the same day gets its own folder.
    expect((await newSwarm({ goal: "Connect an Instagram account to Dash!", home, now: NOW, run })).meta.slug).toBe(`${meta.slug}-2`);
  });

  test("with a repo, the swarm gets a branch and the protocol says how to land on it", async () => {
    const { run, calls } = fakeRunner(() => "");
    const { dir, meta } = await newSwarm({ goal: "Fix the parser", repo: "/repo", home, now: NOW, run });
    expect(meta.branch).toBe("swarm/2026-12-13-fix-the-parser");
    expect(calls[0]!.argv).toEqual(["git", "-C", "/repo", "branch", meta.branch!, "HEAD"]);
    const protocol = await readFile(join(dir, "PROTOCOL.md"), "utf-8");
    expect(protocol).toContain(`git push . HEAD:refs/heads/${meta.branch}`);
    expect(protocol).not.toContain("{{");
  });

  test("slugs stay short and the protocol leaves no placeholder", () => {
    expect(slugFor("  ", "2026-12-13")).toBe("2026-12-13-swarm");
    expect(slugFor("a ".repeat(80), "2026-12-13").length).toBeLessThanOrEqual(60);
    expect(protocolText(null)).not.toContain("{{");
  });
});

describe("what an agent may pick", () => {
  test("a parent waits for its pieces, `after` waits for a sibling, and a solved problem waits to be confirmed", async () => {
    const dir = join(home, "s");
    await problem(join(dir, "goal"));
    await problem(join(dir, "goal", "token"), { done: "a02" });
    await problem(join(dir, "goal", "fetch"), { solved: "a03" });
    await problem(join(dir, "goal", "join"), { "problem.md": "Join them.\nafter: fetch\n" });
    await problem(join(dir, "goal", "account"), { "needs-human": "Create the developer account." });
    await problem(join(dir, "goal", "old-cut"), { dropped: "false" });
    await mkdir(join(dir, "goal", "not-a-problem"));

    const root = await scanTree(dir);
    expect(flatten(root).map((p) => `${p.path}:${p.state}`)).toEqual([
      "goal:open", "goal/account:needs-human", "goal/fetch:solved", "goal/join:open", "goal/old-cut:dropped", "goal/token:done",
    ]);
    // Only the solved one: goal has open pieces, join waits for fetch, account needs the user.
    expect(pickable(root).map((p) => p.path)).toEqual(["goal/fetch"]);

    await writeFile(join(dir, "goal", "fetch", "done"), "a04");
    await rm(join(dir, "goal", "account", "needs-human"));
    await writeFile(join(dir, "goal", "account", "done"), "a05");
    expect(pickable(await scanTree(dir)).map((p) => p.path)).toEqual(["goal/join"]);
    await writeFile(join(dir, "goal", "join", "done"), "a06");
    // Every piece is closed, so the goal itself is the problem left: someone must run its check.
    expect(pickable(await scanTree(dir)).map((p) => p.path)).toEqual(["goal"]);
  });

  test("a claim is freed when it is too old or when its agent from this run has exited", async () => {
    const dir = join(home, "s");
    const at = (ms: number) => new Date(NOW.getTime() - ms).toISOString();
    await problem(join(dir, "goal"), { claim: `a01 ${at(60_000)}` });
    await problem(join(dir, "goal", "old"), { claim: `x9 ${at(CLAIM_TTL_MS + 1000)}` });
    await problem(join(dir, "goal", "exited"), { claim: `a02 ${at(60_000)}` });
    await problem(join(dir, "goal", "foreign"), { claim: `x8 ${at(60_000)}` });

    const freed = await freeClaims(dir, await scanTree(dir), new Set(["a01"]), new Set(["a01", "a02"]), NOW.getTime());
    expect(freed.sort()).toEqual(["goal/exited", "goal/old"]);
    const after = await scanTree(dir);
    expect(flatten(after).filter((p) => p.claim).map((p) => p.path).sort()).toEqual(["goal", "goal/foreign"]);
    expect(formatTree(after)).toContain("goal  [claimed by a01]");
  });
});

describe("reading a run", () => {
  test("cost, tokens and the closing SWARM line come from claude's JSON", () => {
    const out = parseRun(JSON.stringify({ type: "result", total_cost_usd: 0.4, num_turns: 12, result: "notes\nSWARM goal/fetch solved\n", usage: { input_tokens: 5, output_tokens: 6, cache_read_input_tokens: 7, cache_creation_input_tokens: 8 } }));
    expect(out).toMatchObject({ usd: 0.4, turns: 12, problem: "goal/fetch", outcome: "solved", tokens: { input: 5, output: 6, cacheRead: 7, cacheWrite: 8 } });
  });

  test("a run that printed nothing useful is unpriced and has no outcome", () => {
    expect(parseRun("Killed")).toMatchObject({ usd: null, problem: "?", outcome: "?" });
  });
});

describe("the loop", () => {
  async function swarm(goal = "Make it work", repo: string | null = null) {
    const setup = fakeRunner(() => "");
    return (await newSwarm({ goal, repo, home, now: NOW, run: setup.run })).dir;
  }

  test("the confirm step writes only through one agent and starts no swarm", async () => {
    const dir = await swarm();
    const { run, calls } = fakeRunner(() => "SWARM goal framed");
    const frame = await frameGoal(dir, { run, claude: "claude" });
    expect(frame).toMatchObject({ role: "frame", model: "opus", outcome: "framed", usd: 0.25 });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.argv.slice(0, 6)).toEqual(["claude", "-p", "--output-format", "json", "--add-dir", dir]);
    expect(calls[0]!.stdin).toContain("Do not do the work.");
  });

  test("one agent solves, a different agent confirms, and the swarm stops with the cost", async () => {
    const dir = await swarm();
    const goal = join(dir, "goal");
    const { run } = fakeRunner(async (agent) => {
      if (!existsSync(join(goal, "solved"))) {
        await writeFile(join(goal, "solved"), agent);
        return "SWARM goal solved";
      }
      expect(await readFile(join(goal, "solved"), "utf-8")).not.toBe(agent);
      await writeFile(join(goal, "done"), agent);
      return "SWARM goal confirmed";
    });
    const lines: string[] = [];
    const { stop, report } = await runSwarm(dir, { agents: 3 }, { run, claude: "claude", wait: noWait, log: (l) => lines.push(l) });

    expect(stop).toBe("done");
    expect((await readRuns(dir)).map((r) => `${r.agent} ${r.outcome}`)).toEqual(["a01 solved", "a02 confirmed"]);
    expect(report).toContain("2 runs, $0.50");
    expect(report).toContain("| a02 | sonnet | goal | confirmed |");
    expect(await readFile(join(dir, "report.md"), "utf-8")).toBe(report);
    expect(existsSync(join(dir, "running"))).toBe(false);
    expect(await listSwarms(home)).toContain("done  1/1 problems done  2 runs  $0.50");
  });

  test("it never starts more agents than there are problems to pick", async () => {
    const dir = await swarm();
    let live = 0;
    let most = 0;
    const { run } = fakeRunner(async (agent) => {
      most = Math.max(most, ++live);
      await writeFile(join(dir, "goal", "claim"), `${agent} ${new Date().toISOString()}`);
      await new Promise((r) => setTimeout(r, 20));
      await writeFile(join(dir, "goal", "done"), agent);
      await rm(join(dir, "goal", "claim"));
      live--;
      return "SWARM goal confirmed";
    });
    await runSwarm(dir, { agents: 5, pollMs: 5 }, { run, claude: "claude", wait: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5))) });
    expect(most).toBe(1);
  });

  test("when only the user's steps are left, it stops and says so", async () => {
    const dir = await swarm();
    const { run } = fakeRunner(async () => {
      await writeFile(join(dir, "goal", "needs-human"), "Create the developer account.");
      return "SWARM goal needs-human";
    });
    const { stop, report } = await runSwarm(dir, {}, { run, claude: "claude", wait: noWait });
    expect(stop).toBe("waiting");
    expect(report).toContain("- goal/needs-human");
  });

  test("three agents in a row that move nothing stop the swarm", async () => {
    const dir = await swarm();
    const { run, calls } = fakeRunner(() => "SWARM - nothing");
    const { stop } = await runSwarm(dir, { agents: 1 }, { run, claude: "claude", wait: noWait });
    expect(stop).toBe("stuck");
    expect(calls).toHaveLength(3);
  });

  test("the run limit and the cost limit stop it", async () => {
    const stuckNotes = () => "SWARM goal stuck";
    const a = await swarm("first");
    expect((await runSwarm(a, { agents: 1, maxRuns: 2 }, { run: fakeRunner(stuckNotes).run, claude: "claude", wait: noWait })).stop).toBe("runs");
    expect(await readRuns(a)).toHaveLength(2);
    const b = await swarm("second");
    expect((await runSwarm(b, { agents: 1, maxUsd: 0.6 }, { run: fakeRunner(stuckNotes).run, claude: "claude", wait: noWait })).stop).toBe("usd");
    expect(await readRuns(b)).toHaveLength(3); // $0.25 each: the third run crosses $0.60
  });

  test("with a repo, each agent works in its own copy, which is removed after", async () => {
    const dir = await swarm("Fix it", "/repo");
    const { run, calls } = fakeRunner(async (agent) => {
      await writeFile(join(dir, "goal", "done"), agent);
      return "SWARM goal confirmed";
    });
    await runSwarm(dir, {}, { run, claude: "claude", wait: noWait });
    const tree = join(dir, "trees", "a01");
    const gitCalls = calls.filter((c) => c.argv[0] === "git").map((c) => c.argv.slice(3).join(" "));
    expect(gitCalls).toEqual([`worktree add --detach ${tree} swarm/2026-12-13-fix-it`, `worktree remove --force ${tree}`]);
    expect(calls.find((c) => c.argv[1] === "-p")!.cwd).toBe(tree);
  });

  test("a second run of the same swarm is refused while the first is alive", async () => {
    const dir = await swarm();
    await writeFile(join(dir, "running"), String(process.pid));
    await expect(runSwarm(dir, {}, { run: fakeRunner(() => "").run, claude: "claude", wait: noWait })).rejects.toThrow("already running");
  });
});
