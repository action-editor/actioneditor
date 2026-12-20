import { createTour, registerTour, type TourStep } from "../index";
import { closeToolbarPanels, ensureApiKeysOpen, isGuest } from "../tour-prelude";

const API_KEYS_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "API Keys & MCP Access",
    description:
      "Personal API keys let a remote MCP client (Claude Desktop, Cursor, ChatGPT) connect to your account.",
    position: "center",
  },
  {
    id: "open-api-keys",
    target: "[data-tour='toolbar-api-keys']",
    title: "Open API Keys",
    description: "Click the API Keys button in the toolbar.",
    position: "bottom",
    interactive: true,
    actionLabel: "Open API Keys",
    onEnter: closeToolbarPanels,
    advanceOn: "[data-tour='api-keys-close']",
    fallbackTarget: "[data-tour='toolbar-menu']",
  },
  {
    id: "panel-overview",
    target: "[data-tour='api-keys-panel']",
    title: "Connect an MCP Client",
    description:
      "Point your MCP client at the endpoint shown here. Claude Desktop and Cursor use the key as a Bearer token; ChatGPT and Gemini use the MCP URL with ?key= appended.",
    position: "top",
    onEnter: ensureApiKeysOpen,
  },
  {
    id: "create-key",
    target: "[data-tour='api-key-create']",
    title: "Create a Key",
    description:
      "Give the key a name and click Create. This browser can Copy again from localStorage — it is not shown only once. Still treat the key as a secret.",
    tips: [
      "Create a separate key per client so you can revoke individually",
      "Revoke a key anytime from the list below",
    ],
    position: "top",
    onEnter: ensureApiKeysOpen,
    skipIf: isGuest,
  },
  {
    id: "connectors",
    target: "[data-tour='mcp-connectors']",
    title: "ChatGPT, Claude, Gemini",
    description:
      "These three buttons open the exact settings page where you paste the MCP URL. Create a key first, copy the URL, then Open the client.",
    tips: [
      "Claude: Add custom connector — paste URL, leave OAuth empty",
      "ChatGPT: Create connector — Server URL, No Auth",
      "Gemini: custom connected app — paste as the app link",
    ],
    position: "top",
    skipIf: isGuest,
    onEnter: ensureApiKeysOpen,
  },
  {
    id: "docs",
    target: "[data-tour='mcp-docs']",
    title: "Full Setup Docs",
    description:
      "Step-by-step setup guides live here if a client changes its connector UI.",
    position: "top",
    skipIf: isGuest,
    onEnter: ensureApiKeysOpen,
  },
  {
    id: "complete",
    target: null,
    title: "Connected!",
    description:
      "With a key in hand, external MCP clients can automate your content workflows.",
    position: "center",
    onEnter: closeToolbarPanels,
  },
];

export const apiKeysTour = createTour({
  id: "api-keys",
  label: "API Keys & MCP",
  artifactHidden: true,
  steps: API_KEYS_STEPS,
  onEnd: closeToolbarPanels,
  storageKey: "api-keys-tour-complete-v4",
  theme: { accent: "primary" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(apiKeysTour);
