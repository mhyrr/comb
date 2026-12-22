/**
 * `comb land <pr>` (D37): every software check that must pass before a PR may
 * merge without Greg, each printed with its result. A dry run: this module
 * has no merge to call, on GitHub or in anyone's checkout. The one `git
 * merge` in it runs in a throwaway copy, to test the PR as it would land.
 */
import { rmSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { authorityFor, type LandRow } from "./authority";
import { childEnv, runProcess, type Run } from "./claude";
import { UsageError } from "./errors";
import { GH_TIMEOUT_MS, plainEnv, repoForPath, withoutGit, withTimeout } from "./github";
import { readPull, type PullState } from "./merge";
import { listItems, pullRef } from "./queue";
import { isReady } from "./ready";
import { noteShadow, readShadow } from "./shadow";

export const CHECK_TIMEOUT_MS = 15 * 60_000;
export const CHECKS = ["row", "open", "base", "size", "paths", "verdict", "local", "check"] as const;
export type CheckName = (typeof CHECKS)[number];
/** `skipped`: not run, because an earlier check failed. It has not passed either. */
export type Check = { name: CheckName; ok: boolean; says: string; skipped?: true };
export type LandReport = { ref: string; commit: string | null; project: string | null; checks: Check[]; ok: boolean };

export type LandOpts = {
  home?: string;
  gh: string | null;
  projects: { name: string; path: string }[];
  run?: Run;
  /** Runs the row's check command, and stops it when it takes too long. */
  runCheck?: Run;
  now?: Date;
};

export async function landChecks(pr: string, o: LandOpts): Promise<LandReport> {
  const at = pullRef(pr);
  if (!at) throw new UsageError("Name a PR: its link, or owner/repo#12.");
  if (!o.gh) throw new UsageError("gh is not installed, so the PR cannot be read.");
  const gh = o.gh;
  const run = o.run ?? runProcess;
  const now = o.now ?? new Date();
  const call = async (argv: string[], cwd = process.cwd(), ms = GH_TIMEOUT_MS) => {
    const r = await withTimeout(run(argv, { cwd, env: plainEnv() }), ms, `${argv[0]} timed out`);
    if (r.code !== 0) throw new Error(lastLine(r.stderr) || `${argv[0]} exited ${r.code}`);
    return r.stdout.trim();
  };
  const checks: Check[] = [];
  /** A check that cannot be made has not passed. */
  const check = async (name: CheckName, f: () => Promise<[boolean, string]>) => {
    try {
      const [ok, says] = await f();
      checks.push({ name, ok, says });
    } catch (err) {
      checks.push({ name, ok: false, says: `could not be checked: ${text(err)}` });
    }
  };

  let project: { name: string; path: string } | null = null;
  for (const p of o.projects) {
    const r = await repoForPath(p.path, run);
    if (!("repo" in r) || r.repo.toLowerCase() !== at.repo.toLowerCase()) continue;
    if (project) { project = null; break; } // two projects in one repo: which one's row?
    project = p;
  }

  const standing = authorityFor("land", project?.name ?? null, o.home, now, o.projects.map((p) => p.name));
  const row: LandRow | null = standing.mode === "ask" ? null : standing.row;
  await check("row", async () => (standing.mode === "ask" ? [false, standing.why] : [true, `land in ${project!.name}, ${standing.mode}, until ${standing.row.expires}`]));

  let pull: PullState | null = null;
  await check("open", async () => {
    pull = await readPull(gh, at.repo, at.number, run);
    if (pull.state !== "OPEN") return [false, `the PR is ${pull.state.toLowerCase()}`];
    if (pull.fork) return [false, "it comes from a fork, and comb runs no code from one"];
    return pull.blocked ? [false, pull.blocked] : [true, "open, and GitHub can merge it"];
  });
  const seen = pull as PullState | null;
  const head = seen?.head ?? null;
  const base = seen?.base ?? null;

  await check("base", async () => {
    const main = await call([gh, "api", `repos/${at.repo}`, "--jq", ".default_branch"]);
    return [!!base && base === main, base === main ? `merges into ${main}` : `merges into ${base ?? "an unknown branch"}, not ${main}`];
  });

  let changed: Changed[] | null = null;
  const files = async () => (changed ??= await changedFiles(gh, at, call));
  await check("size", async () => {
    if (!row) return [false, "no row sets a limit"];
    const uncounted = (await files()).find((f) => f.lines === null);
    if (uncounted) return [false, `GitHub counts no lines in ${uncounted.path}: it is binary, or only its mode changed`];
    const lines = (await files()).reduce((n, f) => n + f.lines!, 0);
    return [lines <= row.maxLines, `${lines} lines changed, of ${row.maxLines} allowed`];
  });
  await check("paths", async () => {
    if (!row) return [false, "no row names the paths to leave alone"];
    const hit = [...new Set((await files()).map((f) => f.path).filter((p) => row.never.some((g) => covers(g, p))))];
    return [!hit.length, hit.length ? `touches ${hit.slice(0, 3).join(", ")}${hit.length > 3 ? ` and ${hit.length - 3} more` : ""}` : "touches no protected path"];
  });

  const cards = (await listItems(o.home, Infinity)).filter((q) => q.result?.toLowerCase() === at.ref.toLowerCase() && q.status !== "withdrawn");
  await check("verdict", async () => {
    const q = cards.find((c) => isReady(c) && !c.dropped);
    if (!cards.length) return [false, "no card has this PR"];
    if (!q) return [false, "no agent's check stands on its card"];
    if (q.readySha !== head) return [false, `the check was of ${q.readySha?.slice(0, 7)}, and the PR is now at ${head?.slice(0, 7)}`];
    if (readShadow(q.id, o.home)?.refused.some((x) => x.commit === head)) return [false, "Greg refused this commit"];
    if (q.readyInto !== base) return [false, `the check was against ${q.readyInto}, and the PR merges into ${base}`];
    const by = q.ready!.split(" ")[1]!.replace(/:$/, "");
    return [by !== q.resultBy, by !== q.resultBy ? `${by} checked this commit` : `${by} built it too`];
  });

  // The last two need a copy. It borrows the checkout's objects and leaves the checkout alone.
  const dir = project && head && base ? await mkdtemp(join(tmpdir(), "comb-land-")) : null;
  // Told to stop (an agent's shell call that ran too long): take the check command and the copy along.
  const stop = () => {
    for (const pid of running) killGroup(pid);
    if (dir) rmSync(dir, { recursive: true, force: true });
    process.exit(143);
  };
  for (const sig of STOPS) process.on(sig, stop);
  try {
    const copy = join(dir ?? "", "copy");
    const git = (...args: string[]) => call(["git", "-C", copy, "-c", "user.name=comb", "-c", "user.email=comb@localhost", "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgsign=false", ...args], dir!, 5 * 60_000);
    let made: Promise<void> | null = null;
    const copied = () => (made ??= (async () => {
      if (!dir || !project) throw new Error("no project folder with this repo, or no commit");
      const url = await call(["git", "-C", project.path, "remote", "get-url", "origin"]);
      await call(["git", "clone", "-q", "--shared", "--no-checkout", project.path, copy], dir);
      await git("fetch", "-q", "--no-tags", url, `+refs/heads/${base}:refs/comb/base`, `+refs/pull/${at.number}/head:refs/comb/head`);
      if ((await git("rev-parse", "refs/comb/head")) !== head) throw new Error("the PR moved while it was being checked");
    })());
    await check("local", async () => {
      await copied();
      const mine = await run(["git", "-C", project!.path, "rev-parse", "-q", "--verify", `refs/heads/${base}`], { cwd: project!.path, env: plainEnv() });
      if (mine.code !== 0 && mine.code !== 1) throw new Error(lastLine(mine.stderr) || `git exited ${mine.code}`);
      if (mine.code === 1) return [true, `the checkout has no local ${base}`];
      const n = Number(await git("rev-list", "--count", `refs/comb/base..${mine.stdout.trim()}`));
      return [n === 0, n === 0 ? `the checkout's ${base} has nothing unpushed` : `the checkout's ${base} has ${n} commit${n === 1 ? "" : "s"} GitHub does not have`];
    });
    // Last, and only when all the rest passed: it runs the PR's own code.
    if (!row || checks.some((c) => !c.ok)) checks.push({ name: "check", ok: false, skipped: true, says: "not run, because another check failed" });
    else await check("check", async () => {
      await copied();
      await git("checkout", "-q", "--detach", "refs/comb/base");
      await git("merge", "-q", "--no-ff", "--no-edit", "refs/comb/head");
      const r = await (o.runCheck ?? stopLate(CHECK_TIMEOUT_MS))(["/bin/sh", "-c", row.check], { cwd: copy, env: { ...withoutGit(childEnv()), GIT_TERMINAL_PROMPT: "0" } });
      const last = lastLine(r.stdout) || lastLine(r.stderr);
      return [r.code === 0, `\`${row.check}\` on the PR merged with ${base}: ${r.code === 0 ? "passed" : `exited ${r.code}`}${last ? ` (${last})` : ""}`];
    });
  } finally {
    for (const sig of STOPS) process.off(sig, stop);
    if (dir) await rm(dir, { recursive: true, force: true });
  }

  const report = { ref: at.ref, commit: head, project: project?.name ?? null, checks, ok: checks.length === CHECKS.length && checks.every((c) => c.ok) };
  // Beside the agent's verdict, for the score. Only on a card whose verdicts are already recorded.
  if (head) for (const q of cards) noteShadow(q.id, (s) => { s.software.push({ at: now.toISOString(), commit: head, failed: checks.filter((c) => !c.ok && !c.skipped).map((c) => c.name) }); }, o.home);
  return report;
}

type Changed = { path: string; lines: number | null };

/** Every path a PR touches, a renamed file's old one too. `lines` is null where GitHub counts none. */
async function changedFiles(gh: string, at: { repo: string; number: number }, call: (argv: string[]) => Promise<string>): Promise<Changed[]> {
  const total = Number(await call([gh, "api", `repos/${at.repo}/pulls/${at.number}`, "--jq", ".changed_files"]));
  const out = (await call([gh, "api", "--paginate", `repos/${at.repo}/pulls/${at.number}/files?per_page=100`, "--jq", ".[] | [.changes, .filename, .previous_filename, .status] | @json"]))
    .split("\n").filter(Boolean).map((l) => JSON.parse(l) as [number, string, string | null, string]);
  if (!Number.isInteger(total) || out.length !== total) throw new Error(`GitHub listed ${out.length} of ${total} changed files`); // it lists 3,000 at most
  return out.flatMap(([n, path, was, status]) => [{ path, lines: n === 0 && status !== "renamed" ? null : n }, ...(was ? [{ path: was, lines: 0 }] : [])]);
}

/**
 * Whether a `never` entry covers a path: the path itself, a folder above it,
 * or a glob that matches either. A name without a slash counts in every
 * folder. Case does not matter, because macOS does not see it.
 */
export function covers(entry: string, path: string): boolean {
  const p = path.toLowerCase();
  const e = entry.toLowerCase().replace(/^(\.?\/)+/, "").replace(/\/+$/, "");
  if (e === "" || e === "." || p === e || p.startsWith(`${e}/`)) return true; // "/" and "." are the whole repo
  return [e, `${e}/**`, ...(e.includes("/") ? [] : [`**/${e}`, `**/${e}/**`])].some((g) => new Bun.Glob(g).match(p));
}

const STOPS = ["SIGTERM", "SIGINT", "SIGHUP"] as const;
/** Check commands running now, by process group. */
const running = new Set<number>();
const killGroup = (pid: number) => { try { process.kill(-pid, "SIGKILL"); } catch { /* intentional: nothing in it is left */ } };

/** Runs in its own process group, so whatever the command started stops with it: when it is late, and when it ends. */
export const stopLate = (ms: number): Run => async (argv, o) => {
  const p = Bun.spawn(argv, { cwd: o.cwd, env: o.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", detached: true });
  running.add(p.pid);
  let late = false;
  const t = setTimeout(() => { late = true; killGroup(p.pid); }, ms);
  try {
    const out = Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const code = await p.exited;
    killGroup(p.pid);
    const [stdout, stderr] = await out;
    return late ? { code: code || 1, stdout: `stopped after ${Math.round(ms / 60_000)} minutes`, stderr } : { code, stdout, stderr };
  } finally {
    clearTimeout(t);
    running.delete(p.pid);
  }
};

const NAMES: Record<CheckName, string> = {
  row: "Allowed", open: "Mergeable", base: "Main branch", size: "Size", paths: "Paths", verdict: "Agent's check", local: "Your checkout", check: "Tests",
};

export function formatLand(r: LandReport): string {
  const failed = r.checks.filter((c) => !c.ok && !c.skipped).length;
  return [
    `${r.ref}${r.commit ? ` at ${r.commit.slice(0, 7)}` : ""}`,
    ...r.checks.map((c) => `  ${c.ok ? "pass" : c.skipped ? " -- " : "FAIL"}  ${NAMES[c.name].padEnd(14)} ${c.says}`),
    r.ok ? "Every check passed. Nothing was merged: this is a dry run." : `${failed} check${failed === 1 ? "" : "s"} failed, so this would wait for you. Nothing was merged: this is a dry run.`,
  ].join("\n");
}

const lastLine = (s: string) => (s.trim().split("\n").at(-1) ?? "").trim().slice(0, 160);
const text = (err: unknown) => lastLine(err instanceof Error ? err.message : String(err));
