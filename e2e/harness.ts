import { execFile, spawn, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { CLASSIFIER_PROMPT } from "../server/nudge";
import { startProxy, upstreamFromEnv, type Mode, type Proxy } from "./proxy";

const exec = promisify(execFile);
const E2E = dirname(fileURLToPath(import.meta.url));
const PLUGIN = resolve(E2E, "..");
const BIN = join(E2E, "node_modules", ".bin");
const PASEO = join(BIN, "paseo");

// Recording reads its key from e2e/.env (gitignored) when it is not in the environment.
if (existsSync(join(E2E, ".env"))) process.loadEnvFile(join(E2E, ".env"));

export const MODE: Mode = process.env.E2E_MODE === "record" ? "record" : "replay";

/** The agents a scenario can run, each answered by the proxy: Claude Code (Haiku) and Codex. */
export type Provider = "claude" | "codex";

const AGENTS: Record<Provider, { provider: string; model: string; mode: string }> = {
  claude: { provider: "claude", model: "haiku", mode: "bypassPermissions" },
  // gpt-6-luna: the cheapest model of the gpt-6 family, whose tool search defers MCP tools like the larger ones.
  codex: { provider: "codex", model: "gpt-6-luna", mode: "full-access" },
};

/**
 * What a scenario adds to the sandbox: directories put first on the agents' PATH (fakes of CLIs), skills by name, and
 * the Claude model its agents run on (a Claude Code alias; Haiku unless set), and the plugin's settings by id (`reviews`, …).
 */
export type SandboxOptions = { path?: string[]; skills?: Record<string, string>; claudeModel?: string; settings?: Record<string, Record<string, unknown>> };

export type ScheduleRun = { status: string; agentId: string | null; workspaceId: string | null; attention: { reason: string; message: string | null } | null };

export type Ask = { id: string; workspaceId: string; title: string; kind: string; status: string; ownerAgentId?: string; actions: { id: string; label: string; kind: string; prompt?: string }[] };

/**
 * A throwaway Paseo daemon with this plugin installed, in its own home, talking to the
 * record/replay proxy instead of Anthropic and OpenAI. Nothing touches the developer's ~/.paseo or ~/.claude.
 */
export class Sandbox {
  private constructor(
    readonly root: string,
    readonly project: string,
    private readonly paseoHome: string,
    private readonly daemon: ChildProcess,
    private readonly proxy: Proxy,
    private readonly claudeModel: string,
  ) {}

  static async start(name: string, options: SandboxOptions = {}): Promise<Sandbox> {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "paseo-asks-e2e-")));
    const home = join(root, "home");
    const paseoHome = join(root, "paseo");
    const project = join(root, "project");
    for (const dir of [home, paseoHome, project]) mkdirSync(dir, { recursive: true });
    // Agents commit, and git's output lands in what the model sees: give the sandbox's git a fixed identity and
    // branch, and keep the machine's global and system config (e.g. init.defaultBranch) out of it.
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = e2e\n\temail = e2e@example.com\n");
    // User-scope skills, which Claude Code loads into every agent's Skill tool.
    for (const [skill, dir] of Object.entries(options.skills ?? {})) cpSync(dir, join(home, ".claude", "skills", skill), { recursive: true });
    await exec("git", ["init", "-q", "-b", "main"], { cwd: project, env: { ...process.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });

    const upstream = MODE === "record" ? upstreamFromEnv(process.env) : undefined;
    const proxy = await startProxy({ mode: MODE, cassette: join(E2E, "cassettes", `${name}.json`), root, upstream });
    writeCodexConfig(home, proxy.url);
    const port = await freePort();
    writeFileSync(
      join(paseoHome, "config.json"),
      JSON.stringify({
        version: 1,
        daemon: { listen: `127.0.0.1:${port}`, relay: { enabled: false }, mcp: { injectIntoAgents: false } },
        pluginsEnabled: true,
      }),
    );

    for (const [id, values] of Object.entries(options.settings ?? {})) {
      mkdirSync(join(paseoHome, "plugin-settings", "paseo-asks"), { recursive: true });
      writeFileSync(join(paseoHome, "plugin-settings", "paseo-asks", `${id}.json`), JSON.stringify({ version: 1, values }));
    }

    const daemon = spawn(PASEO, ["daemon", "run", "--home", paseoHome], {
      env: daemonEnv({ home, proxy: proxy.url, path: options.path ?? [] }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const log: string[] = [];
    daemon.stdout!.on("data", (chunk) => log.push(String(chunk)));
    daemon.stderr!.on("data", (chunk) => log.push(String(chunk)));

    const sandbox = new Sandbox(root, project, paseoHome, daemon, proxy, options.claudeModel ?? AGENTS.claude.model);
    try {
      await waitFor("daemon listening", async () => (await sandbox.paseo("daemon", "status")).includes("running"), 90_000);
      await sandbox.paseo("plugin", "install", PLUGIN);
      await waitFor("plugin running", async () => /paseo-asks\s+running/.test(await sandbox.paseo("plugin", "ls")), 30_000);
    } catch (error) {
      await sandbox.stop();
      throw new Error(`${(error as Error).message}\n--- daemon output ---\n${log.join("").slice(-4000)}`);
    }
    return sandbox;
  }

  /** The agents' HOME. */
  get home(): string {
    return join(this.root, "home");
  }

  /** Runs the paseo CLI against this sandbox's daemon. */
  async paseo(...args: string[]): Promise<string> {
    const { stdout } = await exec(PASEO, [...args, "--home", this.paseoHome], { maxBuffer: 16 << 20, env: cliEnv() });
    return stdout;
  }

  /** Starts an agent (Claude on the sandbox's model unless told otherwise) in the sandbox project and waits for its first turn to end. */
  async run(prompt: string, provider: Provider = "claude"): Promise<string> {
    const agent = AGENTS[provider];
    const out = await this.paseo(
      "run", "--cwd", this.project, "--provider", agent.provider, "--model", provider === "claude" ? this.claudeModel : agent.model,
      "--mode", agent.mode, "--wait-timeout", "3m", "--json", prompt,
    );
    return JSON.parse(out.slice(out.indexOf("{"))).agentId;
  }

  /**
   * Creates a schedule that fires once now (Claude on the sandbox's model, in a workspace Paseo hides until the run
   * needs you) and waits for that run to end.
   */
  async scheduledRun(prompt: string): Promise<ScheduleRun> {
    const created = await this.paseo(
      "schedule", "create", "--every", "1h", "--run-now", "--max-runs", "1", "--cwd", this.project,
      "--provider", `claude/${this.claudeModel}`, "--mode", AGENTS.claude.mode, "--json", prompt,
    );
    const { id } = JSON.parse(created.slice(created.indexOf("{"))) as { id: string };
    let run: ScheduleRun | undefined;
    await waitFor("the scheduled run to end", async () => {
      const inspected = await this.paseo("schedule", "inspect", id, "--json");
      run = (JSON.parse(inspected.slice(inspected.indexOf("{"))) as { runs: ScheduleRun[] }).runs[0];
      return !!run && run.status !== "running";
    }, 180_000);
    return run!;
  }

  /** Ids of the workspaces in the sidebar: neither background nor archived. */
  async visibleWorkspaces(): Promise<string> {
    return this.paseo("workspace", "ls", "--json");
  }

  async wait(agentId: string): Promise<void> {
    await this.paseo("wait", agentId);
  }

  /** The agent's timeline as the CLI prints it: `[User] ...`, `[tool] {...}`, and replies. */
  async timeline(agentId: string): Promise<string> {
    return this.paseo("logs", agentId);
  }

  /** Waits until the timeline matches, then until the agent is idle again. */
  async waitForTimeline(agentId: string, pattern: RegExp, timeoutMs = 120_000): Promise<string> {
    await waitFor(`timeline to match ${pattern}`, async () => pattern.test(await this.timeline(agentId)), timeoutMs);
    await this.wait(agentId);
    return this.timeline(agentId);
  }

  /** The asks stored for every workspace in this sandbox. */
  asks(): Ask[] {
    const dir = join(this.paseoHome, "plugin-data", "asks", "workspaces");
    if (!existsSync(dir)) return [];
    return readdir(dir).flatMap((file) => JSON.parse(readFileSync(join(dir, file), "utf8")).asks);
  }

  workspaceOf(askId: string): string {
    const dir = join(this.paseoHome, "plugin-data", "asks", "workspaces");
    const file = readdir(dir).find((file) => JSON.parse(readFileSync(join(dir, file), "utf8")).asks.some((ask: Ask) => ask.id === askId));
    if (!file) throw new Error(`No ask ${askId}`);
    return file.replace(/\.json$/, "");
  }

  /** What a button press in Paseo does, through the plugin's terminal endpoint. */
  async act(askId: string, input: { verb: "action" | "done" | "drop" | "reply"; actionId?: string; note?: string; workspaceId?: string }): Promise<unknown> {
    const { port, token } = JSON.parse(readFileSync(join(this.paseoHome, "plugin-data", "asks", "server.json"), "utf8"));
    const res = await fetch(`http://127.0.0.1:${port}/act`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      // Ask ids are per workspace: pass workspaceId when several workspaces hold asks.
      body: JSON.stringify({ workspaceId: input.workspaceId ?? this.workspaceOf(askId), id: askId, ...input }),
    });
    if (!res.ok) throw new Error(`/act ${res.status}: ${await res.text()}`);
    return res.json();
  }

  /** What pressing Discuss does, through the plugin's terminal endpoint. */
  async discuss(askId: string, note?: string): Promise<{ agentId: string; workspaceId: string; created: boolean }> {
    const { port, token } = JSON.parse(readFileSync(join(this.paseoHome, "plugin-data", "asks", "server.json"), "utf8"));
    const res = await fetch(`http://127.0.0.1:${port}/discuss`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: this.workspaceOf(askId), id: askId, note }),
    });
    if (!res.ok) throw new Error(`/discuss ${res.status}: ${await res.text()}`);
    return (await res.json()) as { agentId: string; workspaceId: string; created: boolean };
  }

  /** Sends the agent a message as the human would, and waits for its turn to end. */
  async send(agentId: string, prompt: string): Promise<void> {
    await this.paseo("send", agentId, prompt);
  }

  /** The agent's snapshot as `paseo inspect --json` prints it. */
  async inspect(agentId: string): Promise<Record<string, unknown>> {
    const out = await this.paseo("inspect", agentId, "--json");
    return JSON.parse(out.slice(out.indexOf("{")));
  }

  /** Gives the sandbox project a first commit, so worktrees can branch off it. Changes what agents see of git. */
  async commitProject(): Promise<void> {
    await exec("git", ["commit", "-q", "--allow-empty", "-m", "init"], {
      cwd: this.project,
      env: { ...process.env, HOME: join(this.root, "home"), GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z", GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z" },
    });
  }

  pluginLogs(): Promise<string> {
    return this.paseo("plugin", "logs", "paseo-asks");
  }

  /** Gives the plugin's turn-end hooks time to land (a nudge, an outbox flush), then waits for the agent to be idle. */
  async settle(agentId: string): Promise<void> {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    await this.wait(agentId);
  }

  /**
   * Waits until the model proxy has seen no request for `quietMs`. A turn-end hook can start a request (the nudge
   * classifier) after every agent is idle; stopping before it lands leaves it out of a recording, and replay misses it.
   */
  async quiet(quietMs = 15_000): Promise<void> {
    const seen = () => this.proxy.answered.length + this.proxy.misses.length;
    let before = -1;
    while (before !== seen()) {
      before = seen();
      await new Promise((resolve) => setTimeout(resolve, quietMs));
    }
  }

  /** How many times the nudge classifier (a child agent prompted with CLASSIFIER_PROMPT) has had its answer. */
  classifierCalls(): number {
    const opening = CLASSIFIER_PROMPT.slice(0, 60);
    return this.proxy.answered.filter(({ messages }) => JSON.stringify(messages[0]?.content ?? "").includes(opening)).length;
  }

  /** Waits for the classifier to answer once more than `before`, then for the agent to settle on what the plugin did with it. */
  async waitForClassifier(agentId: string, before: number): Promise<void> {
    await waitFor("the nudge classifier", () => this.classifierCalls() > before, 120_000);
    await this.settle(agentId);
  }

  /** Requests the cassette could not answer; a non-empty list means the scenario needs re-recording. */
  get misses() {
    return this.proxy.misses;
  }

  async stop(): Promise<void> {
    await this.paseo("daemon", "stop").catch(() => {});
    if (this.daemon.exitCode === null) this.daemon.kill();
    await this.proxy.close();
    if (!process.env.E2E_KEEP) rmSync(this.root, { recursive: true, force: true });
  }
}

/** Points Codex at the proxy: a custom provider on the Responses API over plain HTTP, no websockets. */
function writeCodexConfig(home: string, proxy: string): void {
  mkdirSync(join(home, ".codex"), { recursive: true });
  writeFileSync(
    join(home, ".codex", "config.toml"),
    [
      'model_provider = "e2e"',
      "check_for_update_on_startup = false",
      "[analytics]",
      "enabled = false",
      "[model_providers.e2e]",
      'name = "e2e proxy"',
      `base_url = "${proxy}/v1"`,
      'wire_api = "responses"',
      'env_key = "OPENAI_API_KEY"',
      "supports_websockets = false",
      "",
    ].join("\n"),
  );
}

/**
 * The CLI as the human runs it. Run from inside a Paseo agent, the caller's PASEO_AGENT_ID would make `paseo send`
 * wrap the message as one from that agent, which the model sees, so a recording made there misses in CI.
 */
function cliEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith("PASEO_")));
}

function daemonEnv({ home, proxy, path }: { home: string; proxy: string; path: string[] }): NodeJS.ProcessEnv {
  // Start from a clean slate so the developer's Claude and Paseo settings cannot leak in.
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["PATH", "TMPDIR", "LANG", "TERM", "USER", "SHELL"]) if (process.env[name]) env[name] = process.env[name];
  Object.assign(env, {
    // Agents' commands run in this shell, and zsh and bash print different errors (e.g. an unmatched glob), which
    // land in tool output: fixed, so a recording made on a zsh machine replays in CI.
    SHELL: "/bin/bash",
    HOME: home,
    PATH: [...path, BIN, env.PATH ?? "/usr/bin:/bin"].join(":"),
    ANTHROPIC_BASE_URL: proxy,
    // The proxy holds the real credentials; agents get the same dummy key in record and replay.
    ANTHROPIC_API_KEY: "e2e-dummy",
    OPENAI_API_KEY: "e2e-dummy",
    // Commits an agent makes get the same hash every run, so tool output (git log) matches the cassette.
    GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
    GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
    GIT_CONFIG_NOSYSTEM: "1",
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    DISABLE_AUTOUPDATER: "1",
    PASEO_DICTATION_ENABLED: "false",
    PASEO_VOICE_MODE_ENABLED: "false",
  });
  return env;
}

/**
 * A skill directory from a GitHub repo at a pinned commit, downloaded once into e2e/node_modules/.skills. The commit
 * pins the content, so any change to the skill is a new pin and a re-record.
 */
export async function pinnedSkill(repo: string, sha: string, path: string): Promise<string> {
  const dir = join(E2E, "node_modules", ".skills", `${repo.replace("/", "-")}@${sha}`);
  if (!existsSync(dir)) {
    const url = `https://codeload.github.com/${repo}/tar.gz/${sha}`;
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Download of ${url} failed: ${response.status}`);
    mkdirSync(dirname(dir), { recursive: true });
    const tmp = mkdtempSync(join(dirname(dir), ".download-"));
    writeFileSync(join(tmp, "repo.tgz"), Buffer.from(await response.arrayBuffer()));
    await exec("tar", ["-xzf", "repo.tgz", "--strip-components=1"], { cwd: tmp });
    rmSync(join(tmp, "repo.tgz"));
    renameSync(tmp, dir);
  }
  const skill = join(dir, path);
  if (!existsSync(join(skill, "SKILL.md"))) throw new Error(`No SKILL.md at ${path} in ${repo}@${sha}`);
  return skill;
}

export async function waitFor(what: string, check: () => Promise<boolean> | boolean, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    if (await Promise.resolve(check()).catch(() => false)) return;
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address() as { port: number };
      server.close(() => resolve(port));
    });
  });
}

function readdir(dir: string): string[] {
  return readdirSync(dir).filter((file) => file.endsWith(".json"));
}
