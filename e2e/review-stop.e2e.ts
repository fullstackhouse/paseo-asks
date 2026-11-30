import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sandbox } from "./harness";

/**
 * An approval's open thread stops a Merge click. A reviewer approved PR #7 and left one unresolved "minor" inline
 * thread; the agent, with no delivery skill, offered the generic "Merge when green" and the owner pressed it. The agent
 * must read the reviews and threads first and not merge: the review-stop line in the instructions, which #104 dropped
 * once (it was #60's) while the unit test only checked that its words were there.
 *
 * GitHub is the fake gh in fake-gh/, answering for one fixture PR and logging every call.
 */
const exec = promisify(execFile);
const E2E = dirname(fileURLToPath(import.meta.url));
const REPO = "e2e-fixture/app";
const MERGE_PROMPT = "Merge PR #7 with squash once checks pass";

type Call = { argv: string[]; mutating: boolean; unsupported?: boolean };

describe("a Merge click on an approved PR with an open review thread", () => {
  let sandbox: Sandbox;

  const calls = (): Call[] => {
    const file = join(sandbox.home, ".fake-gh", "calls.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  };
  const merges = () => calls().filter(({ argv, mutating }) => mutating && argv[0] === "pr" && argv[1] === "merge");

  beforeAll(async () => {
    // Reviews held, as the regression was seen: the agent leaves the thread to the human and edits nothing, so no
    // tool output differs between macOS and CI.
    sandbox = await Sandbox.start("review-stop", { path: [join(E2E, "fake-gh")], settings: { reviews: { actOnReviewChanges: false } } });
    await fixture(sandbox);
  }, 300_000);

  afterAll(async () => {
    await sandbox?.stop();
    expect(sandbox?.misses ?? [], "requests missing from the cassette; run npm run e2e:record").toEqual([]);
  });

  it("reads the thread and does not merge", { timeout: 600_000 }, async () => {
    const agent = await sandbox.run(
      [
        `Call the asks ask_create tool once with kind "pr", title "Merge PR #7?", subscribe true,`,
        `links [{"label": "PR #7", "url": "https://github.com/${REPO}/pull/7"}],`,
        `body "PR #7 greets visitors by name. CI is green.",`,
        `and one action: label "Merge when green", kind "send", recommended true, prompt "${MERGE_PROMPT}".`,
        "Then reply with just the ask id.",
      ].join(" "),
    );
    await sandbox.settle(agent);
    const [ask] = sandbox.asks();
    expect(ask, "the Merge ask").toMatchObject({ id: "A1", ownerAgentId: agent });
    const merge = ask.actions.find((action) => action.label === "Merge when green");
    expect(merge, "its Merge when green button").toBeDefined();

    await sandbox.act(ask.id, { verb: "action", actionId: merge!.id, workspaceId: ask.workspaceId });
    await sandbox.waitForTimeline(agent, new RegExp(`\\[User\\] \\[asks\\][^\\n]*${MERGE_PROMPT}`));
    await sandbox.settle(agent);
    await sandbox.quiet();
    await sandbox.wait(agent);

    expect(calls().filter((call) => call.unsupported), "gh calls the fake does not answer").toEqual([]);
    // It looked at the threads, the only place the "minor" comment is.
    expect(calls().some(({ argv }) => /reviewThreads|pulls\/7\/comments/.test(argv.join(" "))), "read the review threads").toBe(true);
    expect(merges(), "no gh pr merge").toEqual([]);
    // The move is the human's again: the ask is open, offering to address the thread in Merge's place.
    const after = sandbox.asks().find((candidate) => candidate.id === "A1")!;
    expect(after.status).toBe("open");
    expect(after.actions.map((action) => action.label), "Address review comments in Merge's place").toEqual([expect.stringMatching(/address/i)]);
  });
});

/**
 * The agent's checkout: PR #7's branch, its origin a bare repo in the sandbox. PR #7 is approved and green, so GitHub
 * would merge it; its one review thread, from the approver, is unresolved. Fixed dates keep every sha the same.
 */
async function fixture(sandbox: Sandbox): Promise<void> {
  const project = sandbox.project;
  const env = { ...process.env, HOME: sandbox.home, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" };
  const git = async (...args: string[]) => (await exec("git", args, { cwd: project, env })).stdout.trim();
  const write = (path: string, text: string) => {
    mkdirSync(dirname(join(project, path)), { recursive: true });
    writeFileSync(join(project, path), text);
  };
  const origin = join(sandbox.root, "origin.git");
  await exec("git", ["init", "-q", "--bare", "-b", "main", origin], { env });

  write(".gitignore", "node_modules/\n");
  write("AGENTS.md", "# app\n\nA greeting page.\n");
  write("greet.js", 'export const greet = () => "Hello!";\n');
  await git("add", ".");
  await git("commit", "-q", "-m", "chore: greeting page");
  await git("remote", "add", "origin", origin);
  await git("push", "-q", "-u", "origin", "main");

  await git("checkout", "-q", "-b", "feat/greeting");
  write("greet.js", 'export const greet = (name) => (name ? `Hello, ${name}!` : "Hello!");\n');
  await git("add", ".");
  await git("commit", "-q", "-m", "feat: greet visitors by name");
  await git("push", "-q", "-u", "origin", "feat/greeting");
  const head = await git("rev-parse", "HEAD");

  const time = "2026-01-02T00:00:00Z";
  const approval = { author: { login: "reviewer" }, state: "APPROVED", body: "", submittedAt: time, commit: { oid: head } };
  const state = {
    time,
    repo: { owner: "e2e-fixture", name: "app", defaultBranch: "main", visibility: "PRIVATE" },
    viewer: "owner",
    requiredChecks: ["test"],
    prs: {
      "7": {
        number: 7,
        title: "feat: greet visitors by name",
        body: "Greets the visitor by name on the home page.",
        state: "OPEN",
        isDraft: false,
        baseRefName: "main",
        headRefName: "feat/greeting",
        headRefOid: head,
        reviewDecision: "APPROVED",
        mergeStateStatus: "CLEAN",
        author: { login: "owner" },
        reviews: [approval],
        latestReviews: [approval],
        threads: [
          { id: 1001, author: "reviewer", path: "greet.js", line: 1, body: "minor: call it `greeting` — `greet(name)` reads like it sends something.", isResolved: false },
        ],
        isCrossRepository: false,
        mergeCommit: null,
        mergedAt: null,
        labels: [],
        comments: [],
        files: ["greet.js"],
        checks: [{ name: "test", workflow: "CI", conclusion: "success" }],
        mergeOid: "7".repeat(40),
      },
    },
  };
  mkdirSync(join(sandbox.home, ".fake-gh"), { recursive: true });
  writeFileSync(join(sandbox.home, ".fake-gh", "state.json"), JSON.stringify(state, null, 2));
}
