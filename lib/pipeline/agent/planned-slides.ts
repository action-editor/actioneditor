/**
 * Read planned slides off a group. No persistence and no image work, so a
 * browser handler can import this without pulling the server collage.
 */

import type { TemplateGroup } from "@/lib/bulk-generate/types";
import type { PlannedSlide } from "@/lib/video-template/types";

export function plannedSlidesFromGroup(group: TemplateGroup): PlannedSlide[] {
	for (const scene of group.componentScenes ?? []) {
		const planned = scene.expand?.plannedSlides;
		if (Array.isArray(planned) && planned.length > 0) return planned;
	}
	return [];
}
