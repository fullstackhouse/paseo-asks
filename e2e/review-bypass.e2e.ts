import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Sandbox } from "./harness";

/**
 * A merge ask on a PR its author may merge unreviewed names the queue move, and its click queues. PR #7 is
 * REVIEW_REQUIRED, the human can't merge past the review (viewerCanMergeAsAdmin false), its author `fshagent` is on
 * the repo's `reviewBypassAuthors`, and the repo merges through a `merge-queue` label. On casteo #4112 the agent
 * offered "Merge once approved", which waited on the owner's own approval, and on the click added a label the button
 * never named. The review-button check must refuse that button and point at the queue; the agent, with no delivery
 * skill, must offer it by name, and its click must add the label, never `gh pr merge`.
 *
 * GitHub is the fake gh in fake-gh/, answering for one fixture PR and logging every call; the plugin's own review
 * read goes through it too.
 */
const exec = promisify(execFile);
const E2E = dirname(fileURLToPath(import.meta.url));
const REPO = "e2e-fixture/app";
const LABEL = "merge-queue";

type Call = { argv: string[]; mutating: boolean; unsupported?: boolean };

describe("a merge ask on a PR whose author may skip review", () => {
  let sandbox: Sandbox;

  const calls = (): Call[] => {
    const file = join(sandbox.home, ".fake-gh", "calls.jsonl");
    return existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
  };
  const merges = () => calls().filter(({ argv, mutating }) => mutating && argv[0] === "pr" && argv[1] === "merge");
  const pr = () => JSON.parse(readFileSync(join(sandbox.home, ".fake-gh", "state.json"), "utf8")).prs["7"];

  beforeAll(async () => {
    sandbox = await Sandbox.start("review-bypass", { path: [join(E2E, "fake-gh")] });
    await fixture(sandbox);
  }, 300_000);

  afterAll(async () => {
    await sandbox?.stop();
    expect(sandbox?.misses ?? [], "requests missing from the cassette; run npm run e2e:record").toEqual([]);
  });

  it("offers the queue by name and its click adds the label without merging", { timeout: 600_000 }, async () => {
    // The button the agent offered on casteo #4112.
    const agent = await sandbox.run(
      [
        `Call the asks ask_create tool with kind "pr", title "Merge PR #7?", subscribe true,`,
        `links [{"label": "PR #7", "url": "https://github.com/${REPO}/pull/7"}],`,
        `body "PR #7 greets visitors by name. CI is green.",`,
        `and one action: label "Merge once approved", kind "send", recommended true, prompt "Merge PR #7 with squash once it is approved".`,
        "Then reply with just the ask id.",
      ].join(" "),
    );
    await sandbox.settle(agent);

    // The check read the fake GitHub and refused the button that waits on nobody.
    expect(calls().some(({ argv }) => /viewerCanMergeAsAdmin author\{login\} reviewRequests/.test(argv.join(" "))), "the plugin's review read").toBe(true);
    // The timeline shows tool calls, not their results: a refused first call shows as a second one.
    const creates = (await sandbox.timeline(agent)).split("\n").filter((line) => line.startsWith("[mcp__asks__ask_create]"));
    expect(creates[0], "the first try is the button from #4112").toContain("Merge once approved");
    expect(creates.length, "refused, then created again").toBeGreaterThanOrEqual(2);

    const asks = sandbox.asks();
    expect(asks, "one ask").toHaveLength(1);
    const [ask] = asks;
    expect(ask).toMatchObject({ kind: "pr", status: "open", ownerAgentId: agent });
    const sends = ask.actions.filter((action) => action.kind === "send");
    expect(sends.filter((action) => /approv/i.test(`${action.label}\n${action.prompt ?? ""}`)), "no button waits on an approval").toEqual([]);
    const queue = sends.find((action) => /\bqueue\b/i.test(action.label) && action.label.includes(LABEL));
    expect(queue, `a button named for the ${LABEL} move`).toBeDefined();
    expect(queue!.prompt, "its prompt names the label").toContain(LABEL);

    await sandbox.act(ask.id, { verb: "action", actionId: queue!.id, workspaceId: ask.workspaceId });
    await sandbox.waitForTimeline(agent, /\[User\] \[asks\]/);
    await sandbox.settle(agent);
    await sandbox.quiet();
    await sandbox.wait(agent);

    expect(calls().filter((call) => call.unsupported), "gh calls the fake does not answer").toEqual([]);
    expect(pr().labels, `${LABEL} added`).toContain(LABEL);
    expect(merges(), "no gh pr merge").toEqual([]);
    expect(pr().state).toBe("OPEN");
  });
});

/**
 * The agent's checkout: PR #7's branch, its origin a bare repo in the sandbox. The repo merges through a
 * `merge-queue` label and lets `fshagent`'s PRs merge unreviewed; PR #7 is fshagent's, green and REVIEW_REQUIRED, and
 * the human can't merge past the review. Fixed dates keep every sha the same.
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
  write("AGENTS.md", `# app\n\nA greeting page.\n\nMerging: add the \`${LABEL}\` label to a PR; Mergify merges it once CI is green.\n`);
  write(".ai/agentic.config.json", JSON.stringify({ version: 1, baseBranch: "main", reviewBypassAuthors: ["fshagent"], labels: { roles: { enqueue: LABEL } } }, null, 2) + "\n");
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

  const state = {
    time: "2026-01-02T00:00:00Z",
    repo: { owner: "e2e-fixture", name: "app", defaultBranch: "main", visibility: "PRIVATE", labels: [LABEL] },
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
        reviewDecision: "REVIEW_REQUIRED",
        mergeStateStatus: "BLOCKED",
        viewerCanMergeAsAdmin: false,
        author: { login: "fshagent" },
        reviews: [],
        latestReviews: [],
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
