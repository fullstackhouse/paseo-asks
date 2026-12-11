import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname } from "node:path";

/**
 * Stands in for api.anthropic.com (Claude Code: `/v1/messages`) and api.openai.com (Codex:
 * `/v1/responses`). `record` forwards every request (to OpenRouter, adding the credentials itself)
 * and keeps the response; `replay` answers from the cassette and never touches the network.
 * Either way the sandbox only ever holds a dummy key.
 *
 * Requests are matched by a key over what the model saw, with the parts that change between
 * machines and runs taken out (paths, ids, dates, the environment block in the system prompt).
 */
export type Mode = "record" | "replay";

type Entry = { key: string; request: unknown; status: number; contentType: string; body: string };

export type Proxy = {
  url: string;
  /** Requests replay could not answer, with what was asked, to diff against the cassette. */
  misses: { key: string; request: unknown }[];
  /** Every request answered so far, in canonical form, e.g. to wait for a particular call. */
  answered: Canonical[];
  close(): Promise<void>;
};

/** The wire format of a request: Anthropic Messages (Claude Code) or OpenAI Responses (Codex). */
export type Api = "messages" | "responses";

/** Where record mode sends requests, and how it authenticates. */
export type Upstream = { url: string; headers: Record<string, string>; model?: (model: string, api: Api) => string };

export function upstreamFromEnv(env: NodeJS.ProcessEnv): Upstream {
  if (!env.OPENROUTER_API_KEY) throw new Error("Recording needs OPENROUTER_API_KEY, in the environment or e2e/.env");
  return {
    url: "https://openrouter.ai/api",
    headers: { authorization: `Bearer ${env.OPENROUTER_API_KEY}` },
    // Claude Code asks for Anthropic ids (claude-haiku-5-5), Codex for OpenAI ones (gpt-6-luna);
    // OpenRouter routes by its own names.
    model: (model, api) =>
      api === "responses" ? `openai/${model}` : `~anthropic/claude-${model.match(/haiku|sonnet|opus/)?.[0] ?? "haiku"}-latest`,
  };
}

const ROUTES: Record<string, Api> = { "/v1/messages": "messages", "/v1/responses": "responses" };

// Request headers the proxy replaces: the sandbox's dummy key must not reach the upstream.
const AUTH_HEADERS = new Set(["authorization", "x-api-key"]);
// Response headers that must not be copied: the body is re-sent decoded and whole.
const HOP_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding", "connection"]);

/** Recorded responses hold the sandbox path as this placeholder; replay puts the current sandbox path back. */
const ROOT = "__E2E_ROOT__";

/** `root` is the sandbox directory: scrubbed from match keys, and swapped for ROOT in recorded responses. */
export async function startProxy(options: { mode: Mode; cassette: string; root: string; upstream?: Upstream }): Promise<Proxy> {
  const { mode, cassette } = options;
  const recorded: Entry[] = mode === "replay" && existsSync(cassette) ? JSON.parse(readFileSync(cassette, "utf8")).entries : [];
  const served = new Map<string, number>();
  const kept: Entry[] = [];
  const misses: Proxy["misses"] = [];
  const answered: Canonical[] = [];

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks);
    const api = req.method === "POST" ? ROUTES[(req.url ?? "").split("?")[0]!] : undefined;
    if (!api) {
      res.writeHead(404, { "content-type": "application/json" });
      return res.end(JSON.stringify({ type: "error", error: { type: "not_found_error", message: `e2e proxy: ${req.method} ${req.url}` } }));
    }
    const parsed = JSON.parse(raw.toString("utf8"));
    const request = api === "responses" ? canonicalResponses(parsed, options.root) : canonical(parsed, options.root);
    const key = createHash("sha256").update(JSON.stringify(request)).digest("hex").slice(0, 16);

    if (mode === "replay") {
      // The same request can come twice (a retry, a repeated step); serve the takes in order.
      const takes = recorded.filter((entry) => entry.key === key);
      const take = takes[Math.min(served.get(key) ?? 0, takes.length - 1)];
      served.set(key, (served.get(key) ?? 0) + 1);
      if (!take) {
        misses.push({ key, request });
        // 400, not 5xx: Claude Code and Codex retry server errors with backoff, which would only slow the failure.
        res.writeHead(400, { "content-type": "application/json" });
        return res.end(JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: `e2e cassette miss ${key}; re-record with npm run e2e:record` } }));
      }
      res.writeHead(take.status, { "content-type": take.contentType });
      // A replayed tool call must point into this run's sandbox, not the recording's: the root, and the random
      // worktree directory (the key hides it) of the agent asking, read from its own request.
      const body = take.body.split(ROOT).join(options.root);
      const worktree = raw.toString("utf8").match(worktreeIn(options.root))?.[0];
      res.end(worktree ? body.replace(new RegExp(worktreeIn(options.root).source, "g"), worktree) : body);
      answered.push(request);
      return;
    }

    const target = options.upstream!;
    const headers = {
      ...(Object.fromEntries(
        Object.entries(req.headers).filter(([name]) => name !== "host" && !HOP_HEADERS.has(name) && !AUTH_HEADERS.has(name)),
      ) as Record<string, string>),
      ...target.headers,
    };
    const body = target.model ? JSON.stringify({ ...parsed, model: target.model(parsed.model, api) }) : raw;
    const upstream = await fetch(target.url + req.url, { method: req.method, headers, body });
    const answer = await upstream.text();
    const contentType = upstream.headers.get("content-type") ?? "application/json";
    const out: Record<string, string> = {};
    upstream.headers.forEach((value, name) => {
      if (!HOP_HEADERS.has(name)) out[name] = value;
    });
    res.writeHead(upstream.status, out);
    res.end(answer);
    answered.push(request);
    const stored = !contentType.includes("event-stream") ? answer : api === "responses" ? coalesceResponses(answer) : coalesce(answer);
    kept.push({ key, request, status: upstream.status, contentType, body: stored.split(options.root).join(ROOT) });
  };

  const server = createServer((req, res) => {
    handle(req, res).catch((error) => {
      console.error("[e2e proxy]", error);
      if (res.headersSent) return void res.end();
      res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ type: "error", error: { type: "api_error", message: String(error) } }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    misses,
    answered,
    async close() {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      if (mode !== "record") return;
      mkdirSync(dirname(cassette), { recursive: true });
      writeFileSync(cassette, JSON.stringify({ entries: kept }, null, 2) + "\n");
    },
  };
}

/**
 * Merges each content block's streamed deltas into one, so values split across chunks (a path in a
 * tool call's input) can be found and swapped, and cassettes stay readable.
 */
export function coalesce(sse: string): string {
  const events = sse.split(/\n\n+/).filter((event) => event.trim());
  const out: string[] = [];
  const pending = new Map<number, { index: number; delta: Record<string, string> }>();
  const field: Record<string, string> = { text_delta: "text", input_json_delta: "partial_json", thinking_delta: "thinking" };
  const emit = (index: number) => {
    const merged = pending.get(index);
    if (!merged) return;
    pending.delete(index);
    out.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", ...merged })}`);
  };
  for (const event of events) {
    const data = /^data: (.*)$/m.exec(event)?.[1];
    // OpenRouter ends the stream with `data: [DONE]`; only JSON objects can be deltas.
    const parsed = data?.startsWith("{") ? JSON.parse(data) : null;
    const key = parsed?.type === "content_block_delta" ? field[parsed.delta?.type] : undefined;
    if (key) {
      const merged = pending.get(parsed.index) ?? { index: parsed.index, delta: { type: parsed.delta.type, [key]: "" } };
      merged.delta[key] += parsed.delta[key];
      pending.set(parsed.index, merged);
      continue;
    }
    if (parsed?.type === "content_block_stop") emit(parsed.index);
    out.push(event);
  }
  for (const index of [...pending.keys()]) emit(index);
  return out.join("\n\n") + "\n\n";
}

/**
 * The Responses API counterpart of `coalesce`: runs of `*.delta` events are merged per item and part
 * into one event, flushed before the next non-delta event (which is usually that part's `*.done`).
 */
export function coalesceResponses(sse: string): string {
  const events = sse.split(/\n\n+/).filter((event) => event.trim());
  const out: string[] = [];
  const pending = new Map<string, any>();
  const flush = () => {
    for (const merged of pending.values()) out.push(`event: ${merged.type}\ndata: ${JSON.stringify(merged)}`);
    pending.clear();
  };
  for (const event of events) {
    const data = /^data: (.*)$/m.exec(event)?.[1];
    const parsed = data?.startsWith("{") ? JSON.parse(data) : null;
    if (typeof parsed?.type === "string" && parsed.type.endsWith(".delta") && typeof parsed.delta === "string") {
      const key = [parsed.type, parsed.item_id, parsed.output_index, parsed.content_index, parsed.summary_index].join("|");
      const merged = pending.get(key);
      if (merged) merged.delta += parsed.delta;
      else pending.set(key, { ...parsed });
      continue;
    }
    flush();
    out.push(event);
  }
  flush();
  return out.join("\n\n") + "\n\n";
}

/**
 * What identifies a request: the model, which system prompt (by its opening, since the rest
 * describes the machine), and the conversation. Tool definitions, metadata, the per-session
 * billing line, and `system`-role context messages (environment, token counters) are left out.
 */
export type Canonical = { model: string; system: string; messages: { role: string; content: unknown }[] };

export function canonical(body: any, root: string): Canonical {
  const blocks = typeof body.system === "string" ? [{ text: body.system }] : (body.system ?? []);
  const system = blocks.map((block: any) => block.text ?? "").join("\n").replace(/^x-anthropic-billing-header:[^\n]*\n?/m, "");
  return {
    model: body.model,
    system: scrubText(system, root).slice(0, 120),
    messages: (body.messages ?? []).filter((message: any) => message.role !== "system").map((message: any) => ({
      role: message.role,
      content: typeof message.content === "string" ? scrubText(message.content, root) : message.content.map((block: any) => scrubBlock(block, root)).filter(Boolean),
    })),
  };
}

function scrubBlock(block: any, root: string): unknown {
  switch (block.type) {
    case "text": {
      const text = scrubText(block.text, root);
      return text ? { type: "text", text } : null;
    }
    case "tool_use":
      return { type: "tool_use", name: block.name, input: scrubValue(block.input, root) };
    case "tool_result":
      return { type: "tool_result", content: scrubValue(block.content, root) };
    // Thinking text and signatures come back verbatim from the cassette, but are noise for matching.
    case "thinking":
    case "redacted_thinking":
      return null;
    default:
      return scrubValue(block, root);
  }
}

function scrubValue(value: unknown, root: string): unknown {
  if (typeof value === "string") return scrubText(value, root);
  if (Array.isArray(value)) return value.map((item) => scrubValue(item, root));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([name]) => name !== "cache_control" && name !== "id" && name !== "tool_use_id")
        .map(([name, item]) => [name, scrubValue(item, root)]),
    );
  }
  return value;
}

/** A worktree Paseo creates under the sandbox (Discuss's explainer): `<root>/paseo/worktrees/<random>/<name>`. */
function worktreeIn(root: string): RegExp {
  return new RegExp(`${root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/paseo/worktrees/[^/\\s"\\\\]+/[^/\\s"\\\\]+`);
}

function scrubText(text: string, root: string): string {
  // Context blocks the agent adds about the machine: Claude Code's reminders, Codex's shell, timezone and date.
  let out = text.replace(/<(system-reminder|environment_context)>[\s\S]*?<\/\1>/g, "");
  out = out.split(root).join("<root>");
  return out
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    .replace(/\bwks_[0-9a-f]+/g, "<workspace>")
    // Paseo stamps each plugin message it hands an agent with a fresh id (`<paseo-system … message-id="…">`).
    .replace(/message-id="[^"]*"/g, 'message-id="<id>"')
    // Worktrees Paseo creates (Discuss's explainer): a random directory, and a branch named with the time.
    .replace(/<root>\/paseo\/worktrees\/[^/\s"\\]+\/[^/\s"\\]+/g, "<root>/paseo/worktrees/<worktree>")
    .replace(/\bexplain-a\d+-[0-9a-z]+\b/g, "explain-<branch>")
    // `ls -l` lines: keep the type and name; owner, size and mtime differ between machines and runs.
    .replace(/^([-dl])[rwxsStT-]{9}[@+.]?\s+\d+\s+\S+\s+\S+\s+\d+\s+\w{3}\s+\d{1,2}\s+[\d:]{4,5}\s+(.*)$/gm, "$1 $2")
    .replace(/^total \d+$/gm, "total <n>")
    // A missing path: BSD ls (macOS) says "ls: x: No such file…", GNU ls (CI) "ls: cannot access 'x': No such file…".
    .replace(/^ls: (?:cannot access '([^'\n]+)'|([^:\n]+)): No such file or directory$/gm, "ls: $1$2: No such file or directory")
    // Node prefixes its warnings with the process id: "(node:57894) [MODULE_TYPELESS_PACKAGE_JSON] Warning: …".
    .replace(/\(node:\d+\)/g, "(node:<pid>)")
    // A mis-quoted command's error: bash 3.2 (macOS) and bash 5 (CI) word it, and exit with it, differently.
    .replace(/(?:^\/bin\/bash: (?:eval: )?line \d+: (?:unexpected EOF|syntax error)[^\n]*(?:\n|$))+/gm, "<shell syntax error>\n")
    // Then bash echoes the offending line, numbered 0 by bash 3.2 and 1 by bash 5.
    .replace(/^<shell syntax error>\n(?:\/bin\/bash: (?:eval: )?line \d+: `[^\n]*(?:\n|$))+/gm, "<shell syntax error>\n")
    // A failed command's exit code is the platform's: `ls` of a missing file exits 1 on macOS (BSD) and 2 on Linux (GNU).
    .replace(/^Exit code \d+$/gm, "Exit code <n>")
    // Codex's exec tool output: a random chunk id and the time the command took.
    .replace(/"chunk_id":"[0-9a-f]+"/g, '"chunk_id":"<id>"')
    .replace(/"wall_time_seconds":[\d.e-]+/g, '"wall_time_seconds":<n>')
    .replace(/Wall time [\d.]+ seconds/g, "Wall time <n> seconds")
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z/g, "<time>")
    .replace(/\d{4}-\d{2}-\d{2}/g, "<date>")
    .trim();
}

/**
 * `canonical` for a Responses API request (Codex): `instructions` stand in for the system prompt, and
 * `input` items for the messages. Reasoning items (encrypted, different every run) are left out.
 */
export function canonicalResponses(body: any, root: string): Canonical {
  const messages: Canonical["messages"] = [];
  for (const { type, role, status, call_id, encrypted_content, ...item } of body.input ?? []) {
    if (type === "reasoning") continue;
    const content = Array.isArray(item.content)
      ? item.content.map((part: any) => scrubValue(part, root)).filter((part: any) => part.text !== "")
      : scrubValue(item.content ?? item, root);
    if (Array.isArray(content) && content.length === 0) continue;
    messages.push({ role: role ?? type, content });
  }
  return { model: body.model, system: scrubText(body.instructions ?? "", root).slice(0, 120), messages };
}
