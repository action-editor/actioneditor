"use client";

/**
 * Membership for the id-list sections under Sources (avatars, objects, voices,
 * sets): which ids this pipeline uses, and a toggle that adds or removes one.
 */

import { useCallback } from "react";

export interface KitMembership {
	/** Ids selected on this pipeline. This is what generation uses. */
	pipelineIds: string[];
	effectiveIds: string[];
	isSelected: (id: string) => boolean;
	/** Add when absent, remove when present. */
	toggle: (id: string) => void;
}

export function useKitMembership(
	pipelineIds: string[],
	onPipelineIdsChange: (next: string[]) => void,
): KitMembership {
	const isSelected = useCallback(
		(id: string) => pipelineIds.includes(id),
		[pipelineIds],
	);

	const toggle = useCallback(
		(id: string) => {
			onPipelineIdsChange(
				pipelineIds.includes(id)
					? pipelineIds.filter((x) => x !== id)
					: [...pipelineIds, id],
			);
		},
		[pipelineIds, onPipelineIdsChange],
	);

	return { pipelineIds, effectiveIds: pipelineIds, isSelected, toggle };
}
