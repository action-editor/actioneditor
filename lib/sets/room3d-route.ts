/**
 * Where a set room or an object bake asked for through our server runs (an agent outside the
 * editor): "Where work runs" → Set rooms in 3D, in its
 * order.
 *
 * - Their own Docker Space with Blender (stage 4, D3 first): the job goes to it as an install's box
 *   would ("box"), and the relay holds it for that Space and wakes it (lib/fleet/own-cloud.ts
 *   holdForOwnCloud); its wall fixes run on their studio Space. Asked for whenever their row allows
 *   Hugging Face (or was never set), and for a call's own `runOn: "hf"`.
 * - My Hugging Face: the job is held for a tab of the person's (`studio_set_room`,
 *   `studio_object_bake`, stamped `__tabOnly` with `__runOn: "hf"`), which runs it on their Hugging
 *   Face with their sign-in. With no tab open it waits its idle window and then says so. The row's
 *   choice is the person's permission (owner decision 2026-12-18).
 * - This site: the install's own Blender boxes, when it runs any (a white-label provider may).
 * - A row never set: boxes when this install has one online, else the person's tab. Work never goes
 *   to boxes where none run.
 */

import { rowIsSet, runOrderFor } from "@/lib/compute/work-routes";
import { RUN_ON_ARG } from "@/lib/mcp/scheduled-run-on";
import { browserAiPreferenceFields } from "@/lib/mcp/vision-tab-route";
import type { SupabaseClient } from "@supabase/supabase-js";

/** The tab's jobs: no lane names them, so only a tab of the person's claims them (lib/mcp/job-lanes.ts). */
export const STUDIO_SET_ROOM_TOOL = "studio_set_room";
export const STUDIO_OBJECT_BAKE_TOOL = "studio_object_bake";

export type Room3dRunner = "tab" | "box" | "none";

/**
 * The pure rule, for tests: a call's own pick, then the row, then the install's boxes. `ownSpace`: the
 * person's own Docker Space reported Blender, and comes first wherever their Hugging Face may run it.
 */
export function pickRoom3dRunner(opts: { runOn?: unknown; rowSet: boolean; order: readonly string[]; boxes: boolean; ownSpace?: boolean }): Room3dRunner {
	if (opts.runOn === "tab") return "tab";
	if (opts.runOn === "hf") return opts.ownSpace ? "box" : "tab";
	if (opts.runOn === "cloud") return opts.boxes ? "box" : "none";
	if (!opts.rowSet) return opts.ownSpace || opts.boxes ? "box" : "tab";
	for (const runner of opts.order) {
		if (runner === "huggingface") return opts.ownSpace ? "box" : "tab";
		if (runner === "site" && opts.boxes) return "box";
	}
	return "none";
}

export async function room3dRunner(
	supabase: SupabaseClient,
	userId: string,
	args: Record<string, unknown> | undefined,
	boxes: () => Promise<boolean>,
): Promise<Room3dRunner> {
	const pref = await browserAiPreferenceFields(supabase as never, userId, ["room3dRun"]).catch(() => ({}));
	const rowSet = rowIsSet("room3d", pref);
	// Loaded here, so the pure rule above stays light for tests.
	const { ownCloudRunsBlender } = await import("@/lib/fleet/own-cloud");
	const ownSpace = await ownCloudRunsBlender(supabase as never, userId).catch(() => false);
	return pickRoom3dRunner({ runOn: args?.[RUN_ON_ARG], rowSet, order: runOrderFor("room3d", pref), boxes: await boxes(), ownSpace });
}

/** The stamps that hold a job for the person's tab and its Hugging Face (lib/mcp/run-on-arg.ts runOnStamps "hf"). */
export const TAB_HF_STAMPS = { __tabOnly: true, [RUN_ON_ARG]: "hf" } as const;

export const ROOM3D_NOWHERE =
	"Nothing here runs Blender for this: this site has no Blender machines online. Set Settings → Where work runs → Set rooms in 3D to My Hugging Face (connected in Settings → My GPU), keep Action Editor open, and run it again.";
