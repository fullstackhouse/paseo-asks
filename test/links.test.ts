import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { beforeEach, describe, expect, it } from "vitest";
import { linkProblem, type FileKind } from "../server/links";
import { Outbox, type Courier } from "../server/outbox";
import { AsksService } from "../server/service";
import { AskStore } from "../server/store";
import { fileLinkMarkdown } from "../shared/links";

const disk: Record<string, FileKind> = { "/w/atlas/index.html": "file", "/w/my notes.md": "file", "/w/a.ts": "file", "/w/atlas": "directory", "/w/secret": "unreadable" };
const problem = (url: string) => linkProblem(url, (path) => disk[path] ?? "missing");

describe("linkProblem", () => {
  it.each([
    "https://example.com/a",
    "http://localhost:3000/prototypes/x/index.html",
    "file:///w/atlas/index.html",
    "file:///w/atlas/index.html#Q1",
    "file:///w/my%20notes.md",
    "file:///w/a.ts:42",
    "file:///w/a.ts:42-50",
    "file:///w/a.ts#L42",
    "paseo://h/srv_1/agent/0507079b-0560",
    "paseo://h/srv_1/workspace/wks_1",
    "paseo://settings/hosts",
    "mailto:a@example.com",
    "tel:5550100",
    "vscode://file/w/a.ts",
  ])("accepts %s", (url) => expect(problem(url)).toBeNull());

  it.each([
    ["file:///w/gone/index.html", "doesn't exist"],
    ["file:///w/atlas", "is a folder"],
    ["file://server/share/a.html", "isn't a file on this machine"],
    ["localhost:3000/x", "use http://localhost:3000/x"],
    ["example.com:8080", "use http://example.com:8080"],
    ["sandbox:/w/a.ts", "use file:///w/a.ts"],
    ["file:///w/secret", "can't be read"],
    ["paseo://settings/plugins", "no such screen"],
    ["data:text/html,hi", "doesn't open data: links"],
    ["paseo://h/srv_1/file/a", "no such screen"],
  ])("refuses %s", (url, reason) => expect(problem(url)).toContain(reason));
});

describe("fileLinkMarkdown", () => {
  it("keeps the anchor, and the label's own markup as text", () => {
    expect(fileLinkMarkdown({ label: "Atlas [Q1] *new*", url: "file:///w/a (1)/index.html#Q1" })).toBe(
      "[Atlas &#91;Q1&#93; &#42;new&#42; ↗](<file:///w/a%20(1)/index.html#Q1>)",
    );
  });
});

describe("asks with links", () => {
  const WS = "wks_1";
  let store: AskStore;
  let service: AsksService;
  let atlas: string;

  beforeEach(() => {
    const dir = mkdtempSync(join(tmpdir(), "asks-links-"));
    mkdirSync(join(dir, "atlas"));
    writeFileSync(join(dir, "atlas/index.html"), "<h1>Atlas</h1>");
    atlas = `${pathToFileURL(join(dir, "atlas/index.html")).href}#Q1`;
    const courier: Courier = { state: async () => "idle", send: async () => {} };
    store = new AskStore(dir);
    service = new AsksService(store, new Outbox(dir, courier), async () => WS);
  });

  const create = (extra: object) => service.callTool("owner", "ask_create", { kind: "review", title: "Look at the atlas", ...extra });

  it("records a link to a file on disk, anchor included", async () => {
    expect((await create({ links: [{ label: "Atlas", url: atlas }] })).isError).toBeFalsy();
    expect(store.get(WS, "A1")?.links[0]?.url).toBe(atlas);
  });

  it("refuses a link that opens nothing, and saves nothing", async () => {
    const result = await create({ links: [{ label: "Atlas", url: atlas.replace("index", "gone") }] });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Link "Atlas"');
    expect(store.list(WS)).toEqual([]);
  });

  it("sends a file behind a button to links", async () => {
    const result = await create({ actions: [{ label: "Open atlas", kind: "open", url: atlas }] });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('put this URL in "links"');
  });

  it("ignores a url on a button that doesn't open it", async () => {
    expect((await create({ actions: [{ label: "Fix it", kind: "send", prompt: "Fix it", url: atlas }] })).isError).toBeFalsy();
  });

  it("says how to write a bare path", async () => {
    expect((await create({ links: [{ label: "Atlas", url: "/w/atlas/index.html" }] })).text).toContain("file:///absolute/path");
  });

  it("checks new links on an update, but lets an ask close", async () => {
    await create({});
    const links = [{ label: "Atlas", url: "file:///nowhere/index.html" }];
    expect((await service.callTool("owner", "ask_update", { id: "A1", links })).isError).toBe(true);
    expect((await service.callTool("owner", "ask_update", { id: "A1", links, status: "done" })).isError).toBeFalsy();
  });
});
