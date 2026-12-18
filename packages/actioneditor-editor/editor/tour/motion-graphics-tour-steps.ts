import type { TourStep } from "../../tour";
import { ensureClipSelected } from "../../tour/tour-prelude";
import { openInspectorSection } from "../inspector/open-section";

export const MOTION_GRAPHICS_TOUR_KEY = "openreel-motion-graphics-tour-complete-v1";

export const MOTION_GRAPHICS_TOUR_STEPS: TourStep[] = [
	{
		id: "intro",
		target: null,
		title: "Motion graphics",
		description:
			"Pick a Look once and every graphic flies in, rests beside the speaker and leaves with matching timing, colours and sounds. The Motion section shows for a selected clip, so we'll select one if you haven't.",
		position: "center",
	},
	{
		id: "motion-section",
		target: "[data-section-id='motion']",
		title: "The Motion section",
		description:
			"Every clip has one. The Look dropdown sets the project style; open Advanced for Enter, Rest, Idle, Exit, Frame, Path, Emphasis, Speed, a Follow picker and the Shadow, Avoid face, Sound and Snap to beat toggles. One knob change is one undo step.",
		tips: [
			"A clip with hand-made keyframes shows Custom until you change a knob",
			"The Project toggles (sounds, snap to beat, avoid face, density) apply to the whole timeline",
			"Save as my graphic keeps the selected clips under Mine in the graphics panel",
		],
		position: "left",
		onEnter: () => {
			ensureClipSelected();
			openInspectorSection("motion");
		},
		fallbackTarget: "[data-tour='inspector']",
	},
	{
		id: "graphics-library",
		target: "[data-section-id='graphics-library']",
		title: "The Motion graphics panel",
		description:
			"More than thirty kinds in groups: floating clips, phone and laptop frames, diagrams, keyword pops, lower thirds, stickers, particles and your own Lottie files, plus the graphics you saved (Mine) and your team's. Click a tile to add it at the playhead, or drag it onto a track.",
		tips: [
			"A picture kind takes the item highlighted in the Media Library",
			"Text kinds ask for their words when you click them",
		],
		position: "left",
		onEnter: () => openInspectorSection("graphics-library"),
		fallbackTarget: "[data-tour='inspector']",
	},
];
