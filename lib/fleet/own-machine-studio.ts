/**
 * A person's own cloud machine (their Hugging Face Space, RunPod pod or Modal app) stands in
 * for their tab on a job held for their Hugging Face GPU studio.
 *
 * A room, a bake or a product's 3D model set to "my Hugging Face" is held for a tab of the
 * person's, which starts it on the studio Space with the account's stored sign-in and saves
 * the result to their own folder (lib/sets/room3d-route.ts, lib/object/mesh-route.ts). The
 * tab only sends requests: the graphics card is the studio's. So when no tab of theirs is
 * open, the page on their own cloud machine sends the same requests (it is signed in as its
 * owner, app/worker/authorize), and the work is done with the browser closed.
 *
 * The relay swaps the job's `__tabOnly` for this stamp (lib/mcp/relay.ts), and it is held for
 * the machine and the machine woken as any of its jobs is (lib/fleet/own-cloud.ts). It still
 * runs on the person's Hugging Face or nowhere: a hold given up fails the job, it never
 * reaches a box of ours (releaseHold in own-cloud-hosts.ts keeps `__workerOnly`, and no box
 * of ours scans for these tools).
 *
 * A picture, a picture edit, a clip from a still, a talking scene and a street interview go the
 * same way: in a tab their handlers already send them to the studio when the job says
 * `__runOn: "hf"` (services/mcp-editor-ops/own-machine.ts). Handed over, such a job is no
 * ComfyUI job: it carries no `__comfyJob`, takes a page seat and counts as editor work
 * (lib/fleet/features.ts, lib/mcp/job-lanes.ts laneForTool), and the page lets it past the
 * rules that keep ComfyUI tools out of a page (services/mcp-relay-client.ts).
 */

/** Set on the job by lib/mcp/relay.ts. */
export const OWN_MACHINE_STUDIO_ARG = "__ownMachineStudio";

/** The held 3D jobs a page runs on the studio Space (services/hf-studio-3d-tools.ts runHeldStudio3dJob). */
export const OWN_MACHINE_STUDIO_3D_TOOLS: readonly string[] = ["studio_set_room", "studio_object_bake", "studio_product_mesh"];

/** The generation tools a page sends to the studio Space (own-machine.ts MACHINE_TOOL_KINDS). */
export const OWN_MACHINE_STUDIO_GEN_TOOLS: readonly string[] = [
	"editor_generate_image",
	"editor_compose_image",
	"editor_animate_image",
	"editor_animate_scene",
	"editor_interview",
];

export const OWN_MACHINE_STUDIO_TOOLS: readonly string[] = [...OWN_MACHINE_STUDIO_3D_TOOLS, ...OWN_MACHINE_STUDIO_GEN_TOOLS];

/** The job is one of the held studio jobs, handed to the person's own machine's page. */
export function isOwnMachineStudioJob(tool: string | null | undefined, args: Record<string, unknown> | null | undefined): boolean {
	return typeof tool === "string" && OWN_MACHINE_STUDIO_TOOLS.includes(tool) && args?.[OWN_MACHINE_STUDIO_ARG] === true;
}

/**
 * A picture or clip sent to the studio can be made again though the job names an edit: nothing of
 * the first page's memory goes into it, unlike an edit of a project. Its second run is given the
 * edit anew (lib/mcp/studio-session.ts studioRetryArgs), since the page that held it may be gone.
 */
export function studioJobCanRunAgain(tool: string | null | undefined, args: Record<string, unknown> | null | undefined): boolean {
	return isOwnMachineStudioJob(tool, args) && OWN_MACHINE_STUDIO_GEN_TOOLS.includes(tool as string);
}

/**
 * A studio job that names no editor session runs beside the page's other jobs, one at a time
 * (services/mcp-relay-client.ts startBeside). The page only waits on the studio for it, and the job
 * ahead of it may be a render, or a description of pictures at about a minute a still.
 *
 * It leaves the page's one open project alone, which a render or an edit may have loaded: its
 * pictures come by address, and what it makes is saved in the person's files and named by its
 * address (services/mcp-editor-ops/own-machine.ts). A job that names a session is an edit of that
 * session's project, so it keeps its turn in that session's own page.
 */
export function studioJobRunsBeside(tool: string | null | undefined, args: Record<string, unknown> | null | undefined): boolean {
	if (!isOwnMachineStudioJob(tool, args)) return false;
	const session = args?.__sessionId;
	return !(typeof session === "string" && session.trim());
}
