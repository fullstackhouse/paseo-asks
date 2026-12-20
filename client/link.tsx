import * as hostUi from "@getpaseo/plugin/client/ui";
import { useToast } from "@getpaseo/plugin/client/react-native";
import type { ComponentType, ReactNode } from "react";
import { Pressable, type StyleProp, type ViewStyle } from "react-native";
import { openLink } from "./open-link";

export interface LinkProps {
  url: string;
  /** Defaults to opening `url`: in the plugin that handles it, else outside Paseo. */
  onPress?(): void;
  children: ReactNode;
  style?: StyleProp<ViewStyle>;
  accessibilityLabel?: string;
  accessibilityHint?: string;
  testID?: string;
}

// COMPAT(hostLink): FSH hosts from fullstackhouse/paseo `fix-copy-url-link-long-press` export `Link`
// (a link with the Markdown link menu: open, Copy link); typed locally until the npm SDK has it.
// Older hosts get a link that copies its URL on long press, so a phone can still get it out.
// Remove the fallback after 2027-03-20.
const HostLink = (hostUi as { Link?: ComponentType<LinkProps> }).Link;

/** A link the human can open, and copy with a long press (right click on web hosts with `Link`). */
export const Link: ComponentType<LinkProps> = HostLink ?? CopyOnLongPressLink;

function CopyOnLongPressLink({ url, onPress, children, ...props }: LinkProps) {
  const toast = useToast();
  const copy = () =>
    hostUi.copyText(url).then(
      () => toast.show("Link copied"),
      (error: unknown) => toast.error(`Couldn't copy the link: ${error instanceof Error ? error.message : String(error)}`),
    );
  return (
    <Pressable accessibilityRole="link" onPress={onPress ?? (() => openLink(url))} onLongPress={() => void copy()} {...props}>
      {children}
    </Pressable>
  );
}
