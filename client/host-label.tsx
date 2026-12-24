import type { PluginTheme } from "@getpaseo/plugin";
import { Icon } from "@getpaseo/plugin/client/react-native";
import { Text, View, type TextStyle } from "react-native";
import type { Ask } from "../shared/asks";
import type { HostNotice } from "./all-hosts";
import { askName, shownHostLabel } from "./every-host";

/**
 * Which host an ask on the every-host list came from. Kept here, apart from the rows, so the rows' layout can change
 * without touching it. With one configured host (or none of this) it renders and says exactly what it did before.
 */

/** "A3", or "A3 · work-box" with several hosts. */
export function AskIdText({ ask, style }: { ask: Pick<Ask, "id">; style: TextStyle }) {
  return <Text style={style}>{askName(ask)}</Text>;
}

/** Appended to a row's accessible name: ", on work-box" with several hosts, else nothing. */
export function hostSuffix(ask: object): string {
  const label = shownHostLabel(ask);
  return label ? `, on ${label}` : "";
}

/** One line per host in trouble (offline, failing, not answering, without Asks), and one for all first reads. */
export function HostNotices({ notices, theme }: { notices: readonly HostNotice[]; theme: PluginTheme }) {
  if (notices.length === 0) return null;
  return (
    <View accessibilityRole="summary" style={{ gap: 6, paddingVertical: 8 }}>
      {notices.map((notice) => {
        const color = notice.tone === "warning" ? theme.colors.statusWarning : theme.colors.foregroundMuted;
        return (
          <View key={`${notice.tone}:${notice.serverId}`} style={{ flexDirection: "row", gap: 8, alignItems: "flex-start" }}>
            <View style={{ paddingTop: 2 }}>
              <Icon name={notice.tone === "warning" ? "TriangleAlert" : "LoaderCircle"} size={14} color={color} />
            </View>
            <Text style={{ color, fontSize: 13, lineHeight: 19, flex: 1 }}>{notice.text}</Text>
          </View>
        );
      })}
    </View>
  );
}

/** The tag on a row whose host can't be read now. */
export function OutOfDate({ style }: { style: TextStyle }) {
  return <Text style={style}>Out of date</Text>;
}
