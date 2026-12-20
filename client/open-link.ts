import { openExternalUrl } from "@getpaseo/plugin/client";
import { useToast } from "@getpaseo/plugin/client/react-native";
import { copyText } from "@getpaseo/plugin/client/ui";
import { useCallback } from "react";

export function openLink(url: string): void {
  void openExternalUrl(url).catch((error) => console.error("[asks] could not open", url, error));
}

/**
 * Long press on a link copies its URL. A phone has no other way to get it: an ask's links are
 * buttons, not text, and an OAuth link often has to be opened in another browser or on another device.
 */
export function useCopyLink(): (url: string) => void {
  const toast = useToast();
  return useCallback(
    (url: string) => {
      copyText(url).then(
        () => toast.show("Link copied"),
        (error) => toast.error(`Couldn't copy the link: ${error instanceof Error ? error.message : String(error)}`),
      );
    },
    [toast],
  );
}
