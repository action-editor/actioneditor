/**
 * The app was uninstalled for a location, or for a whole agency. Server only.
 *
 * Everything the scope connected for its workflows ran in its own accounts, and
 * would go on billing it there with nobody left to see it: its Clore rentals are
 * cancelled, its SaladCloud groups deleted and its Hugging Face Space paused, with
 * its own keys, before those keys are forgotten.
 *
 * A connection is removed only once its machines are confirmed gone. A Clore or
 * SaladCloud connection whose close the provider did not confirm is kept, marked
 * `closing` (pool.ts closeScopePoolsForUninstall): upkeep tries again every few
 * minutes with the key it still holds, then removes it. A Hugging Face
 * connection whose Space could not be paused is kept turned off the same way
 * (its machine is disabled, the row needs reconnecting), so the token that can
 * still pause it is not thrown away.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { keyedScopeId, WORKFLOW_HOUSE } from "@/lib/fleet/workflow-stamp";
import { listNamedKeys } from "./backend-store";
import { endPaidRule } from "./paid-store";
import { closeScopePoolsForUninstall, type PoolDeps } from "./pool";
import { pauseWorkflowSpace } from "./space";
import { forgetLocation } from "./store";

type Scope = { scope: "company" | "location"; id: string };

function warn(what: string, scope: Scope, e: unknown): void {
	console.warn(`[highlevel-workflows] uninstall of ${scope.scope} ${scope.id}: ${what}:`, e instanceof Error ? e.message : e);
}

/**
 * Close and forget one scope's workflow backends. `kept`: the providers whose
 * connection stays because something of theirs could not be confirmed closed.
 * Never throws: an uninstall is recorded whatever happens here.
 */
export async function forgetWorkflowScope(
	supabase: SupabaseClient,
	scope: Scope,
	deps: { pool?: PoolDeps; fetch?: typeof fetch } = {},
): Promise<{ kept: string[] }> {
	const kept: string[] = [];
	// This site's own connections are not an agency's.
	if (scope.scope === "company" && scope.id === WORKFLOW_HOUSE) return { kept };
	if (scope.scope === "location") {
		await forgetLocation(supabase, scope.id).catch((e) => warn("triggers not forgotten", scope, e));
	} else {
		await endPaidRule(supabase, scope.id).catch((e) => warn("paid runs not turned off", scope, e));
	}
	try {
		const { closing } = await closeScopePoolsForUninstall(supabase, scope, deps.pool);
		kept.push(...closing);
	} catch (e) {
		warn("pools not closed", scope, e);
		kept.push("clore", "salad");
	}
	try {
		// The default connection's Space, then each named key's.
		const named = await listNamedKeys(supabase, scope, "huggingface");
		const paused = await Promise.all(
			["", ...named.map((k) => k.keyId)].map((keyId) => pauseWorkflowSpace(supabase, scope.scope, keyedScopeId(scope.id, keyId), deps.fetch)),
		);
		if (paused.includes(false)) {
			kept.push("huggingface");
			let up = supabase
				.from("ghl_workflow_backends")
				.update({ status: "needs_reconnect", updated_at: new Date().toISOString() })
				.eq("provider", "huggingface");
			up = scope.scope === "company" ? up.eq("company_id", scope.id).is("location_id", null) : up.eq("location_id", scope.id);
			await up.then(undefined, () => undefined);
			warn("the Hugging Face Space was not paused; its connection is kept, turned off", scope, "not confirmed");
		}
	} catch (e) {
		warn("the Hugging Face Space was not paused", scope, e);
		kept.push("huggingface");
	}
	// Every other connection of the scope (AI keys, its own site, and the ones closed above).
	try {
		let del = supabase.from("ghl_workflow_backends").delete();
		del = scope.scope === "company" ? del.eq("company_id", scope.id).is("location_id", null) : del.eq("location_id", scope.id);
		if (kept.length > 0) del = del.not("provider", "in", `(${[...new Set(kept)].join(",")})`);
		const { error } = await del;
		if (error) warn("connections not removed", scope, error.message);
	} catch (e) {
		warn("connections not removed", scope, e);
	}
	return { kept: [...new Set(kept)] };
}
