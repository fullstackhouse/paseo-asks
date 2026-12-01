// Temporary evidence for fullstackhouse/paseo-asks (useRpc path); not committed to this repo.
// Drives Paseo's real DaemonClient through each failure a plugin RPC can end in, and checks how the plugin reads it.
import { afterEach, expect, test, vi } from "vitest";
import { DaemonClient, type DaemonTransport } from "./daemon-client";
import { sendFailure as classify } from "<plugin worktree>/client/all-hosts";
import { actOnAsk } from "<plugin worktree>/shared/asks";
import { callPluginRpc } from "../../plugin/src/rpc";

/** As `useRpc`: `callPluginRpc` over the installation's `client.invokePluginRpc`. */
const sendFailure = (error: unknown, label: string) => classify(error, label, "useRpc");

function createMockTransport() {
  const sent: Array<string | Uint8Array | ArrayBuffer> = [];

  let onMessage: (data: unknown) => void = () => {};
  let onOpen: () => void = () => {};
  let onClose: (_event?: unknown) => void = () => {};
  let onError: (_event?: unknown) => void = () => {};
  let serverInfoOrdinal = 1;

  const transport: DaemonTransport = {
    send: (data) => {
      sent.push(data);
      if (typeof data !== "string") {
        return;
      }
      const frame = JSON.parse(data) as { type?: string };
      if (frame.type === "ping") {
        onMessage(JSON.stringify({ type: "pong" }));
      }
    },
    close: () => {},
    onMessage: (handler) => {
      onMessage = (data) => handler(data, typeof data !== "string");
      (globalThis as { __asksDeliver?: (d: string) => void }).__asksDeliver = (d) => onMessage(d);
      return () => {};
    },
    onOpen: (handler) => {
      onOpen = handler;
      return () => {};
    },
    onClose: (handler) => {
      onClose = handler;
      return () => {};
    },
    onError: (handler) => {
      onError = handler;
      return () => {};
    },
  };

  return {
    transport,
    sent,
    triggerOpen: (options?: { preserveSent?: boolean; features?: Record<string, boolean> }) => {
      onOpen();
      if (!options?.preserveSent) {
        // Ignore HELLO handshake payloads in assertions.
        sent.length = 0;
      }
      onMessage(
        JSON.stringify({
          type: "session",
          message: {
            type: "status",
            payload: {
              status: "server_info",
              serverId: `srv_test_${serverInfoOrdinal++}`,
              hostname: null,
              version: null,
              features: options?.features ?? { ownedSubscriptions: true },
            },
          },
        }),
      );
    },
    triggerClose: (event?: unknown) => onClose(event),
    triggerError: (event?: unknown) => onError(event),
    triggerMessage: (data: unknown) => onMessage(data),
  };
}


const clients: DaemonClient[] = [];
afterEach(async () => {
  for (const client of clients.splice(0)) await client.close().catch(() => undefined);
  vi.useRealTimers();
});

async function connected() {
  vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout", "setInterval", "clearInterval", "performance"] });
  const mock = createMockTransport();
  const client = new DaemonClient({ url: "ws://test", clientId: "clsk_asks_evidence", reconnect: { enabled: false }, transportFactory: () => mock.transport });
  clients.push(client);
  const connecting = client.connect();
  mock.triggerOpen();
  await connecting;
  return { client, mock };
}

const act = (client: DaemonClient) =>
  callPluginRpc(actOnAsk, (method, input) => client.invokePluginRpc("paseo-asks", method, input), { workspaceId: "w", id: "A3", verb: "done" }).then(
    () => { throw new Error("expected a failure"); },
    (error: unknown) => error,
  );

test("no response within 60 s on a live connection: DAEMON_REQUEST_TIMEOUT, read as unknown", async () => {
  const { client } = await connected();
  const outcome = act(client);
  await vi.advanceTimersByTimeAsync(60_000);
  const error = await outcome;
  expect(error).toMatchObject({ code: "DAEMON_REQUEST_TIMEOUT" });
  expect((error as { outcome?: string }).outcome).toBeUndefined();
  expect(client.isConnected).toBe(true);
  expect(sendFailure(error, "laptop")).toMatchObject({ unknown: true, reason: "timeout" });
});

test("connection lost after the request went out: outcome unknown", async () => {
  const { client, mock } = await connected();
  const outcome = act(client);
  await vi.advanceTimersByTimeAsync(0);
  mock.triggerClose({ code: 1006 });
  const error = await outcome;
  expect(error).toMatchObject({ code: "DAEMON_CONNECTION_LOST", outcome: "unknown" });
  expect(sendFailure(error, "laptop")).toMatchObject({ unknown: true, reason: "connection_lost" });
});

test("not connected: DAEMON_CONNECTION_LOST without outcome, nothing sent", async () => {
  const { client, mock } = await connected();
  mock.triggerClose({ code: 1006 });
  await vi.advanceTimersByTimeAsync(0);
  const error = await act(client);
  expect(error).toMatchObject({ code: "DAEMON_CONNECTION_LOST" });
  expect((error as { outcome?: string }).outcome).toBeUndefined();
  expect(sendFailure(error, "laptop").unknown).toBe(false);
});

test("the client is closed (connection replaced) while the request waits: no code, read as unknown", async () => {
  const { client } = await connected();
  const outcome = act(client);
  await vi.advanceTimersByTimeAsync(0);
  await client.close();
  const error = await outcome;
  expect((error as { code?: string }).code).toBeUndefined();
  expect(sendFailure(error, "laptop")).toMatchObject({ unknown: true, reason: "unexplained" });
});

test("the daemon answers rpc_error handler_error: read as unknown", async () => {
  const { client, mock } = await connected();
  const outcome = act(client);
  await vi.advanceTimersByTimeAsync(0);
  const sent = mock.sent.map((frame) => JSON.parse(String(frame))).find((frame) => frame?.message?.type === "plugin.rpc.invoke.request");
  const requestId = sent.message.requestId;
  // Deliver through the onMessage handler the client registered.
  (globalThis as { __asksDeliver?: (d: string) => void }).__asksDeliver!(
    JSON.stringify({ type: "session", message: { type: "rpc_error", payload: { requestId, requestType: "plugin.rpc.invoke.request", error: "Request failed: Plugin RPC timed out: paseo-asks.invoke", code: "handler_error" } } }),
  );
  const error = await outcome;
  expect(error).toMatchObject({ code: "handler_error" });
  expect(sendFailure(error, "laptop")).toMatchObject({ unknown: true, reason: "host_error" });
});

test("the host answered something that isn't the contract's output: useRpc's own ZodError, read as unknown", async () => {
  const { client, mock } = await connected();
  const outcome = act(client);
  await vi.advanceTimersByTimeAsync(0);
  const sent = mock.sent.map((frame) => JSON.parse(String(frame))).find((frame) => frame?.message?.type === "plugin.rpc.invoke.request");
  (globalThis as { __asksDeliver?: (d: string) => void }).__asksDeliver!(
    JSON.stringify({ type: "session", message: { type: "plugin.rpc.invoke.response", payload: { requestId: sent.message.requestId, output: { nope: true } } } }),
  );
  const error = await outcome;
  expect(error).toMatchObject({ name: "ZodError" });
  expect((error as { code?: string }).code).toBeUndefined();
  expect(sendFailure(error, "laptop")).toMatchObject({ unknown: true, reason: "unreadable_answer" });
});

test("the session isn't authorized (access_denied): not proof by its code alone, read as unknown", async () => {
  const { client, mock } = await connected();
  const outcome = act(client);
  await vi.advanceTimersByTimeAsync(0);
  const sent = mock.sent.map((frame) => JSON.parse(String(frame))).find((frame) => frame?.message?.type === "plugin.rpc.invoke.request");
  (globalThis as { __asksDeliver?: (d: string) => void }).__asksDeliver!(
    JSON.stringify({ type: "session", message: { type: "rpc_error", payload: { requestId: sent.message.requestId, requestType: "plugin.rpc.invoke.request", error: "Session is not authorized", code: "access_denied" } } }),
  );
  expect(sendFailure(await outcome, "laptop")).toMatchObject({ unknown: true, reason: "unexplained" });
});
