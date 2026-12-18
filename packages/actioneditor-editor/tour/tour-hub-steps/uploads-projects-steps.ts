import { createTour, registerTour, type TourStep } from "../index";

const UPLOADS_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Uploads",
    description:
      "Upload a file to My Files and see your recent uploads. The editor's Sources is the usual path.",
    position: "center",
  },
  {
    id: "upload-form",
    target: "[data-tour='upload-form']",
    title: "Upload Files",
    description:
      "Upload to My Files: HighLevel, or the folder you chose for uploads in Settings.",
    tips: [
      "Recent uploads are grouped as Photos, Videos or Documents by file type",
      "Choose a folder in your own storage in Settings, and files go there",
    ],
    position: "bottom",
    interactive: true,
  },
  {
    id: "project-files",
    target: "[data-tour='project-files']",
    title: "Browse Files",
    description:
      "Your recent uploads, grouped by kind. Open or preview them here; manage them in My Files.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='project-files']"),
  },
  {
    id: "complete",
    target: null,
    title: "All Set!",
    description:
      "Files uploaded here can be pipeline sources.",
    position: "center",
  },
];

export const uploadsTour = createTour({
  id: "uploads",
  label: "Uploads & Storage",
  steps: UPLOADS_STEPS,
  storageKey: "uploads-tour-complete-v3",
  theme: { accent: "blue-500" },
  routes: ["/workspace/uploads"],
});

registerTour(uploadsTour);
