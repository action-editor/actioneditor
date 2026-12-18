import { createTour, registerTour } from "../../tour";
import { MOTION_GRAPHICS_TOUR_KEY, MOTION_GRAPHICS_TOUR_STEPS } from "./motion-graphics-tour-steps";

export const motionGraphicsTour = createTour({
	id: "motion-graphics",
	label: "Motion graphics",
	steps: MOTION_GRAPHICS_TOUR_STEPS,
	storageKey: MOTION_GRAPHICS_TOUR_KEY,
	theme: { accent: "fuchsia-500", gradient: "from-fuchsia-9 to-violet-9" },
	routes: ["/workspace/media/editor/*", "/ext/media/editor/*"],
});

registerTour(motionGraphicsTour);

export const {
	useTour: useMotionGraphicsTour,
	startTour: startMotionGraphicsTour,
	stopTour: stopMotionGraphicsTour,
	resetTour: resetMotionGraphicsTour,
} = motionGraphicsTour;
