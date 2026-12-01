// Temporary evidence for fullstackhouse/paseo-asks (safe answers on panels, pills and chat cards); not committed here.
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { expect, test, type Page } from "../support/fixtures";
import { openAgentRoute, seedMockAgentWorkspace } from "../support/helpers/mock-agent";
import { openCommandCenter } from "../support/helpers/command-center";
import { submitMessageWithButton } from "../support/helpers/composer";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";

const OUT = process.env.ASKS_EVIDENCE_OUT!;
const PLUGIN = process.env.ASKS_PLUGIN!;
const ONLY_COUNT = process.env.ASKS_ONLY_COUNT === "1";
const DESKTOP = { width: 1280, height: 800 };
const PHONE = { width: 390, height: 844 };
const at = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString();

function asksFor(workspaceId: string) {
  const base = { workspaceId, ownerAgentId: "agent-demo", kind: "followup", links: [], status: "open", orphaned: true };
  return {
    nextId: 3,
    asks: [
      { ...base, id: "A1", title: "Publish the onboarding guide draft?", body: "The guide is ready for readers.",
        actions: [{ id: "a1", label: "Publish", kind: "send", prompt: "Publish it", recommended: true }, { id: "a2", label: "Hold it", kind: "resolve" }],
        createdAt: at(30), updatedAt: at(30) },
      { ...base, id: "A2", title: "Rename the staging bucket to shop-staging?", body: "Its name still says shop-test.",
        actions: [{ id: "a1", label: "Rename", kind: "send", prompt: "Rename it", recommended: true }, { id: "a2", label: "Keep the name", kind: "resolve" }],
        createdAt: at(20), updatedAt: at(20) },
    ],
  };
}

const visible = (page: Page, name: string) => page.getByRole("button", { name, exact: true }).filter({ visible: true });

test("answers from panels, pills and chat cards", async ({ page }) => {
  test.setTimeout(900_000);
  await mkdir(OUT, { recursive: true });
  await page.setViewportSize(DESKTOP);
  const home = process.env.E2E_PASEO_HOME!;
  const port = process.env.E2E_DAEMON_PORT!;
  const log: string[] = [`daemon port ${port}, home ${home}`];
  const note = (line: string) => void log.push(`${new Date().toISOString()} ${line}`);
  expect(port).not.toBe("6767");
  expect(home.startsWith(process.env.HOME! + "/.paseo")).toBe(false);

  const client = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const agent = await seedMockAgentWorkspace({ repoPrefix: "asks-surfaces-", title: "Onboarding guide", model: "e2e-fast-stream" });
  const listAll = async () =>
    ((await (client as any).invokePluginRpc("paseo-asks", "asks.list", { includeClosed: true, workspaceId: agent.workspaceId })) as {
      asks: { id: string; status: string; undo?: { what: string; prev: { status: string } } }[];
    }).asks;
  const askOn = async (id: string) => (await listAll()).find((ask) => ask.id === id)!;

  let holdAct = false;
  let releaseAct = () => undefined as void;
  let holdLists = false;
  const heldLists: (() => void)[] = [];
  const listIds = new Set<string>();
  const acts: string[] = [];
  let lists = 0;
  await page.routeWebSocket(new RegExp(`:${port}(/|$)`), (ws) => {
    const server = ws.connectToServer();
    ws.onMessage((message) => {
      const text = typeof message === "string" ? message : "";
      const request = text.includes("plugin.rpc.invoke.request") ? JSON.parse(text).message : undefined;
      if (request?.method === "asks.list") {
        lists++;
        listIds.add(request.requestId);
      }
      if (request?.method === "asks.act") {
        acts.push(`${request.input.id} ${request.input.verb} ${request.input.actionId ?? ""}`.trim());
        note(`app sent asks.act: ${acts.at(-1)}`);
        if (holdAct) {
          holdAct = false;
          note("relay: holding it");
          releaseAct = () => {
            note("relay: passed the held asks.act to the daemon");
            server.send(message);
          };
          return;
        }
      }
      server.send(message);
    });
    server.onMessage((message) => {
      const text = typeof message === "string" ? message : "";
      const id = holdLists && /"requestId":"([^"]+)"/.exec(text)?.[1];
      if (id && listIds.has(id) && text.includes("plugin.rpc.invoke.response")) return void heldLists.push(() => ws.send(message));
      ws.send(message);
    });
  });

  const closeSide = async () => {
    // The pill's side panel: its own Asks tab in the Explorer.
    await page.getByTestId("workspace-explorer-toggle").filter({ visible: true }).first().click();
    await page.waitForTimeout(800);
  };

  const shot = async (name: string) => {
    await page.mouse.move(5, 5);
    await page.waitForTimeout(600);
    await page.screenshot({ path: `${OUT}/${name}.png` });
  };

  /** The real workspace panel, as a tab: it has no "Refresh asks", which only the pill's side panel has. */
  const openPanelTab = async () => {
    const palette = await openCommandCenter(page);
    await palette.getByTestId("command-center-input").fill("Open asks for this workspace");
    await palette.getByRole("button", { name: "Open asks for this workspace", exact: true }).click();
    await expect(page.getByText("NEEDS YOU", { exact: true }).filter({ visible: true }).first()).toBeVisible({ timeout: 20_000 });
  };
  const both = async (name: string, message: RegExp, row: RegExp) => {
    for (const [size, viewport] of [["desktop", DESKTOP], ["phone", PHONE]] as const) {
      await page.setViewportSize(viewport);
      await page.waitForTimeout(2000);
      // The layout changes with the size, which rebuilds the panel with its rows folded.
      if (!(await page.getByText(message).filter({ visible: true }).count()))
        await page.getByRole("button", { name: row }).filter({ visible: true }).last().click();
      const text = page.getByText(message).filter({ visible: true }).last();
      await expect(text).toBeVisible();
      await text.evaluate((node) => (node as unknown as { scrollIntoView(o: object): void }).scrollIntoView({ block: "center" }));
      await shot(`${name}-${size}`);
    }
    await page.setViewportSize(DESKTOP);
    await page.waitForTimeout(2000);
  };

  try {
    const dir = path.join(home, "plugin-data", "asks", "workspaces");
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${agent.workspaceId}.json`), JSON.stringify(asksFor(agent.workspaceId)));
    await client.patchDaemonConfig({ pluginsEnabled: true });
    await client.installDirectoryPlugin(PLUGIN);
    await expect.poll(() => existsSync(path.join(home, "plugin-data", "asks", "server.json")), { timeout: 90_000 }).toBe(true);
    await openAgentRoute(page, agent);
    await submitMessageWithButton(page, "emit 2 tool agent stream updates");
    await agent.client.waitForFinish(agent.agentId, 30_000);
    await expect(visible(page, "Publish").first()).toBeVisible({ timeout: 60_000 });
    note(`asks: ${JSON.stringify((await listAll()).map(({ id, status }) => `${id} ${status}`))}`);

    // How often the app reads the asks with a chat card, the pills and the panel up.
    await page.getByRole("button", { name: "Asks", exact: true }).filter({ visible: true }).last().click();
    await page.waitForTimeout(6000);
    await shot(ONLY_COUNT ? "0-count" : "0-desktop-start");
    const before = lists;
    await page.waitForTimeout(60_000);
    note(`asks.list calls from the app in 60 s, idle: ${lists - before}`);
    if (ONLY_COUNT) return;

    // 1. The daemon gets A1's answer only after the app gave up on it (60 s).
    holdAct = true;
    const open = async (row: RegExp) => {
      const rows = page.getByRole("button", { name: row }).filter({ visible: true });
      note(`rows for ${row}: ${await rows.count()}`);
      return rows;
    };
    const panelRow = (await open(/^A1: Publish the onboarding/)).last();
    if ((await visible(page, "Publish").count()) < 2) await panelRow.click();
    note(`"Publish" buttons on screen (chat card + panel): ${await visible(page, "Publish").count()}`);
    const panelReply = page.getByPlaceholder("Reply to the agent…").filter({ visible: true }).last();
    await panelReply.fill("After the copy edit");
    await visible(page, "Publish").last().click();
    await expect(page.getByText(/This may or may not have reached .* didn't answer in time/).first()).toBeVisible({ timeout: 90_000 });
    for (const name of ["Publish", "Hold it"]) {
      const count = await visible(page, name).count();
      for (let index = 0; index < count; index++) {
        await expect(visible(page, name).nth(index)).toBeDisabled();
        await visible(page, name).nth(index).click({ force: true }).catch(() => undefined);
      }
      note(`"${name}": ${count} on screen, all disabled`);
    }
    await shot("1a-desktop-timeout-pill-and-chat-card");
    await expect(page.getByText(/There's no sign it reached/).first()).toBeVisible({ timeout: 30_000 });
    await expect(visible(page, "I've checked").first()).toBeVisible();
    await expect(page.getByText(/didn't reach|safe to send|resend/i)).toHaveCount(0);
    expect(await panelReply.inputValue()).toBe("After the copy edit");
    await shot("1b-desktop-no-sign-pill-and-chat-card");
    await both("1c-chat-card-no-sign", /^There's no sign it reached/, /^A1: Publish/);
    // The workspace panel wasn't open when the answer was sent; it shares the lock and the text.
    await closeSide();
    await openPanelTab();
    if (!(await page.getByText(/^There's no sign it reached/).filter({ visible: true }).count()))
      await page.getByRole("button", { name: /^A1: Publish the onboarding/ }).filter({ visible: true }).last().click();
    await expect(page.getByRole("button", { name: "Refresh asks" }).filter({ visible: true })).toHaveCount(0);
    for (const name of ["Publish", "Hold it"]) await expect(visible(page, name).last()).toBeDisabled();
    await expect(page.getByPlaceholder("Reply to the agent…").filter({ visible: true }).last()).toHaveValue("After the copy edit");
    note("workspace panel (a tab): locked, text shown");
    await both("1e-workspace-panel-no-sign", /^There's no sign it reached/, /^A1: Publish/);
    expect(acts.filter((act) => act.startsWith("A1"))).toEqual(["A1 action a1"]);
    expect((await askOn("A1")).status).toBe("open");
    releaseAct();
    await expect.poll(async () => (await askOn("A1")).status, { timeout: 30_000 }).toBe("in_progress");
    await expect(page.getByText(/There's no sign it reached/)).toHaveCount(0, { timeout: 30_000 });
    note(`A1 after the late answer: ${JSON.stringify(await askOn("A1"))}`);
    expect((await askOn("A1")).undo).toMatchObject({ what: 'chose "Publish"', prev: { status: "open" } });
    await page.setViewportSize(DESKTOP);
    await page.waitForTimeout(2500);
    await shot("1d-desktop-arrived-late");

    // 2. A2's answer goes through, but every read after it is slow: still shown open, and locked.
    if ((await visible(page, "Rename").count()) === 0) await (await open(/^A2: Rename the staging/)).last().click();
    await expect(page.getByRole("button", { name: "Refresh asks" }).filter({ visible: true })).toHaveCount(0);
    note("answering A2 from the workspace panel");
    holdLists = true;
    await visible(page, "Rename").last().click();
    await expect.poll(async () => (await askOn("A2")).status, { timeout: 30_000 }).toBe("in_progress");
    await page.waitForTimeout(9000); // past Undo's toast
    const sentText = /^Sent to .* It can be answered again once .* confirms it\.$/;
    if (!(await page.getByText(sentText).filter({ visible: true }).count()))
      await page.getByRole("button", { name: /^A2: Rename the staging/ }).filter({ visible: true }).last().click();
    await expect(page.getByText(/^Sent to .* It can be answered again once .* confirms it\.$/).filter({ visible: true }).first()).toBeVisible();
    for (const name of ["Rename", "Keep the name"]) {
      const count = await visible(page, name).count();
      for (let index = 0; index < count; index++) {
        await expect(visible(page, name).nth(index)).toBeDisabled();
        await visible(page, name).nth(index).click({ force: true }).catch(() => undefined);
      }
      note(`after the answer, "${name}": ${count} on screen, all disabled`);
    }
    await both("2a-workspace-panel-locked", sentText, /^A2: Rename/);
    await page.locator('[data-testid^="workspace-tab-agent_"]:visible').first().click();
    await page.waitForTimeout(1000);
    if (!(await page.getByText(sentText).filter({ visible: true }).count()))
      await page.getByRole("button", { name: /^A2: Rename the staging/ }).filter({ visible: true }).last().click();
    await expect(visible(page, "Keep the name").last()).toBeDisabled();
    await both("2b-chat-card-locked", sentText, /^A2: Rename/);
    expect(acts.filter((act) => act.startsWith("A2"))).toEqual(["A2 action a1"]);
    holdLists = false;
    for (const send of heldLists.splice(0)) send();
    await expect(page.getByText(/^Sent to .* It can be answered again/).filter({ visible: true })).toHaveCount(0, { timeout: 30_000 });
    note(`A2 at the end: ${JSON.stringify(await askOn("A2"))}`);
    note(`every asks.act the app sent: ${JSON.stringify(acts)}`);
  } catch (error) {
    await page.screenshot({ path: `${OUT}/failure.png` }).catch(() => undefined);
    throw error;
  } finally {
    await writeFile(`${OUT}/run-log.txt`, `${log.join("\n")}\n`);
    await client.removePlugin("paseo-asks").catch(() => undefined);
    await agent.cleanup().catch(() => undefined);
    await client.close().catch(() => undefined);
  }
});
