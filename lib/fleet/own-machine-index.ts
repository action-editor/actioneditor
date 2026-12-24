/**
 * A person's own cloud machine (their Hugging Face Space, RunPod pod or Modal app) runs the
 * video index and who-is-talking for its owner, when the press asks for it by name.
 *
 * Asked for only: `ownMachine: true` on POST /api/source-vision/index. Nothing chooses it by
 * itself, because how long these passes take on a free CPU Space is not measured yet (a
 * machine with neither a graphics card nor eight cores is otherwise never given an index,
 * lib/mcp/device-capability-routing.ts). The machine's page runs the same handlers a tab does
 * (lib/fleet/editor-vision-fallback.ts), so the job carries that file's stamp for the machine.
 *
 * Scene captions are left out: they need the picture model, which a light machine cannot hold.
 */

/** Set on the job by lib/source/vision/enqueue.ts. */
export const OWN_MACHINE_INDEX_ARG = "__ownMachineIndex";

/** Faces, objects and on-screen text; sentence windows; who is talking. */
export const OWN_MACHINE_INDEX_TOOLS: readonly string[] = ["source_index_vision", "source_index_segments", "source_index_speakers"];

/** The job is one the person sent to their own machine. */
export function isOwnMachineIndexJob(tool: string | null | undefined, args: Record<string, unknown> | null | undefined): boolean {
	return typeof tool === "string" && OWN_MACHINE_INDEX_TOOLS.includes(tool) && args?.[OWN_MACHINE_INDEX_ARG] === true;
}
