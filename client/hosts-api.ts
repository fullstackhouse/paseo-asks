import type { PaseoApi } from "@getpaseo/client";
import * as hostClient from "@getpaseo/plugin/client";
import type { HostSummary } from "./host-store";

/**
 * COMPAT(getPluginRpc): FSH apps from fullstackhouse/paseo#347 export `getPluginRpc(serverId)`, this plugin's RPCs
 * and subscriptions on a named host. Typed locally until the npm SDK pin has it. Older apps leave it undefined, and
 * the Asks screen and count then cover the selected host only, as before. Remove the fallback after 2027-06-01.
 */
export interface PluginRpcClient {
  readonly serverId: string;
  rpc(contract: unknown, input: unknown): Promise<unknown>;
  subscribe(
    contract: unknown,
    input: unknown,
    onEvent: (event: unknown) => void,
    options?: { signal?: AbortSignal; onClosed?(closed: { error?: Error }): void },
  ): (() => void) & { readonly ready: Promise<void>; release(): Promise<void> };
}

/** `code` on errors from `getPluginRpc` and its calls; daemon errors (`handler_error`, `DAEMON_CONNECTION_LOST`) pass through. */
export type PluginHostErrorCode =
  | "host_unknown"
  | "host_disconnected"
  | "connection_changed"
  | "plugin_stopped"
  | "plugin_unavailable"
  | "invalid_response";

const sdk = hostClient as {
  getPluginRpc?: (serverId: string) => PluginRpcClient;
  useHosts?: () => readonly HostSummary[];
  getPaseoClient?: (serverId: string) => PaseoApi;
};

export const getPluginRpc = sdk.getPluginRpc;

/** The Asks screen and sidebar count cover every connected host: the app can call this plugin on a named host. */
export const EVERY_HOST = getPluginRpc !== undefined;

/** Defined wherever `getPluginRpc` is (it is older). */
export const useHosts = sdk.useHosts;
export const getPaseoClient = sdk.getPaseoClient;
