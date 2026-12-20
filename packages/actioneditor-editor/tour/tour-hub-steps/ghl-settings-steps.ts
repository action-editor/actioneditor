import { createTour, registerTour, type TourStep } from "../index";

const GHL_SETTINGS_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "HighLevel Settings",
    description:
      "This page is the HighLevel landing: sign in, socials, planner, and storage. It is not the in-editor Settings dialog.",
    position: "center",
  },
  {
    id: "page",
    target: "[data-tour='ghl-settings-page']",
    title: "This Location",
    description:
      "Settings apply to the HighLevel location in the badge. Re-authorize if tokens expired.",
    position: "top",
  },
  {
    id: "account",
    target: "[data-tour='ghl-settings-account']",
    title: "Account",
    description:
      "Sign in or switch the account this location posts and stores as.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='ghl-settings-account']"),
  },
  {
    id: "social",
    target: "[data-tour='ghl-settings-social']",
    title: "Socials",
    description:
      "Connect publish accounts for this user. The same /connect OAuth flow as the editor.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='ghl-settings-social']"),
  },
  {
    id: "storage",
    target: "[data-tour='ghl-settings-storage']",
    title: "Storage",
    description:
      "Default upload destination for this location — App Storage or HighLevel media.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='ghl-settings-storage']"),
  },
  {
    id: "complete",
    target: null,
    title: "Ready",
    description:
      "Open the media editor from HighLevel when you want the full studio. Help lives there too.",
    position: "center",
  },
];

export const ghlSettingsTour = createTour({
  id: "ghl-settings",
  label: "HighLevel Settings",
  artifactHidden: true,
  steps: GHL_SETTINGS_STEPS,
  storageKey: "ghl-settings-tour-complete-v1",
  autoStart: true,
  autoStartDelay: 700,
  theme: { accent: "primary" },
  routes: ["/ext/settings"],
});

registerTour(ghlSettingsTour);
