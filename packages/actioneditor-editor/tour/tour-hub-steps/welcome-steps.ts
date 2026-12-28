import { createTour, getTourById, registerTour, type TourStep } from "../index";
import {
  closeToolbarPanels,
  ensureApiKeysOpen,
  ensureGenerateTab,
  ensureToolbarPanelOpen,
  isGuest,
  openPipelinesSection,
} from "../tour-prelude";

/** Skip only when this toolbar button and the mobile hamburger are both gone. */
const noToolbarBtn = (tour: string) => () =>
  !document.querySelector(`[data-tour='${tour}']`) &&
  !document.querySelector("[data-tour='toolbar-menu']");

/** Settings is a button, or a row under More or the phone menu. */
const noSettingsBtn = () =>
  !document.querySelector("[data-tour='settings-btn'], [data-tour='toolbar-more'], [data-tour='toolbar-menu']");

const WELCOME_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Welcome!",
    description:
      "This is a video studio. Edit templates, generate images and video, then publish. Here's the 60-second overview.",
    position: "center",
  },
  {
    id: "how-it-works",
    artifact: { description: "Four stages, all in one place: footage from this computer (or Record), a pipeline that clips and generates, review in the canvas, then download. Everything stays in this browser.", tips: ["Pipelines automate clipping and review", "The AI Director (bottom right) can do any of this for you"] },
    target: null,
    title: "How It Works",
    description:
      "Four stages, all in one place: source footage (uploads, connected storage, or Record), a pipeline that clips and generates, review in the canvas, then schedule and post. Run each stage yourself or hand it to AI.",
    tips: [
      "Pipelines automate clipping, review, and scheduling",
      "Everything can also be driven end-to-end via MCP",
    ],
    position: "center",
  },
  {
    id: "pipeline-rail",
    target: "[data-tour='pipeline-sidebar']",
    title: "Your Pipelines",
    description:
      "This far-left rail folds into sections: click a name to open one. Pipelines, open now, is home base for automation. Each colored badge is a pipeline; the color is its place in the list, not its name. Click a badge to open it, click it again to close it. The + makes a new one.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='pipeline-sidebar']"),
    onEnter: openPipelinesSection,
  },
  {
    id: "toolbar",
    artifact: { description: "The top bar is Research, Monetization, Generate and Social Accounts. Settings is under More. We'll open the ones you'll use first." },
    target: "[data-tour='toolbar']",
    title: "Toolbar",
    description:
      "The top bar is Research, Monetization, Generate and Social Accounts. AI Models, Keys and Connect AI apps live in Settings. We'll open the ones you'll use first.",
    position: "bottom",
    skipIf: () => !document.querySelector("[data-tour='toolbar']"),
    onEnter: closeToolbarPanels,
  },
  {
    id: "social-button",
    artifactSkip: true,
    target: "[data-tour='toolbar-social'], [data-tour='toolbar-menu']",
    title: "Social Accounts",
    description:
      "Connect Facebook, Instagram, YouTube, TikTok, LinkedIn, and more so you can publish from Review. We'll open the panel.",
    position: "bottom",
    skipIf: noToolbarBtn("toolbar-social"),
    onEnter: closeToolbarPanels,
  },
  {
    id: "social-panel",
    artifactSkip: true,
    target: "[data-tour='social-panel']",
    title: "Connect a Platform",
    description:
      "Signing in to a platform opens in a new tab: finish there, then come back. You can share an account so teammates can post without your login.",
    position: "top",
    skipIf: noToolbarBtn("toolbar-social"),
    onEnter: () => ensureToolbarPanelOpen("toolbar-social", "social-panel"),
  },
  {
    id: "campaigns-button",
    target: "[data-tour='toolbar-campaigns'], [data-tour='toolbar-menu']",
    title: "Monetization",
    description:
      "Affiliate is where you name links for a pipeline call to action. Products plans a low-ticket digital product. Clipping lists clipping platforms with campaigns to join.",
    position: "bottom",
    skipIf: noToolbarBtn("toolbar-campaigns"),
    onEnter: closeToolbarPanels,
  },
  {
    id: "campaigns-panel",
    target: "[data-tour='monetization-panel']",
    title: "Affiliate, Products, Clipping",
    description:
      "Name affiliate links, plan a product, or open a clipping platform's campaigns.",
    position: "top",
    skipIf: noToolbarBtn("toolbar-campaigns"),
    onEnter: () =>
      ensureToolbarPanelOpen("toolbar-campaigns", "monetization-panel"),
  },
  {
    id: "generate-image-button",
    artifact: { description: "Image, Video and Voice share this window. Pictures and AI video are made in our Hugging Face Space: make one there, then drop it into the Media Library." },
    target: "[data-tour='toolbar-generate'], [data-tour='toolbar-menu']",
    title: "Generate",
    description:
      "Image, Video, Voice, Links, and AI accounts share this window. Image turns a prompt — or reference photos — into stills that land in your library.",
    position: "bottom",
    skipIf: noToolbarBtn("toolbar-generate"),
    onEnter: closeToolbarPanels,
  },
  {
    id: "generate-image-panel",
    artifactSkip: true,
    target: "[data-tour='generate-image-panel']",
    title: "Text and References",
    description:
      "Text describes a still. From images locks a person from photo 1. Generated stills go in the library folder you pick.",
    position: "top",
    skipIf: noToolbarBtn("toolbar-generate"),
    onEnter: () => ensureGenerateTab("image", "generate-image-panel"),
  },
  {
    id: "generate-video-button",
    artifactSkip: true,
    target: "[data-tour='toolbar-generate'], [data-tour='toolbar-menu']",
    title: "Generate Video",
    description:
      "The Video tab makes AI video: a storyline (cast, scenes, queue) on the cloud worker, a street interview, or Local camera moves over a still, drawn in this browser.",
    position: "bottom",
    skipIf: noToolbarBtn("toolbar-generate"),
    onEnter: closeToolbarPanels,
  },
  {
    id: "generate-video-panel",
    artifactSkip: true,
    target: "[data-tour='generate-video-panel']",
    title: "Storyline, Interview, Local",
    description:
      "Storyline is the saved unit — scenes, cast, and a render queue. Street Interview films two people talking. Local adds a camera move to a still in this browser. Finished clips land in your library.",
    position: "top",
    skipIf: noToolbarBtn("toolbar-generate"),
    onEnter: () => ensureGenerateTab("video", "generate-video-panel"),
  },
  {
    id: "voices-button",
    target: "[data-tour='toolbar-generate'], [data-tour='toolbar-menu']",
    title: "Voices",
    description:
      "The Voice tab previews Kokoro voices, ticks a kit for the open pipeline, or records a sample to clone.",
    position: "bottom",
    skipIf: noToolbarBtn("toolbar-generate"),
    onEnter: closeToolbarPanels,
  },
  {
    id: "voices-preview",
    target: "[data-tour='voices-preview']",
    title: "Preview & Kit",
    description:
      "Type a line and Play to hear a Kokoro voice. Tick the voices this pipeline should draw from for voiceovers and presenters.",
    position: "top",
    skipIf: noToolbarBtn("toolbar-generate"),
    onEnter: () => ensureGenerateTab("voice", "voices-panel"),
  },
  {
    id: "voices-clone",
    artifact: {
      description:
        "New clone: record 5–10 seconds, pick a file from the library, or upload audio, then Create voice clone. The first time, it asks you to download the voice model (about 1.5 GB) from Hugging Face and add it here. It stays in this browser after that.",
    },
    target: "[data-tour='voices-clone']",
    title: "Voice Cloning",
    description:
      "New clone — record 5–10 seconds, pick a file from the library, or upload audio. Name it and Create voice clone. First use downloads the model (~1.5 GB, then cached).",
    position: "top",
    skipIf: noToolbarBtn("toolbar-generate"),
    onEnter: () => ensureGenerateTab("voice", "voices-panel"),
  },
  {
    id: "mcp-button",
    artifactSkip: true,
    target: "[data-tour='settings-btn'], [data-tour='toolbar-more'], [data-tour='toolbar-menu']",
    title: "Connect AI apps",
    description:
      "This is how you let ChatGPT, Claude, Gemini, or Cursor drive the studio. We'll open it so you can create a key and jump to each client's connector page.",
    position: "bottom",
    skipIf: noSettingsBtn,
    onEnter: closeToolbarPanels,
  },
  {
    id: "mcp-create",
    artifactSkip: true,
    target: "[data-tour='api-key-create']",
    title: "Create a Key",
    description:
      "Name the key (for example ChatGPT or Claude) and click Create. Copy the MCP URL that appears — it already has the key on it. This browser can copy it again later.",
    position: "top",
    skipIf: () => isGuest() || noSettingsBtn(),
    onEnter: () => ensureApiKeysOpen(),
  },
  {
    id: "mcp-connectors",
    artifactSkip: true,
    target: "[data-tour='mcp-connectors']",
    title: "Add the URL in a Client",
    description:
      "Open ChatGPT, Claude, or Gemini and paste that MCP URL into the custom connector / connected-app field. Each button goes straight to the right settings page.",
    tips: [
      "Claude: Settings → Connectors → Add custom connector",
      "ChatGPT: Settings → Connectors → Create (No Auth)",
      "Gemini: Set up a custom connected app",
    ],
    position: "top",
    skipIf: () => isGuest() || noSettingsBtn(),
    onEnter: () => ensureApiKeysOpen(),
  },
  {
    id: "mcp-claude",
    artifactSkip: true,
    target: "[data-tour='mcp-connector-claude']",
    title: "Claude",
    description:
      "Opens Claude → Add custom connector. Paste the copied MCP URL in the URL field and leave OAuth empty.",
    position: "top",
    skipIf: () => isGuest() || noSettingsBtn(),
    onEnter: () => ensureApiKeysOpen(),
  },
  {
    id: "mcp-chatgpt",
    artifactSkip: true,
    target: "[data-tour='mcp-connector-chatgpt']",
    title: "ChatGPT",
    description:
      "Opens ChatGPT → Create connector. Paste the MCP URL as the Server URL and choose No Auth.",
    position: "top",
    skipIf: () => isGuest() || noSettingsBtn(),
    onEnter: () => ensureApiKeysOpen(),
  },
  {
    id: "mcp-gemini",
    artifactSkip: true,
    target: "[data-tour='mcp-connector-gemini']",
    title: "Gemini",
    description:
      "Opens Gemini connected apps. Choose “Set up a custom connected app” and paste the MCP URL as the app link.",
    position: "top",
    skipIf: () => isGuest() || noSettingsBtn(),
    onEnter: () => ensureApiKeysOpen(),
  },
  {
    id: "help-panel",
    artifact: { description: "Whenever you want a guided tour of a feature, open this help button (bottom-right). It lists every walkthrough — Pipelines, Tracks, Captions, Exporting, and more — and you can replay any of them anytime. Press ? for keyboard shortcuts, not this panel." },
    target: "[data-tour='help-launcher']",
    title: "Step-by-Step Walkthroughs",
    description:
      "Whenever you want a guided tour of a feature, open this help button (bottom-right). It lists every walkthrough — Pipelines, Tracks, Generate Image, Connect AI apps, and more — and you can replay any of them anytime. Press ? for keyboard shortcuts, not this panel.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='help-launcher']"),
    onEnter: () => closeToolbarPanels(),
  },
  {
    id: "complete",
    artifact: { description: "That's the big picture. We'll begin with a quick tour of the editor itself — then dive into Tracks, Voices, and Pipelines from the help panel whenever you're ready." },
    target: null,
    title: "Let's Get You Started",
    description:
      "That's the big picture. We'll begin with a quick tour of the editor itself — then dive into Generate Image, Voices, and Pipelines from the help panel whenever you're ready.",
    position: "center",
    onEnter: () => closeToolbarPanels(),
    onComplete: () => {
      closeToolbarPanels();
      const editor = getTourById("editor");
      if (editor && !editor.isTourCompleted()) editor.startTour();
    },
  },
];

export const welcomeTour = createTour({
  id: "welcome",
  label: "Welcome to the App",
  steps: WELCOME_STEPS,
  onEnd: closeToolbarPanels,
  storageKey: "welcome-app-tour-complete-v5",
  autoStart: true,
  autoStartDelay: 700,
  afterOnboarding: true,
  theme: { accent: "primary", gradient: "from-emerald-9 to-teal-9" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(welcomeTour);
