import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * `contribute` on an app with and without `getPluginRpc`. The host modules are stubbed: only what `contribute` and
 * the module scope touch.
 */
vi.mock("react-native", () => ({
  Text: "Text",
  View: "View",
  Pressable: "Pressable",
  Platform: { OS: "web" },
  AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) },
}));
vi.mock("@getpaseo/plugin/client/ui", () => ({
  SidebarRow: "SidebarRow",
  Markdown: "Markdown",
  Menu: undefined,
  Link: undefined,
  copyText: undefined,
  useRevealInScroll: undefined,
}));
vi.mock("@getpaseo/plugin/client/react-native", () => ({
  Icon: "Icon",
  ScrollView: "ScrollView",
  TextInput: "TextInput",
  useToast: () => ({ show() {}, error() {} }),
  // A host without image picking: the reply box leaves its image button out.
  useImagePicker: undefined,
}));

const sdk: Record<string, unknown> = {};
vi.mock("@getpaseo/plugin/client", () => sdk);

function fakeClient() {
  const screens: Record<string, unknown>[] = [];
  const pending = new Promise<never>(() => undefined);
  const client = {
    addWorkspacePanel() {},
    addScreen(screen: Record<string, unknown>) {
      screens.push(screen);
    },
    addSettingsScreen() {},
    addSidebarHeaderItem() {},
    addCommandCenterItem() {},
    addTimelineTransformer() {},
    addTimelineRenderer() {},
    addComposerPill() {
      return { update() {}, remove() {} };
    },
    playAudio: async () => undefined,
    openScreen() {},
    rpc: () => pending,
    paseo: { agents: { list: () => pending }, workspaces: { list: () => pending } },
  };
  return { client, screens };
}

async function load(withGetPluginRpc: boolean) {
  vi.resetModules();
  for (const key of Object.keys(sdk)) delete sdk[key];
  // vitest's module mocks throw on a missing export, so an older app's missing ones are listed as undefined.
  Object.assign(sdk, {
    useRpc: () => async () => ({}),
    useSettings: () => ({ status: "loading" }),
    useAgent: () => undefined,
    usePaseo: () => ({}),
    openExternalUrl: async () => undefined,
    useDictation: undefined,
    useBlockPanelSwipes: undefined,
    getPluginRpc: undefined,
    useHosts: undefined,
    getPaseoClient: undefined,
    forkAgentInNewWorkspace: undefined,
    useProjectCategories: undefined,
    useProjects: undefined,
    useWorkspaces: undefined,
  });
  if (withGetPluginRpc) Object.assign(sdk, { getPluginRpc: () => ({}), useHosts: () => [], getPaseoClient: () => ({}) });
  const hostsApi = await import("../client/hosts-api");
  const { default: contribute } = await import("../index.client");
  return { contribute, hostsApi };
}

describe("contribute", () => {
  afterEach(() => vi.useRealTimers());

  it("keeps an app without getPluginRpc as it was: one host, and Paseo's host picker", async () => {
    vi.useFakeTimers();
    const { contribute, hostsApi } = await load(false);
    expect(hostsApi.EVERY_HOST).toBe(false);
    const { client, screens } = fakeClient();
    const stop = contribute(client as never);
    const asks = screens.find((screen) => screen.id === "asks")!;
    expect(asks).not.toHaveProperty("hostPicker");
    expect(Object.keys(asks).sort()).toEqual(["Component", "id", "title"]);
    stop?.();
  });

  it("leaves the host picker out where the screen lists every host itself", async () => {
    vi.useFakeTimers();
    const { contribute, hostsApi } = await load(true);
    expect(hostsApi.EVERY_HOST).toBe(true);
    const { client, screens } = fakeClient();
    const stop = contribute(client as never);
    expect(screens.find((screen) => screen.id === "asks")).toMatchObject({ hostPicker: false });
    stop?.();
  });
});
