import type { PluginHostProps } from "@getpaseo/plugin/client";
import { createContext, type ComponentType } from "react";

/**
 * The host a surface's `useRpc` calls. Paseo renders a surface inside one host's installation, and takes both its
 * `host` prop and its RPC connection from that installation, so `id` is proven: the same id `useHosts()` lists.
 */
export type SurfaceHost = PluginHostProps["host"];

/** Outside a surface that says its host, nothing is guessed: an id of this copy's own, which matches no other. */
export const SurfaceHostContext = createContext<SurfaceHost>({ id: `unnamed:${Math.random()}`, label: "this host" });

/** Wraps a contributed component so everything under it knows its host. */
export function onHost<Props extends { host: SurfaceHost }>(Component: ComponentType<Props>): ComponentType<Props> {
  return function OnHost(props: Props) {
    return (
      <SurfaceHostContext.Provider value={props.host}>
        <Component {...props} />
      </SurfaceHostContext.Provider>
    );
  };
}
