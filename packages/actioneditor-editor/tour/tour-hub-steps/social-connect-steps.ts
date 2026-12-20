import { createTour, registerTour, type TourStep } from "../index";

const SOCIAL_CONNECT_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Connect Your Social Accounts",
    description:
      "Let's connect your social media accounts. You can connect as many platforms as you'd like — or just one.",
    position: "center",
  },
  {
    id: "platform-grid",
    target: "[data-tour='platform-grid']",
    title: "Choose a Platform",
    description:
      "Here are all the platforms you can connect. Pick any one — each connects through a quick, secure sign-in.",
    tips: [
      "Facebook, Instagram, TikTok, YouTube, and more",
      "Instagram & Threads connect via Facebook/Meta",
    ],
    position: "bottom",
  },
  {
    id: "connect-platform",
    target: "[data-tour='platform-grid']",
    title: "Click to Connect",
    description:
      "Click any platform button. A sign-in window will open.",
    position: "bottom",
    interactive: true,
    waitFor: "[data-tour='oauth-popup-open']",
    actionLabel: "Waiting for you to click...",
    nextDisabled: true,
  },
  {
    id: "oauth-progress",
    target: null,
    title: "Complete the Sign-In",
    description:
      "A popup has opened. Finish authorization there — we'll continue when the window closes or the save starts.",
    tips: [
      "If the popup is blocked, check your browser's popup settings",
      "We never see your password",
    ],
    position: "center",
    waitForRemoval: "[data-tour='oauth-popup-open']",
  },
  {
    id: "profile-selection",
    target: "[data-tour='profile-picker']",
    title: "Select an Account",
    description:
      "Multiple accounts were found. Click the one you'd like to connect.",
    position: "left",
    interactive: true,
    skipIf: () => !document.querySelector("[data-tour='profile-picker']"),
  },
  {
    id: "success",
    target: null,
    title: "Account Connected!",
    description:
      "Would you like to connect another platform, or are you all set?",
    position: "center",
    loopTo: "connect-platform",
    loopLabel: "Connect Another",
    exitLabel: "I'm Done",
  },
];

export const socialConnectTour = createTour({
  id: "social-connect",
  label: "Connect Social Media",
  artifactHidden: true,
  steps: SOCIAL_CONNECT_STEPS,
  storageKey: "social-connect-tour-complete-v2",
  autoStart: true,
  autoStartDelay: 800,
  theme: { accent: "blue-500" },
  routes: ["/connect/*"],
});

registerTour(socialConnectTour);
