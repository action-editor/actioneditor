/**
 * A site owner's tour lesson: steps
 * written in /admin → Training that point at the editor's `data-tour`
 * anchors, run by the same tour engine as the built-in walkthroughs. One tour
 * object is refilled with the lesson's steps each time one starts; it is
 * mounted in EditorTourProvider and not listed in the Tour Hub.
 */

import type { LessonTourStep } from "@/lib/training/types";
import { createTour, type TourStep } from "../tour/createTour";

const steps: TourStep[] = [];

export const lessonTour = createTour({
	id: "training-lesson",
	label: "Lesson",
	steps,
	storageKey: "ae:tour:training-lesson",
});

/** The engine's steps for a lesson's steps: an anchor that is not in the page shows its step in the middle. */
export function lessonTourSteps(lessonId: string, written: readonly LessonTourStep[]): TourStep[] {
	return written.map((s, i) => ({
		id: `${lessonId}-${i}`,
		target: s.anchor ? `[data-tour='${s.anchor}']` : null,
		title: s.title,
		description: s.text,
		position: s.anchor ? s.position : "center",
	}));
}

/** Starts a tour lesson's steps over the editor. False when it has none. */
export function runLessonTour(lessonId: string, written: readonly LessonTourStep[]): boolean {
	const next = lessonTourSteps(lessonId, written);
	if (!next.length) return false;
	lessonTour.stopTour();
	steps.splice(0, steps.length, ...next);
	lessonTour.startTour();
	return true;
}
