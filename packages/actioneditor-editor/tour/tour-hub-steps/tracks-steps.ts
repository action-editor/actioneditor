import { createTour, registerTour, type TourStep } from "../index";
import { closeAddTrackMenu, openAddTrackMenu } from "../tour-prelude";

const TRACKS_STEPS: TourStep[] = [
  {
    id: "welcome",
    target: null,
    title: "Tracks & Adding Clips",
    description:
      "Every timeline lane is a track. Add Track picks the type; the lane + is what goes on that lane at the playhead. This walkthrough covers every type.",
    position: "center",
  },
  {
    id: "add-track",
    target: "[data-tour='add-track']",
    title: "Add Track",
    description:
      "This menu adds a lane. You can have more than one of the same type. We'll open it and go through the types.",
    position: "top",
    onEnter: closeAddTrackMenu,
  },
  {
    id: "video",
    artifact: { description: "A video lane. Its + menu: Upload, Use existing, Local motion, Local talking portrait." },
    target: "[data-tour='add-track-video']",
    title: "Video",
    description: "A video lane. Its + menu: Upload, From library, Use existing, AI Scene (text-to-video, image-to-video, local motion), Local talking portrait.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
    onEnter: openAddTrackMenu,
  },
  {
    id: "audio",
    artifact: { description: "An audio lane. + : Upload, Music & sound effects, AI voiceover." },
    target: "[data-tour='add-track-audio']",
    title: "Audio",
    description: "An audio lane. + : Upload, From library, Music & sound effects, AI voiceover.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
    onEnter: openAddTrackMenu,
  },
  {
    id: "image",
    artifact: { description: "An image lane. + : Upload. Pictures made in our Hugging Face Space go in from the Media Library." },
    target: "[data-tour='add-track-image']",
    title: "Image",
    description: "An image lane. + : Upload, From library, Text to image, Image to image, Compose scene.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
    onEnter: openAddTrackMenu,
  },
  {
    id: "text",
    target: "[data-tour='add-track-text']",
    title: "Text",
    description: "A text lane. + adds a title.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
    onEnter: openAddTrackMenu,
  },
  {
    id: "graphics",
    target: "[data-tour='add-track-graphics']",
    title: "Graphics",
    description:
      "+ : Shape (rectangle, circle, ellipse, triangle, arrow, line, star), SVG import, Emoji.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
    onEnter: openAddTrackMenu,
  },
  {
    id: "captions",
    target: "[data-tour='add-track-captions']",
    title: "Captions",
    description:
      "+ adds a caption clip or imports a caption file. Generate-from-audio is the header Caption button, not this +.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
    onEnter: openAddTrackMenu,
  },
  {
    id: "presenter",
    target: "[data-tour='add-track-presenter']",
    title: "Presenter",
    description:
      "+ : Add presenter… (Inspector) or Local talking portrait. The Presenter walkthrough covers character, script, voice, and bake.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
    onEnter: openAddTrackMenu,
  },
  {
    id: "scene3d",
    target: "[data-tour='add-track-scene3d']",
    title: "3D Scene",
    description: "+ opens 3D tools in the Inspector.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
    onEnter: openAddTrackMenu,
  },
  {
    id: "object3d",
    target: "[data-tour='add-track-object3d']",
    title: "3D Object",
    description: "+ opens 3D tools in the Inspector.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
    onEnter: openAddTrackMenu,
  },
  {
    id: "background",
    target: "[data-tour='add-track-background']",
    title: "Background",
    description:
      "A color/fill lane. There is no clip + menu on Background.",
    position: "right",
    skipIf: () => !document.querySelector("[data-tour='add-track']"),
    onEnter: openAddTrackMenu,
  },
  {
    id: "lane-plus",
    target: "[data-tour='track-add']",
    title: "Lane + vs Header +",
    description:
      "The + at the playhead is the same menu as the header + (used when the playhead is off-screen).",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='track-add']"),
    onEnter: closeAddTrackMenu,
  },
  {
    id: "second-clip",
    target: "[data-tour='track-add']",
    title: "More Than One Clip",
    description:
      "Click + again — the new clip lands after whatever is under the playhead. Upload accepts multiple files. Drag from Media Library onto a compatible lane.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='track-add']"),
    onEnter: closeAddTrackMenu,
  },
  {
    id: "video-plus",
    artifact: { description: "Upload, Use existing, Local motion, Local talking portrait." },
    target: "[data-tour='track-add'][data-track-type='video']",
    title: "Video + Menu",
    description:
      "Upload, From library, Use existing, AI Scene (text to video, image to video, local motion), Local talking portrait.",
    position: "top",
    skipIf: () =>
      !document.querySelector("[data-tour='track-add'][data-track-type='video']"),
    onEnter: closeAddTrackMenu,
  },
  {
    id: "scene-hop",
    target: "[data-tour='track-add-scene-hop']",
    title: "AI Scene Segments",
    description:
      "When an AI Scene is already on the lane, + adds another segment to it — no menu.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='track-add-scene-hop']"),
    onEnter: closeAddTrackMenu,
  },
  {
    id: "layers",
    target: "[data-tour='track-layers']",
    title: "Layers",
    description:
      "Next to Add Track: z-order, hide, and lock tracks.",
    position: "top",
    skipIf: () => !document.querySelector("[data-tour='track-layers']"),
    onEnter: closeAddTrackMenu,
  },
  {
    id: "complete",
    target: null,
    title: "Tracks Ready",
    description:
      "Add the lane, then + at the playhead. Presenter and Captions have deeper walkthroughs in the help panel.",
    position: "center",
    onEnter: closeAddTrackMenu,
  },
];

export const tracksTour = createTour({
  id: "tracks",
  label: "Tracks & Adding Clips",
  steps: TRACKS_STEPS,
  onEnd: closeAddTrackMenu,
  storageKey: "tracks-tour-complete-v1",
  theme: { accent: "green-500" },
  routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(tracksTour);
