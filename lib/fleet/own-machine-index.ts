/**
 * A person's own cloud machine (their Hugging Face Space, RunPod pod or Modal app) runs the
 * video index and who-is-talking for its owner.
 *
 * Two ways in. A press that asks for it by name (`ownMachine: true` on POST
 * /api/source-vision/index). And a press this site would otherwise refuse: no cloud worker
 * here and no open tab with room, so the person's machine takes it
 * (lib/source/vision/enqueue.ts). A tab with room always comes first. A machine with neither
 * a graphics card nor eight cores is otherwise never given an index
 * (lib/mcp/device-capability-routing.ts): on a free CPU Space the whole set took about eight
 * minutes per minute of video (measured 2026-12-24 on 6 and 13 second clips). The machine's
 * page runs the same handlers a tab does (lib/fleet/editor-vision-fallback.ts), so the job
 * carries that file's stamp for the machine.
 *
 * Scene captions go too: the page loads the small picture model on the processor, as a tab
 * with no graphics card does (packages/actioneditor-editor/services/browser-moments-index.ts).
 *
 * So do four asks the same page models answer: a search of the sentence windows (CLIP), a
 * compare of two files, a describe (media_understand in the modes a tab runs) and a layout
 * check of a render (the caption model). The relay sends one there only when this site has no
 * cloud worker and no tab of the person's that could run it is open (lib/mcp/relay.ts).
 */

/** Set on the job by lib/source/vision/enqueue.ts. */
export const OWN_MACHINE_INDEX_ARG = "__ownMachineIndex";

/** Faces, objects and on-screen text; sentence windows; who is talking; scene captions. */
export const OWN_MACHINE_INDEX_TOOLS: readonly string[] = [
	"source_index_vision",
	"source_index_segments",
	"source_index_speakers",
	"source_index_moments",
];

/** The search, the compare, the describe and the layout check: answered by the models the index loads. */
export const OWN_MACHINE_ASK_TOOLS: readonly string[] = [
	"source_search_vision",
	"editor_compare_media",
	"media_understand",
	"queue_qc_render",
];

/**
 * Card meaning vectors (lib/text-embed/cards-job.ts). They are made in a tab of the person's
 * own; with none open and a cloud machine of their own, that machine's page makes them with
 * the same model on its processor (owner decision 2026-12-24). Never a box of ours.
 */
export const OWN_MACHINE_CARDS_TOOL = "source_embed_cards";

/** Everything a person's own machine's page takes by this stamp. */
export const OWN_MACHINE_TOOLS: readonly string[] = [...OWN_MACHINE_INDEX_TOOLS, ...OWN_MACHINE_ASK_TOOLS, OWN_MACHINE_CARDS_TOOL];

/** Card meaning vectors sent to the person's own machine. */
export function isOwnMachineCardsJob(tool: string | null | undefined, args: Record<string, unknown> | null | undefined): boolean {
	return tool === OWN_MACHINE_CARDS_TOOL && args?.[OWN_MACHINE_INDEX_ARG] === true;
}

/** The job is an index the person sent to their own machine. */
export function isOwnMachineIndexJob(tool: string | null | undefined, args: Record<string, unknown> | null | undefined): boolean {
	return typeof tool === "string" && OWN_MACHINE_INDEX_TOOLS.includes(tool) && args?.[OWN_MACHINE_INDEX_ARG] === true;
}

/** The job is one sent to the person's own machine: an index, or one of the four asks. */
export function isOwnMachineJob(tool: string | null | undefined, args: Record<string, unknown> | null | undefined): boolean {
	return typeof tool === "string" && OWN_MACHINE_TOOLS.includes(tool) && args?.[OWN_MACHINE_INDEX_ARG] === true;
}
