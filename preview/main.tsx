import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createRoot } from "react-dom/client";
import { Text, View } from "react-native";
import { AskDeck } from "../client/AskDeck";
import { AsksSplit } from "../client/AsksSplit";
import { AskCard, AsksView, WorkspaceAskEntry } from "../client/AsksView";
import { OpenPrContext } from "../client/inbox";
import { setOnline } from "./mocks/client";

const theme = {
  colors: {
    surface0: "#121316",
    surface1: "#1a1c20",
    surface2: "#24272c",
    border: "#2e3238",
    foreground: "#e8e9eb",
    foregroundMuted: "#8b9099",
    accent: "#7c8cff",
    accentForeground: "#0d0f1a",
    statusSuccess: "#4cc38a",
    statusWarning: "#e5a54b",
    statusDanger: "#ef6a6a",
  },
};

function Frame(props: {
  id: string;
  title: string;
  width: number;
  height: number;
  children: React.ReactNode;
}) {
  return (
    <View
      testID={props.id}
      style={{
        width: props.width,
        height: props.height,
        borderRadius: 12,
        overflow: "hidden",
        borderWidth: 1,
        borderColor: theme.colors.border,
      }}
    >
      <View
        style={{
          paddingHorizontal: 16,
          paddingVertical: 10,
          borderBottomWidth: 1,
          borderColor: theme.colors.border,
          backgroundColor: theme.colors.surface1,
        }}
      >
        <Text style={{ color: theme.colors.foreground, fontWeight: "600" }}>{props.title}</Text>
      </View>
      <View style={{ flex: 1 }}>{props.children}</View>
    </View>
  );
}

/** `?hosts`: the cards and the phone list from one host, "work-box", with a button that cuts it off and brings it back. */
function Hosts() {
  return (
    <QueryClientProvider client={new QueryClient()}>
      <View style={{ flexDirection: "row", gap: 8, padding: 8 }}>
        <button id="offline" onClick={() => setOnline(false)}>Go offline</button>
        <button id="drop" onClick={() => setOnline(false, true)}>Drop connection</button>
        <button id="online" onClick={() => setOnline(true)}>Back online</button>
      </View>
      <View style={{ flexDirection: "row", gap: 16 }}>
        <Frame id="deck" title="Asks · cards" width={390} height={760}>
          <AskDeck theme={theme} compact openAgent={() => {}} onShowList={() => {}} />
        </Frame>
        <Frame id="phone" title="Asks" width={390} height={760}>
          <AsksView theme={theme} compact openAgent={() => {}} />
        </Frame>
      </View>
    </QueryClientProvider>
  );
}

const root = createRoot(document.getElementById("root")!);
if (new URLSearchParams(location.search).has("hosts")) root.render(<Hosts />);
else root.render(
  <QueryClientProvider client={new QueryClient()}>
    {/* PR links open the Inbox, as on an FSH host with paseo-inbox installed. */}
    <OpenPrContext.Provider value={(pr) => console.log("open in Inbox", pr)}>
    <Frame id="main" title="Asks" width={1280} height={760}>
      <AsksSplit theme={theme} openAgent={() => {}} />
    </Frame>
    <Frame id="panel" title="Asks · shop-api" width={620} height={620}>
      <AsksView theme={theme} compact={false} workspaceId="api" openAgent={() => {}} />
    </Frame>
    <Frame id="phone" title="Asks" width={390} height={720}>
      <AsksView theme={theme} compact openAgent={() => {}} />
    </Frame>
    <Frame id="deck" title="Asks · cards" width={390} height={760}>
      <AskDeck theme={theme} compact openAgent={() => {}} onShowList={() => {}} />
    </Frame>
    <Frame id="chat" title="Agent chat" width={620} height={700}>
      <View style={{ padding: 16, gap: 12, backgroundColor: theme.colors.surface0, flex: 1 }}>
        <AskCard theme={theme} compact={false} agentId="main" askId="A2" verb="update" call="latest" snapshot={{}} changed={[]} />
        <Text style={{ color: theme.colors.foreground, lineHeight: 20 }}>
          The checkout rework writes the cart on every click, so where carts live has to be settled
          before the CartStore interface is fixed. Today they sit in a 4 KB session cookie and long
          carts get cut short. Redis is fast but loses carts on eviction; Postgres keeps them and
          lets us report on abandoned carts. I recommend Postgres.
        </Text>
        <AskCard theme={theme} compact={false} agentId="main" askId="A3" verb="create" call="" snapshot={{}} changed={[]} />
      </View>
    </Frame>
    <Frame id="chat-history" title="Agent chat · earlier calls on A2" width={620} height={300}>
      <View style={{ padding: 16, gap: 12, backgroundColor: theme.colors.surface0, flex: 1 }}>
        <AskCard theme={theme} compact={false} agentId="main" askId="A2" verb="create" call="c1" changed={[]}
          snapshot={{ kind: "pr", status: "open", title: "PR #30 drop the legacy coupon code", body: "Removes the `LEGACY10` path.", actions: [{ label: "Merge (squash)", recommended: true }, { label: "Request review from alice" }] }} />
        <AskCard theme={theme} compact={false} agentId="main" askId="A2" verb="update" call="c2" changed={["status"]}
          snapshot={{ kind: "pr", status: "in_progress", title: "PR #30 drop the legacy coupon code: merging" }} />
        <AskCard theme={theme} compact={false} agentId="main" askId="A9" verb="resolve" call="c3" changed={[]}
          snapshot={{ kind: "decision", status: "done", title: "Store carts in Postgres or Redis?", choice: "Postgres", note: "Keeps carts across evictions and lets us report on abandoned carts." }} />
      </View>
    </Frame>
    <Frame id="overview-in-progress" title="Overview · In progress (expanded entries)" width={480} height={900}>
      <View style={{ padding: 16, gap: 8, backgroundColor: theme.colors.surface0, flex: 1 }}>
        <WorkspaceAskEntry theme={theme} compact={false} workspaceId="api" askId="A10" defaultExpanded={false} expanded nothingMoving openAgent={() => {}} />
        <WorkspaceAskEntry theme={theme} compact={false} workspaceId="api" askId="A2" defaultExpanded={false} expanded openAgent={() => {}} />
        <WorkspaceAskEntry theme={theme} compact={false} workspaceId="api" askId="A11" defaultExpanded={false} expanded nothingMoving openAgent={() => {}} />
      </View>
    </Frame>
    </OpenPrContext.Provider>
  </QueryClientProvider>,
);
