/**
 * What a phone's Pipeline or Review Queue panel shows when it cannot open on a
 * pipeline yet. (When posts go out is in the bottom bar's Upcoming list and a
 * pipeline's Auto post settings; there is no Schedule panel.)
 *
 * The phone menu lists both rows at all times and every tap opens its
 * panel. Before, the rows were hidden until a pipeline was selected, and the
 * panel quietly refused to open; a pipeline saved on this device (a guest's)
 * opened an empty Review Queue, because that queue lives in an account. Now the panel opens and, when it has nothing to show, says why and
 * offers the way forward (MobilePipelinePanelGate).
 *
 * Pure: no store, no React.
 */

import { isLocalPipelineId } from "@/lib/editor/session";

export type PipelinePanelId = "pipeline" | "review";

/**
 * - "pick": no pipeline is selected. List them and offer a new one.
 * - "signup": a guest. The Review Queue lives in an account.
 * - "device-only": signed in, but this pipeline is saved on this device only
 *   (or the editor has no account behind it), so nothing on the server holds
 *   its queue or its posts.
 * - null: open the panel itself.
 */
export type PipelinePanelBlock = "pick" | "signup" | "device-only" | null;

/**
 * Which pipeline a Review Queue panel opens on. The phone's panel and the
 * desktop rail both resolve it here (through useEditorPipelineScope), so the
 * layouts cannot drift apart.
 *
 * - With `preferSelected` (the phone, a pipeline's own settings): the
 *   pipeline picked in the rail, else the open template's own pipeline.
 * - Without it: the open template's pipeline, else the one picked in the
 *   rail.
 *
 * `templatePipelineId` is undefined while it is being looked up and null when
 * the open template is in no pipeline. `resolving` is true while the answer
 * waits on that lookup, so a panel can wait instead of showing the pick list
 * and then replacing it.
 */
export function resolvePanelPipeline(input: {
	selectedPipelineId: string | null | undefined;
	templatePipelineId: string | null | undefined;
	preferSelected: boolean;
}): { pipelineId: string | null; resolving: boolean } {
	const selected = input.selectedPipelineId ?? null;
	if (input.preferSelected && selected) {
		return { pipelineId: selected, resolving: false };
	}
	const template = input.templatePipelineId;
	return {
		pipelineId: template ?? selected,
		resolving: template === undefined && !selected,
	};
}

/**
 * pipelinePanelBlock for a Review Queue panel, on the pipeline
 * resolvePanelPipeline chose. Nothing blocks it while that pipeline is still
 * being looked up: the panel waits, and the pick list is for when the lookup
 * finds none.
 */
export function resolvedPanelBlock(input: {
	panel: "review";
	scope: { pipelineId: string | null; resolving: boolean };
	guest: boolean;
}): PipelinePanelBlock {
	if (input.scope.resolving) return null;
	return pipelinePanelBlock({
		panel: input.panel,
		activePipelineId: input.scope.pipelineId,
		guest: input.guest,
	});
}

export function pipelinePanelBlock(input: {
	panel: PipelinePanelId;
	activePipelineId: string | null;
	/** A selected livestream playlist opens in the Pipeline panel too. */
	activeLivestreamId?: string | null;
	guest: boolean;
}): PipelinePanelBlock {
	const { panel, activePipelineId } = input;
	if (panel === "pipeline") {
		return activePipelineId || input.activeLivestreamId ? null : "pick";
	}
	if (!activePipelineId) return "pick";
	if (input.guest) return "signup";
	if (isLocalPipelineId(activePipelineId)) {
		return "device-only";
	}
	return null;
}
