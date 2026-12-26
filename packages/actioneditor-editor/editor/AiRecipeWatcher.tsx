"use client";

import { useEffect } from "react";
import { OPENREEL_EXT_MERGE_KEY } from "@/lib/editor/extensions";
import { watchAiRecipes } from "../services/ai-recipe-jobs";
import { useProjectStore } from "../stores/project-store";
import { useShotstackMetadataStore } from "../stores/shotstack-metadata-store";

/**
 * Follows the open project's unfinished AI pictures and scenes, whichever clip is selected: a project
 * opened again may hold one that finished meanwhile (services/ai-recipe-jobs.ts). Only looks for one
 * that waits in the saved recipes' text here; reading them properly is left to the watch.
 */
export function AiRecipeWatcher(): null {
	const projectId = useProjectStore((s) => s.project.id);
	const waits = useShotstackMetadataStore((s) =>
		(s.metadata.merge ?? []).some((m) => m?.find === OPENREEL_EXT_MERGE_KEY && m.replace?.includes('"status":"pending"')),
	);
	useEffect(() => {
		if (projectId && waits) watchAiRecipes();
	}, [projectId, waits]);
	return null;
}
