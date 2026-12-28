import { createTour, registerTour, type TourStep } from "../index";
import { closeToolbarPanels, ensureDevicesTab } from "../tour-prelude";

const DEVICES_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Your Devices",
    description:
      "Generation runs in the browser. Start a job on one device and watch it from another. The Devices panel shows everywhere you're signed in.",
    position: "center",
  },
  {
    id: "open-devices",
    target: "[data-tour='settings-btn']",
    title: "Open Connect AI apps",
    description:
      "Devices is under Settings → Connect AI apps. Press Open Devices and we'll go there.",
    position: "bottom",
    actionLabel: "Open Devices",
    onEnter: closeToolbarPanels,
    fallbackTarget: "[data-tour='toolbar-more'], [data-tour='toolbar-menu']",
  },
  {
    id: "panel-overview",
    target: "[data-tour='devices-panel']",
    title: "Live Device Activity",
    description:
      "Pulsing green means busy (render, generate, transcribe, or upload). Solid green means signed in and idle.",
    tips: [
      "\"This device\" marks the one you're using now",
      "Handy on mobile — keep that tab awake while it works",
    ],
    position: "top",
    onEnter: ensureDevicesTab,
  },
  {
    id: "complete",
    target: null,
    title: "All Connected",
    description:
      "Kick off long jobs on a powerful machine and monitor them from anywhere.",
    position: "center",
    onEnter: closeToolbarPanels,
  },
];

export const devicesTour = createTour({
  id: "devices",
  label: "Your Devices",
  artifactHidden: true,
  steps: DEVICES_STEPS,
  onEnd: closeToolbarPanels,
  storageKey: "devices-tour-complete-v2",
  theme: { accent: "green-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(devicesTour);
