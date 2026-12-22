/**
 * The authority table and `comb land` (D37). The repo is real, in a temp
 * folder; GitHub is a fake gh. Every check has a case that makes it fail, and
 * nothing here can merge.
 */
import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { authorityFor, pause } from "../authority";
import { runProcess, type Run } from "../claude";
import { formatLand, landChecks, stopLate, type LandOpts } from "../land";
import { addItem, recordAnswer, updateItem } from "../queue";
import { formatScore, score } from "../score";
import { readShadow } from "../shadow";

const NOW = new Date("2026-12-28T17:00:00Z");
const ROW = { act: "land", projects: ["shop"], mode: "shadow", perNight: 1, maxLines: 100, check: "test -f new.txt && test -f base.txt", never: ["deploy/"], expires: "2027-01-08" };
const ok = { code: 0, stdout: "", stderr: "" };

let root: string, checkout: string, origin: string, head: string, home: string;
const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, "-c", "user.name=n", "-c", "user.email=e@x.test", ...args], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"] }).trim();
const commit = (file: string, text = "x") => { writeFileSync(join(checkout, file), text); git(checkout, "add", "."); git(checkout, "commit", "-m", file); };

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "comb-land-test-"));
  checkout = join(root, "shop"); origin = join(root, "origin.git");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
  execFileSync("git", ["init", "-q", "-b", "main", checkout]);
  commit("base.txt");
  git(checkout, "remote", "add", "origin", origin);
  git(checkout, "push", "-q", "origin", "main");
  git(checkout, "checkout", "-q", "-b", "fix"); commit("new.txt");
  head = git(checkout, "rev-parse", "HEAD");
  git(checkout, "push", "-q", "origin", "fix:refs/pull/6/head");
  git(checkout, "checkout", "-q", "main");
});
afterAll(async () => { await rm(root, { recursive: true, force: true }); });

let pr: Record<string, unknown>, files: [number, string, string | null][], total: number | null, calls: string[], n = 0;
beforeEach(async () => {
  home = join(root, `home${++n}`); await mkdir(home);
  table(ROW);
  calls = []; total = null;
  files = [[3, "new.txt", null]];
  pr = { state: "OPEN", headRefOid: head, baseRefName: "main", isDraft: true, mergeable: "MERGEABLE", mergeStateStatus: "DRAFT", statusCheckRollup: [] };
});
const table = (...rows: unknown[]) => writeFileSync(join(home, "config.json"), JSON.stringify({ authority: rows }));

const run: Run = async (argv, o) => {
  calls.push(argv.join(" "));
  if (argv[0] === "git") {
    if (argv.includes("get-url") && !calls.at(-2)?.startsWith("gh")) return { ...ok, stdout: "git@github.com:o/shop.git\n" };
    return runProcess(argv.map((a) => (a === "git@github.com:o/shop.git" ? origin : a)), o);
  }
  if (argv[1] === "pr") return { ...ok, stdout: JSON.stringify(pr) };
  if (argv.at(-1) === ".default_branch") return { ...ok, stdout: "main\n" };
  if (argv.at(-1) === ".changed_files") return { ...ok, stdout: `${total ?? files.length}\n` };
  if (argv.includes("--paginate")) return { ...ok, stdout: files.map((f) => JSON.stringify(f)).join("\n") };
  throw new Error(`unexpected ${argv.join(" ")}`);
};
async function card(by = "checker", commitSha = head, into = "main") {
  const { id } = await addItem({ kind: "proposal", from: "maya", title: `Fix ${n}`, action: "Start.", changes: "x", project: "shop" }, home, NOW);
  await recordAnswer(id, "go", null, home, NOW);
  await updateItem(id, { result: "o/shop#6" }, "builder", home, NOW);
  await updateItem(id, { ready: "Ran it.", commit: commitSha, into, deploys: "nothing" }, by, home, NOW);
  return id;
}
const land = (extra: Partial<LandOpts> = {}) => landChecks("https://github.com/o/shop/pull/6", { home, gh: "gh", projects: [{ name: "shop", path: checkout }], run, now: NOW, ...extra });
const failed = (r: Awaited<ReturnType<typeof land>>) => r.checks.filter((c) => !c.ok).map((c) => c.name);

test("a small checked PR passes every check, is not merged, and leaves the checkout alone", async () => {
  const id = await card();
  const before = [git(checkout, "for-each-ref"), git(checkout, "status", "--porcelain"), git(checkout, "rev-parse", "HEAD"), git(origin, "for-each-ref")];
  const left = () => readdirSync(tmpdir()).filter((f) => /^comb-land-[^t]/.test(f)).length;
  const temp = left();
  const r = await land();
  expect(failed(r)).toEqual([]);
  expect(r.ok).toBe(true);
  expect(formatLand(r)).toContain("Nothing was merged");
  expect([git(checkout, "for-each-ref"), git(checkout, "status", "--porcelain"), git(checkout, "rev-parse", "HEAD"), git(origin, "for-each-ref")]).toEqual(before);
  expect(left()).toBe(temp);
  expect(calls.filter((c) => /^gh (pr (?!view)|api .*(-X|--method|-f |-F ))/.test(c) || c.includes(" push"))).toEqual([]);
  expect(readShadow(id, home)!.software).toEqual([{ at: NOW.toISOString(), commit: head, failed: [] }]);
  expect(formatScore(await score({ home, from: "2026-12-26", to: "2027-01-08" }))).toContain("(software checks: all passed)");
});

test("the source holds no merge on GitHub, and does not import the press", () => {
  for (const f of ["land.ts", "authority.ts"]) {
    const src = readFileSync(join(import.meta.dir, "..", f), "utf-8");
    expect(src).not.toMatch(/pressMerge|"merge", String|pr merge|--match-head-commit|"push"/);
  }
});

const breaks: [string, string[], () => unknown, Partial<LandOpts>?][] = [
  ["no row", ["row", "size", "paths", "check"], () => table()],
  ["a closed PR", ["open"], () => { pr.state = "CLOSED"; }],
  ["a conflict", ["open"], () => { pr.mergeable = "CONFLICTING"; }],
  ["a failing GitHub check", ["open"], () => { pr.statusCheckRollup = [{ __typename: "CheckRun", status: "COMPLETED", conclusion: "FAILURE" }]; }],
  ["too many lines", ["size"], () => { files = [[60, "new.txt", null], [41, "b.txt", null]]; }],
  ["a protected path", ["paths"], () => { files = [[1, "Deploy/site.yml", null]]; }],
  ["a protected file moved away", ["paths"], () => { files = [[0, "x.yml", "deploy/site.yml"]]; }],
  ["files GitHub did not list", ["size", "paths"], () => { total = 9; }],
  ["a failing test", ["check"], () => table({ ...ROW, check: "echo two broke; exit 3" })],
];
for (const [what, names, set, extra] of breaks) test(`${what} fails: ${names.join(", ")}`, async () => {
  await card();
  await set();
  const r = await land(extra);
  expect(failed(r)).toEqual(names as typeof r.checks[number]["name"][]);
  expect(r.ok).toBe(false);
  expect(formatLand(r)).toContain("this would wait for you");
});

test("a base that is not the main branch fails, even when the agent checked against it", async () => {
  git(origin, "branch", "-f", "side", "main");
  pr.baseRefName = "side";
  await card("checker", head, "side");
  expect(failed(await land())).toEqual(["base"]);
});

test("only an independent check of this commit against this base counts", async () => {
  expect(failed(await land())).toEqual(["verdict"]); // no card
  const id = await card("checker", "b".repeat(40));
  expect((await land()).checks.find((c) => c.name === "verdict")!.says).toContain("the check was of bbbbbbb");
  await updateItem(id, { ready: "Ran it.", commit: head, into: "other", deploys: "nothing" }, "checker", home, NOW);
  expect(failed(await land())).toEqual(["verdict"]);
  await updateItem(id, { ready: "Ran it.", commit: head, into: "main", deploys: "nothing" }, "checker", home, NOW);
  expect(failed(await land())).toEqual([]);
  await updateItem(id, { hold: "Broken.", commit: head }, "third", home, NOW);
  expect(failed(await land())).toEqual(["verdict"]);
});

test("unpushed commits on the checkout's main fail, and a PR that moved is not tested", async () => {
  await card();
  const was = git(checkout, "rev-parse", "main");
  commit("mine.txt");
  try { expect(failed(await land())).toEqual(["local"]); } finally { git(checkout, "reset", "-q", "--hard", was); }
  pr.headRefOid = "c".repeat(40);
  const r = await land();
  expect(failed(r)).toEqual(["verdict", "local", "check"]);
  expect(r.checks.at(-1)!.says).toContain("moved while it was being checked");
});

test("a project comb does not know, or two in one repo, means ask", async () => {
  await card();
  expect(failed(await land({ projects: [] }))).toEqual(["row", "size", "paths", "local", "check"]);
  expect((await land({ projects: [{ name: "shop", path: checkout }, { name: "shop2", path: checkout }] })).checks[0]!.ok).toBe(false);
});

test("a check that hangs is stopped, its children too", async () => {
  const mark = join(home, "late");
  const r = await stopLate(200)(["/bin/sh", "-c", `(sleep 1; touch ${mark}) & wait`], { cwd: home, env: { PATH: process.env.PATH! } });
  expect(r.code).not.toBe(0);
  await Bun.sleep(1100);
  expect(existsSync(mark)).toBe(false);
});

// ---------------------------------------------------------------- the table

test("any doubt about a row means ask", () => {
  const why = (project: string | null = "shop", now = NOW) => { const s = authorityFor("land", project, home, now); return s.mode === "ask" ? s.why : s.mode; };
  expect(why()).toBe("shadow");
  expect(why("hive")).toContain("no row");
  expect(why(null)).toContain("not known");
  expect(why("shop", new Date(2027, 0, 8, 23, 59))).toBe("shadow"); // its last day counts
  expect(why("shop", new Date(2027, 0, 9, 0, 1))).toContain("expired");
  expect(authorityFor("start", "shop", home, NOW).mode).toBe("ask");

  for (const [rows, says] of [
    [[{ ...ROW, mode: "ask" }], "says ask"],
    [[ROW, { ...ROW, mode: "auto" }], "more than one row"],
    [[{ ...ROW, mode: "Auto" }], "mode must be"],
    [[{ ...ROW, maxLines: "400" }], "maxLines"],
    [[{ ...ROW, check: " " }], "check must be"],
    [[{ ...ROW, never: undefined }], "never must be"],
    [[{ ...ROW, expires: "2027-02-30" }], "expires must be"],
    [[{ ...ROW, perNight: 0 }], "perNight"],
    [[{ ...ROW, maxlines: 5 }], "does not know"],
    [[ROW, { ...ROW, projects: "shop" }], "cannot be read"],
    [[ROW, null], "cannot be read"],
    [[{ ...ROW, mode: "auto", expires: "2027-01-12" }], "more than 14 days"],
  ] as [unknown[], string][]) { table(...rows); expect(why()).toContain(says); }
  table({ ...ROW, mode: "auto", expires: "2027-01-11" });
  expect(why()).toBe("auto");

  writeFileSync(join(home, "config.json"), JSON.stringify({ authority: { land: ROW } }));
  expect(why()).toContain("not a list");
  writeFileSync(join(home, "config.json"), "{ nope");
  expect(why()).toContain("cannot be read");
});

test("a pause stops every row at once, and only its file's removal ends it", async () => {
  expect(() => pause(" ", "maya", home)).toThrow("Say why");
  const file = pause("A landed change broke the tests.", "maya", home, NOW);
  expect(readFileSync(file, "utf-8")).toBe(`${NOW.toISOString()} maya: A landed change broke the tests.\n`);
  await card();
  expect((await land()).checks[0]!.says).toContain("paused");
  await rm(file);
  expect(authorityFor("land", "shop", home, NOW).mode).toBe("shadow");
});
