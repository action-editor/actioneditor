/**
 * How typical each indexed window of a file is of that file, for the clip
 * pre-score (lib/clip/prescore.ts). Server only (service role). A file with
 * no window vectors in the source store, or a store that does not answer, is an empty
 * list: the pre-score then runs without the signal. While the store's
 * breaker holds reads (lib/source/store/turbopuffer.ts) that costs nothing:
 * the reads fail at once instead of each waiting out the timeout.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { type PrescoreCentrality, rankCentrality } from "../../clip/prescore";
import { lookCentrality } from "../store/look";
import { isStoreUnavailable } from "../store/turbopuffer";

/** Fewer windows than this say nothing about what is typical. */
const MIN_WINDOWS = 8;

export async function readSegmentCentrality(
	_supabase: SupabaseClient,
	ref: { provider: string; fileId: string },
): Promise<PrescoreCentrality[]> {
	try {
		const data = await lookCentrality(ref);
		if (data.length < MIN_WINDOWS) return [];
		return rankCentrality(data);
	} catch (e) {
		// No key here (a local run) is not news; an open breaker or a failure is.
		if (!(isStoreUnavailable(e) && e.retryAt === null)) {
			const message = e instanceof Error ? e.message : String(e);
			console.warn(`[centrality] ${isStoreUnavailable(e) ? "skipped" : "not read"}; the pre-score runs without it: ${message}`);
		}
		return [];
	}
}
