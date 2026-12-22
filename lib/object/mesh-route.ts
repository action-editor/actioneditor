/**
 * Where a product's 3D model from a photo runs when it is asked for through our server (an agent
 * outside the editor, `object_generate_mesh`, `editor_generate_product_mesh`): "Where work runs" →
 * Product 3D, in its order, as a set's room does (lib/sets/room3d-route.ts, owner decision
 * 2026-12-18).
 *
 * - This computer: the desktop app's Local AI, claimed through the fleet as before ("box").
 * - My Hugging Face: the job is held for a tab of the person's (`studio_product_mesh`, stamped
 *   `__tabOnly` with `__runOn: "hf"`), which runs TRELLIS on the studio Space with their sign-in and
 *   saves the model to their own folder (services/hf-studio-mesh.ts). With no tab open it waits its
 *   idle window and then says so. The row's choice is the person's permission.
 * - This site: the install's own GPU boxes, when one has the model ("box").
 * - A row never set: a box or the desktop app when one can take it; else the person's tab when their
 *   account has Hugging Face connected; else as before (the relay, which says no box has the model).
 *
 * The editor's own button decides in the tab (services/gpu-machine.ts machineForKind) and asks our
 * server only for the box path.
 */

import { rowIsSet, runOrderFor } from "@/lib/compute/work-routes";
import { RUN_ON_ARG } from "@/lib/mcp/scheduled-run-on";
import { browserAiPreferenceFields } from "@/lib/mcp/vision-tab-route";
import type { SupabaseClient } from "@supabase/supabase-js";

/** The tab's job: no lane names it, so only a tab of the person's claims it (lib/mcp/job-lanes.ts). */
export const STUDIO_PRODUCT_MESH_TOOL = "studio_product_mesh";

export type MeshRunner = "tab" | "box" | "none";

/**
 * The pure rule, for tests: a call's own pick, then the row, then what is up. `boxes`: a box of this
 * install has the model; `desktop`: the person's desktop app can take the job now; `hfConnected`: the
 * account has a working Hugging Face connection (one kept only in a browser is not seen here).
 */
export function pickMeshRunner(opts: {
	runOn?: unknown;
	rowSet: boolean;
	order: readonly string[];
	boxes: boolean;
	desktop: boolean;
	hfConnected: boolean;
}): MeshRunner {
	if (opts.runOn === "hf") return "tab";
	// Any other pick (site, desktop, machine) is the relay's, with its own refusals.
	if (opts.runOn !== undefined && opts.runOn !== null && opts.runOn !== "") return "box";
	if (!opts.rowSet) return opts.desktop || opts.boxes || !opts.hfConnected ? "box" : "tab";
	for (const runner of opts.order) {
		if (runner === "desktop" && opts.desktop) return "box";
		if (runner === "huggingface") return "tab";
		if (runner === "site" && opts.boxes) return "box";
	}
	return "none";
}

export async function meshRunner(
	supabase: SupabaseClient,
	userId: string,
	runOn: unknown,
	up: { boxes: () => Promise<boolean>; desktop: () => Promise<boolean> },
): Promise<MeshRunner> {
	if (runOn === "hf") return "tab";
	const pref = await browserAiPreferenceFields(supabase as never, userId, ["meshRun"]).catch(() => ({}));
	const rowSet = rowIsSet("mesh", pref);
	const boxes = await up.boxes().catch(() => false);
	const desktop = await up.desktop().catch(() => false);
	// Asked only when it decides: a row never set with nothing else up. Loaded here, so the pure rule stays light for tests.
	const hfConnected =
		rowSet || boxes || desktop
			? false
			: await import("@/lib/compute/store")
					.then(async ({ listComputeConnections }) =>
						(await listComputeConnections(supabase, userId)).some((c) => c.provider === "huggingface" && c.status !== "needs_reconnect"),
					)
					.catch(() => false);
	return pickMeshRunner({ runOn, rowSet, order: runOrderFor("mesh", pref), boxes, desktop, hfConnected });
}

/** The stamps that hold the job for the person's tab and its Hugging Face (lib/mcp/run-on-arg.ts runOnStamps "hf"). */
export const MESH_TAB_STAMPS = { __tabOnly: true, [RUN_ON_ARG]: "hf" } as const;

/** The held job's arguments: the call's own, without the stamps that send work to a box or a machine. */
export function heldMeshArgs(args: Record<string, unknown>): Record<string, unknown> {
	const { __cloudGpu: _c, __ownMachines: _o, __workerOnly: _w, preferContainer: _p, ...rest } = args;
	return { ...rest, ...MESH_TAB_STAMPS };
}

export const MESH_NOWHERE =
	"Nothing here can make a 3D model from a photo right now: no machine of this site has the model ready. Set Settings → Where work runs → Product 3D to My Hugging Face (connected in Settings → My GPU), keep Action Editor open, and run it again.";
