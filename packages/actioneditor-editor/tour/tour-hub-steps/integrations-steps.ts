import { createTour, registerTour, type TourStep } from "../index";
import { closeToolbarPanels, ensurePipelineOpen, ensureToolbarPanelOpen, noPipelines } from "../tour-prelude";

/** The drawer is behind the Social Accounts window: close that first. */
function openSources() {
  closeToolbarPanels();
  ensurePipelineOpen("sources");
}

const INTEGRATIONS_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Connect Your Integrations",
    description:
      "Social publishing lives in the toolbar's Social Accounts panel. HighLevel media connects from a pipeline's Sources tab.",
    position: "center",
  },
  {
    id: "open-social",
    target: "[data-tour='toolbar-social']",
    title: "Open Social Accounts",
    description:
      "Click Social Accounts in the toolbar to manage the accounts you can publish to.",
    position: "bottom",
    interactive: true,
    actionLabel: "Open Social Accounts",
    onEnter: closeToolbarPanels,
    advanceOn: "[data-tour='social-panel']",
    fallbackTarget: "[data-tour='toolbar-menu']",
  },
  {
    id: "social-overview",
    target: "[data-tour='social-panel']",
    title: "Social Media Accounts",
    description:
      "Connect accounts across Facebook, Instagram, YouTube, TikTok, LinkedIn, and more. Share an account so teammates can post without your login.",
    position: "top",
    onEnter: () => ensureToolbarPanelOpen("toolbar-social", "social-panel"),
  },
  {
    id: "connect-social",
    target: "[data-tour='social-connect-link']",
    title: "Connect an Account",
    description:
      "Signing in to a platform opens in a new tab. Finish connecting there, then come back.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='social-connect-link']"),
    onEnter: () => ensureToolbarPanelOpen("toolbar-social", "social-panel"),
  },
  {
    id: "shareable-link",
    target: "[data-tour='social-shareable-link']",
    title: "Shareable Teammate Link",
    description:
      "Hand this URL to a teammate so they can connect their own accounts to your workspace.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='social-shareable-link']"),
    onEnter: () => ensureToolbarPanelOpen("toolbar-social", "social-panel"),
  },
  {
    id: "sources-hint",
    target: "[data-tour='pipeline-tab-sources']",
    title: "HighLevel Media",
    description:
      "Open a pipeline's Sources tab. Connect HighLevel from the Add source row — My Files is shared storage.",
    position: "right",
    skipIf: noPipelines,
    onEnter: openSources,
  },
  {
    id: "storage-connect",
    target: "[data-tour='storage-connect']",
    title: "Connect Storage",
    description:
      "Connect HighLevel here, then browse and import media into the pipeline kit.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='storage-connect']"),
    onEnter: openSources,
  },
  {
    id: "api-keys-hint",
    target: "[data-tour='settings-btn']",
    fallbackTarget: "[data-tour='toolbar-more'], [data-tour='toolbar-menu']",
    title: "Connect AI apps",
    description:
      "Settings → Connect AI apps issues personal keys so a remote MCP client can drive your workspace.",
    position: "bottom",
    skipIf: () => !document.querySelector("[data-tour='settings-btn'], [data-tour='toolbar-more'], [data-tour='toolbar-menu']"),
    onEnter: closeToolbarPanels,
  },
  {
    id: "complete",
    target: null,
    title: "All Set!",
    description:
      "Social accounts in the toolbar, storage on Sources, AI apps in Settings.",
    position: "center",
  },
];

export const integrationsTour = createTour({
  id: "integrations",
  label: "Connect Integrations",
  artifactHidden: true,
  steps: INTEGRATIONS_STEPS,
  onEnd: closeToolbarPanels,
  storageKey: "integrations-tour-complete-v3",
  theme: { accent: "violet-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(integrationsTour);
