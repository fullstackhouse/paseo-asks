// Temporary evidence capture for fullstackhouse/paseo-asks (every-host Asks list); not committed to this repo.
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, test } from "../support/fixtures";
import { gotoAppShell } from "../support/helpers/app";
import { addConnectedHostAndReload } from "../support/helpers/hosts";
import { startIsolatedHostDaemon } from "../support/helpers/isolated-host-daemon";
import { connectNewWorkspaceDaemonClient } from "../support/helpers/new-workspace";

const OUT = process.env.ASKS_EVIDENCE_OUT ?? "/tmp/asks-hosts/evidence";
const PLUGIN_A = process.env.ASKS_PLUGIN_A ?? "/tmp/asks-hosts/plugin-a";
const PLUGIN_B = process.env.ASKS_PLUGIN_B ?? "/tmp/asks-hosts/plugin-b";

const now = Date.now();
const at = (minutes: number) => new Date(now - minutes * 60_000).toISOString();

/** Made-up asks. Both hosts have an A3; `checkout` and `other` are real workspaces on that host. */
function seedAsks(host: "work-box" | "laptop", checkout: string, otherWorkspace: string) {
  const shared = {
    id: "A3",
    workspaceId: checkout,
    ownerAgentId: "agent-demo",
    kind: "decision",
    title: host === "work-box" ? "Keep carts in Redis or Postgres?" : "Ship the coupon banner on Friday or Monday?",
    body: host === "work-box" ? "Carts need a home before the checkout rework." : "Marketing asked for Friday; QA prefers Monday.",
    actions:
      host === "work-box"
        ? [
            { id: "a1", label: "Postgres", kind: "resolve", recommended: true },
            { id: "a2", label: "Redis", kind: "resolve" },
          ]
        : [
            { id: "a1", label: "Friday", kind: "resolve" },
            { id: "a2", label: "Monday", kind: "resolve", recommended: true },
          ],
    links: [],
    status: "open",
    createdAt: host === "work-box" ? at(50) : at(40),
    updatedAt: host === "work-box" ? at(50) : at(40),
  };
  const other = {
    id: "A1",
    workspaceId: otherWorkspace,
    ownerAgentId: "agent-demo",
    kind: "followup",
    title: host === "work-box" ? "Rotate the staging TLS certificate" : "Publish the onboarding guide draft",
    actions: [{ id: "a1", label: host === "work-box" ? "Rotate now" : "Publish", kind: "send", prompt: "Do it", recommended: true }],
    links: [],
    status: "open",
    // Its made-up owner doesn't exist; seeded archived, so the plugin doesn't change it after the answer.
    orphaned: true,
    createdAt: at(30),
    updatedAt: at(30),
  };
  const slow = {
    ...other,
    id: "A2",
    title: "Rename the staging bucket to shop-staging",
    actions: [{ id: "a1", label: "Rename", kind: "send", prompt: "Rename it", recommended: true }],
    createdAt: at(20),
    updatedAt: at(20),
  };
  const twice = {
    ...other,
    id: "A4",
    title: "Publish the release notes for 2.4",
    actions: [{ id: "a1", label: "Publish", kind: "send", prompt: "Publish them", recommended: true }],
    createdAt: at(15),
    updatedAt: at(15),
  };
  const others = host === "laptop" ? [other, slow, twice] : [other];
  return { [checkout]: { nextId: 4, asks: [shared] }, [otherWorkspace]: { nextId: 5, asks: others } };
}

type WorkspaceClient = { createWorkspace(input: unknown): Promise<unknown>; removeProject(projectId: string): Promise<unknown> };
/** Projects the spec's workspaces created, removed at the end so the run leaves the worker daemon as it found it. */
const createdProjects: { client: WorkspaceClient; projectId: string }[] = [];
async function workspace(client: WorkspaceClient, name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), `asks-evidence-${name}-`));
  const result = (await client.createWorkspace({ source: { kind: "directory", path: dir } })) as Record<string, any>;
  const created = result?.workspace ?? result?.payload?.workspace ?? result;
  const id = created?.id;
  if (typeof id !== "string") throw new Error(`no workspace id in ${JSON.stringify(result).slice(0, 500)}`);
  if (typeof created.projectId === "string") createdProjects.push({ client, projectId: created.projectId });
  return id;
}

async function seed(home: string, host: "work-box" | "laptop", client: WorkspaceClient) {
  const dir = path.join(home, "plugin-data", "asks", "workspaces");
  await mkdir(dir, { recursive: true });
  const checkout = await workspace(client, host === "work-box" ? "shop-api" : "shop-web");
  const other = await workspace(client, host === "work-box" ? "infra" : "docs");
  for (const [workspaceId, file] of Object.entries(seedAsks(host, checkout, other))) {
    await writeFile(path.join(dir, `${workspaceId}.json`), JSON.stringify(file, null, 2));
  }
}

type AskState = { id: string; workspaceId: string; status: string; outcome?: { label?: string } };
async function asksOn(client: { invokePluginRpc(id: string, method: string, input: unknown): Promise<unknown> }) {
  const { asks } = (await client.invokePluginRpc("paseo-asks", "asks.list", { includeClosed: true })) as { asks: AskState[] };
  return asks;
}

test("paseo-asks evidence: one Asks list across two hosts", async ({ page }) => {
  test.setTimeout(900_000);
  await mkdir(OUT, { recursive: true });
  await page.setViewportSize({ width: 1280, height: 800 });
  const primaryHome = process.env.E2E_PASEO_HOME!;
  const primary = await connectNewWorkspaceDaemonClient({ ownProjects: false });
  const secondary = await startIsolatedHostDaemon("asks-laptop");
  let remote = await connectNewWorkspaceDaemonClient({ port: secondary.port, ownProjects: false });
  const log: string[] = [];
  const note = (line: string) => {
    log.push(`${new Date().toISOString()} ${line}`);
  };
  try {
    page.on("console", (message) => {
      const text = message.text();
      if (/plugin|asks|Plugin/.test(text) && !text.includes("Require cycle")) note(`console ${message.type()}: ${text.slice(0, 600)}`);
    });
    await seed(primaryHome, "work-box", primary as unknown as WorkspaceClient);
    await seed(secondary.paseoHome, "laptop", remote as unknown as WorkspaceClient);
    await primary.patchDaemonConfig({ pluginsEnabled: true });
    await primary.installDirectoryPlugin(PLUGIN_A);
    await remote.patchDaemonConfig({ pluginsEnabled: true });
    await remote.installDirectoryPlugin(PLUGIN_B);
    for (const home of [primaryHome, secondary.paseoHome]) {
      await expect.poll(() => existsSync(path.join(home, "plugin-data", "asks", "server.json")), { timeout: 90_000 }).toBe(true);
    }
    note(`work-box asks: ${JSON.stringify(await asksOn(primary))}`);
    note(`laptop asks: ${JSON.stringify(await asksOn(remote))}`);
    note(`work-box plugins: ${JSON.stringify(await (primary as any).listPlugins())}`.slice(0, 1500));

    // The page's socket to laptop goes through this relay. When `cut` is set, the next asks.act request is passed to
    // laptop, its answer is swallowed and the socket closed: the app sees the connection drop after sending.
    let cut = false;
    // After the cut, laptop stays unreachable from the page for a while: the answer's outcome stays unknown.
    let refuseUntil = 0;
    let dropCurrent = () => undefined as void;
    // When `hold` is set, the next asks.act to laptop is held back (not passed on) until `releaseHeld()`: laptop takes
    // the answer only after the app's 60 s request limit ran out.
    let hold = false;
    let releaseHeld = () => undefined as void;
    // When `holdLists` is set, laptop's answers to the store's asks.list reads (input {}) are held back: a read that
    // started before an answer can then land after it, and the follow-up read stays slow.
    let holdLists = false;
    const listRequests = new Set<string>();
    const heldLists: (() => void)[] = [];
    let actsToLaptop = 0;
    await page.routeWebSocket(new RegExp(`:${secondary.port}(/|$)`), (ws) => {
      if (Date.now() < refuseUntil) {
        note("relay: refused a reconnect to laptop");
        void Promise.resolve().then(() => ws.close({ code: 4001, reason: "evidence: laptop unreachable" })).catch(() => undefined);
        return;
      }
      const server = ws.connectToServer();
      dropCurrent = () => {
        void Promise.resolve().then(() => ws.close({ code: 4002, reason: "evidence: laptop offline" })).catch(() => undefined);
        void Promise.resolve().then(() => server.close()).catch(() => undefined);
      };
      let swallow = false;
      note(`relay: page opened a socket to laptop (${ws.url()})`);
      ws.onClose((code) => note(`relay: page side closed ${code}`));
      server.onClose((code) => note(`relay: laptop side closed ${code}`));
      ws.onMessage((message) => {
        const text = typeof message === "string" ? message : message.toString("utf8");
        try {
          const frame = JSON.parse(text) as { message?: { type?: string; method?: string; requestId?: string; input?: Record<string, unknown> } };
          const request = frame.message;
          if (request?.type === "plugin.rpc.invoke.request" && request.method === "asks.list" && request.input && !("includeClosed" in request.input))
            listRequests.add(request.requestId!);
          if (request?.type === "plugin.rpc.invoke.request" && request.method === "asks.act") actsToLaptop++;
        } catch {
          // Not JSON (a binary frame): pass it on.
        }
        if (hold && text.includes("asks.act")) {
          hold = false;
          note("relay: holding an asks.act to laptop");
          releaseHeld = () => {
            note("relay: passed the held asks.act to laptop");
            server.send(message);
          };
          return;
        }
        if (cut && text.includes("asks.act")) {
          cut = false;
          swallow = true;
          refuseUntil = Date.now() + 10_000;
          note(`relay: passed asks.act to laptop, then cut the socket`);
          server.send(message);
          setTimeout(() => {
            void Promise.resolve()
              .then(() => ws.close({ code: 4000, reason: "evidence: cut after send" }))
              .catch((error) => note(`relay: close failed ${String(error)}`));
            void Promise.resolve()
              .then(() => server.close({ code: 4000, reason: "evidence: cut after send" }))
              .catch(() => undefined);
          }, 300);
          return;
        }
        server.send(message);
      });
      server.onMessage((message) => {
        if (swallow) return;
        if (holdLists) {
          const text = typeof message === "string" ? message : message.toString("utf8");
          const requestId = /"requestId":"([^"]+)"/.exec(text)?.[1];
          if (requestId && listRequests.has(requestId) && text.includes("plugin.rpc.invoke.response")) {
            note(`relay: holding laptop's answer to an asks.list read (${heldLists.length + 1} held)`);
            heldLists.push(() => ws.send(message));
            return;
          }
        }
        ws.send(message);
      });
    });

    await gotoAppShell(page);
    await addConnectedHostAndReload(page, { serverId: secondary.serverId, label: "laptop", port: secondary.port, primaryLabel: "work-box" });

    // 1. One list: both hosts' asks, both A3s, each labelled with its host; no host picker.
    await page.waitForTimeout(8000);
    note(`sidebar badge: ${await page.locator('[aria-label*="waiting"], [aria-label*="not counted"], [aria-label*="loading"]').first().getAttribute("aria-label").catch(() => "none")}`);
    await page.getByRole("button", { name: /^Asks/ }).first().click();
    await page.waitForTimeout(5000);
    note(`url after opening Asks: ${page.url()}`);
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/debug-after-open.png` });
    const workBoxA3 = page.getByRole("button", { name: /Keep carts in Redis or Postgres\?, [^,]+, on work-box/ });
    const laptopA3 = page.getByRole("button", { name: /Ship the coupon banner on Friday or Monday\?, [^,]+, on laptop/ });
    await expect(workBoxA3).toBeVisible({ timeout: 60_000 });
    await expect(laptopA3).toBeVisible({ timeout: 60_000 });
    await expect(page.getByText("A3 · work-box", { exact: true }).first()).toBeVisible();
    await expect(page.getByText("A3 · laptop", { exact: true }).first()).toBeVisible();
    await expect(page.getByTestId("plugin-host-filter-trigger").filter({ visible: true })).toHaveCount(0);
    await expect(page.getByLabel("6 waiting on you", { exact: true })).toBeVisible();
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/1-desktop-both-hosts.png` });

    // 2. An answer goes to its own host only: press laptop A3's "Monday".
    await laptopA3.click();
    await page.getByRole("button", { name: "Monday", exact: true }).click();
    await expect.poll(async () => (await asksOn(remote)).find((ask) => ask.id === "A3")?.status, { timeout: 30_000 }).toBe("done");
    expect((await asksOn(primary)).find((ask) => ask.id === "A3")?.status).toBe("open");
    note(`after Monday: laptop A3 ${JSON.stringify((await asksOn(remote)).find((ask) => ask.id === "A3"))}`);
    note(`after Monday: work-box A3 ${JSON.stringify((await asksOn(primary)).find((ask) => ask.id === "A3"))}`);
    await expect(laptopA3).toHaveCount(0, { timeout: 30_000 });
    await expect(page.getByLabel("5 waiting on you", { exact: true })).toBeVisible();
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/2-desktop-answered-on-laptop-only.png` });

    // 2b. An older read lands after an answer: the ask must not become answerable again.
    const laptopA4 = page.getByRole("button", { name: /Publish the release notes for 2\.4, [^,]+, on laptop/ });
    await laptopA4.click();
    holdLists = true;
    // Wait for the store's next read of laptop (the 30 s backstop): it is held, so it started before the answer.
    await expect.poll(() => heldLists.length, { timeout: 45_000 }).toBeGreaterThanOrEqual(1);
    const actsBefore = actsToLaptop;
    await page.getByRole("button", { name: "Publish", exact: true }).click();
    await expect.poll(async () => (await asksOn(remote)).find((ask) => ask.id === "A4")?.status, { timeout: 30_000 }).toBe("in_progress");
    // The older read lands now, carrying A4 as it was (open); the follow-up read is held too (slow).
    heldLists.shift()!();
    await page.waitForTimeout(1500);
    note(`older read released; ${heldLists.length} read(s) still held`);
    // Not back in Needs you, and nothing to press.
    await expect(laptopA4).toHaveCount(0);
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/2b-desktop-older-read-not-answerable.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Show as list" }).click();
    // The held follow-up read passes its 10 s limit at some point: then laptop's asks are under Other, out of date.
    const a4Row = page.getByRole("button", { name: /Publish the release notes for 2\.4, [^,]+, on laptop/ });
    if ((await a4Row.count()) === 0) await page.getByRole("button", { name: /^Other, / }).click();
    await a4Row.click();
    await expect(page.getByText(/Sent to laptop\. It can be answered again once laptop confirms it\./)).toBeVisible();
    // Nothing to press: the button is disabled, or gone while laptop's asks are out of date.
    const publish = page.getByRole("button", { name: "Publish", exact: true });
    if ((await publish.count()) > 0) {
      await expect(publish).toBeDisabled();
      await publish.click({ force: true }).catch(() => undefined);
    }
    await page.waitForTimeout(500);
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/2c-phone-older-read-locked.png` });
    expect(actsToLaptop - actsBefore).toBe(1);
    // The fresh read comes back: A4 shows in progress, and laptop's record holds exactly one answer.
    holdLists = false;
    for (const send of heldLists.splice(0)) send();
    await expect(page.getByText(/Sent to laptop\. It can be answered again/)).toHaveCount(0, { timeout: 30_000 });
    const a4 = (await asksOn(remote)).find((ask) => ask.id === "A4") as AskState & { undo?: { what: string; prev: { status: string } } };
    note(`older read: laptop A4 ${JSON.stringify(a4)}`);
    expect(a4.status).toBe("in_progress");
    expect(a4.undo?.what).toBe('chose "Publish"');
    expect(a4.undo?.prev.status).toBe("open");
    expect(actsToLaptop - actsBefore).toBe(1);
    await page.getByRole("button", { name: /^Needs you, / }).click();
    await page.getByRole("button", { name: "Go through them one card at a time" }).click().catch(() => undefined);
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(800);

    // 3. The connection to laptop drops right after an answer went out: the outcome is unknown.
    const laptopA1 = page.getByRole("button", { name: /Publish the onboarding guide draft, [^,]+, on laptop/ });
    await laptopA1.click();
    const reply = page.getByPlaceholder("Reply to the agent…").filter({ visible: true });
    await reply.fill("Publish after the copy edit");
    cut = true;
    await page.getByRole("button", { name: "Send reply" }).filter({ visible: true }).click();
    await expect(page.getByText(/This may or may not have reached laptop/).first()).toBeVisible({ timeout: 30_000 });
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/3a-desktop-unknown-outcome-toast.png` });
    // Laptop can't be read now: its asks are under Other, out of date. The answered card keeps the unknown outcome
    // and the text, and offers nothing to press.
    await expect(page.getByText(/^laptop is offline\./).first()).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: /^Other, / }).click();
    await laptopA1.click();
    await expect(page.getByText(/This may or may not have reached laptop/).first()).toBeVisible();
    await expect(page.getByText(/Your text, kept until laptop is back: “Publish after the copy edit”/)).toBeVisible();
    await expect(page.getByRole("button", { name: "Publish", exact: true })).toHaveCount(0);
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/3b-desktop-unknown-outcome-laptop-offline.png` });
    note(`unknown outcome shown; laptop A1 now ${JSON.stringify((await asksOn(remote)).find((ask) => ask.id === "A1"))}`);
    // Laptop reconnects; a read after the grace period settles it.
    await expect.poll(async () => (await asksOn(remote)).find((ask) => ask.id === "A1")?.status, { timeout: 30_000 }).toBe("in_progress");
    await expect(page.getByText(/A1: It reached laptop\./).first()).toBeVisible({ timeout: 60_000 });
    await page.getByRole("button", { name: /^In progress, / }).click();
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/4-desktop-unknown-settled-reached.png` });
    await page.getByRole("button", { name: /^Needs you, / }).click();

    // 4. Laptop goes offline: its asks stay, out of date, without actions; the count warns.
    // 3c. Laptop takes an answer only after the app's request limit (60 s) ran out, then applies it.
    const laptopA2 = page.getByRole("button", { name: /Rename the staging bucket to shop-staging, [^,]+, on laptop/ });
    await laptopA2.click();
    hold = true;
    await page.getByRole("button", { name: "Rename", exact: true }).click();
    // No answer: after 60 s the app gives up with DAEMON_REQUEST_TIMEOUT. It must not call it safe to send again.
    await expect(page.getByText(/This may or may not have reached laptop: laptop didn't answer in time/).first()).toBeVisible({ timeout: 90_000 });
    await expect(page.getByRole("button", { name: "Rename", exact: true })).toBeDisabled();
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/3c-desktop-timeout-unknown.png` });
    // A read finds no sign of it: still locked, and only a deliberate "I've checked" would unlock it.
    await expect(page.getByText(/There's no sign it reached laptop\. It may still arrive/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Rename", exact: true })).toBeDisabled();
    await expect(page.getByRole("button", { name: "I've checked" })).toBeVisible();
    await expect(page.getByText(/didn't reach|safe to send/i)).toHaveCount(0);
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/3d-desktop-timeout-no-sign.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.getByRole("button", { name: "Show as list" }).click().catch(() => undefined);
    await page.getByRole("button", { name: /Rename the staging bucket to shop-staging, [^,]+, on laptop/ }).click();
    await page.waitForTimeout(800);
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/3e-phone-timeout-no-sign.png` });
    await page.getByRole("button", { name: "Go through them one card at a time" }).click();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.waitForTimeout(800);
    expect((await asksOn(remote)).find((ask) => ask.id === "A2")?.status).toBe("open");
    // Laptop now applies the answer it was given; the app settles it as reached, without anyone sending it again.
    releaseHeld();
    await expect.poll(async () => (await asksOn(remote)).find((ask) => ask.id === "A2")?.status, { timeout: 30_000 }).toBe("in_progress");
    await expect(page.getByText(/A2: It reached laptop\./).first()).toBeVisible({ timeout: 60_000 });
    const a2 = (await asksOn(remote)).find((ask) => ask.id === "A2") as AskState & { undo?: { what: string; prev: { status: string } } };
    note(`slow host: laptop A2 after release ${JSON.stringify(a2)}`);
    // Applied once: one undo record, made from the ask as the human saw it (open).
    expect(a2.undo?.what).toBe('chose "Rename"');
    expect(a2.undo?.prev.status).toBe("open");
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/3f-desktop-timeout-reached.png` });

    // Laptop's daemon stops (its temporary home only); the app loses it.
    await remote.close().catch(() => undefined);
    await promisify(execFile)(process.execPath, [path.resolve(__dirname, "../../../cli/dist/index.js"), "daemon", "stop", "--home", secondary.paseoHome, "--force"], { timeout: 30_000 });
    note("laptop daemon stopped");
    await expect(page.getByText(/^laptop is offline\./).first()).toBeVisible({ timeout: 60_000 });
    await expect(page.getByLabel(/not counted: laptop/)).toBeVisible();
    await page.getByRole("button", { name: /^Other, / }).click();
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/5-desktop-laptop-offline.png` });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.waitForTimeout(1500);
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/6-phone-laptop-offline.png` });

    // 5. Laptop is back: refreshed, notice gone.
    await secondary.restart();
    note("laptop daemon restarted");
    remote = await connectNewWorkspaceDaemonClient({ port: secondary.port, ownProjects: false });
    await expect(page.getByText(/^laptop is offline\./)).toHaveCount(0, { timeout: 90_000 });
    await page.waitForTimeout(1500);
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/7-phone-laptop-back.png` });

    // 6. Asks removed from laptop: plugin_unavailable for that host only.
    await page.setViewportSize({ width: 1280, height: 800 });
    await remote.removePlugin("paseo-asks");
    await expect(page.getByText(/Asks isn't running on laptop/).first()).toBeVisible({ timeout: 60_000 });
    await expect(workBoxA3).toBeVisible();
    await page.mouse.move(1000, 700);
    await page.screenshot({ path: `${OUT}/8-desktop-plugin-unavailable.png` });
  } finally {
    for (const { client, projectId } of createdProjects.splice(0)) await client.removeProject(projectId).catch(() => undefined);
    await writeFile(`${OUT}/run-log.txt`, `${log.join("\n")}\n`).catch(() => undefined);
    await remote.close().catch(() => undefined);
    await secondary.close().catch(() => undefined);
    await primary.removePlugin("paseo-asks").catch(() => undefined);
    await primary.close().catch(() => undefined);
  }
});
