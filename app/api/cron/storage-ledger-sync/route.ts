import type { AppRequest } from "@/src/web/http";
import { cronRefusal } from "@/lib/cron/auth";
import {
	fillLedgerSizesFromCdn,
	sharedGhlUsersToSync,
	syncSharedGhlLedgerForUser,
} from "@/integrations/highlevel";
import { getServiceSupabase } from "@/lib/supabase/service";
import { getSharedGhlToken } from "@/lib/ghl";

/**
 * Scheduled job: fill the storage ledger from HighLevel's listing of users'
 * folders in our shared location, so storage usage counts those bytes. The
 * least recently synced users go first; each run stops before the time budget.
 * Missing sizes are also read from the CDN, which works while HighLevel's API
 * is failing. (The move of My Files that fell back to Supabase is gone:
 * people's files are no longer kept there.)
 * The ledger sync adds rows and sizes only, never deletes. Secured by
 * CRON_SECRET.
 */

export const maxDuration = 300;

const USERS_PER_RUN = 60;
const CDN_SIZES_PER_RUN = 500;
const BUDGET_MS = 240_000;

export async function GET(request: AppRequest) {
	const refused = cronRefusal(request);
	if (refused) return refused;

	const started = Date.now();
	const supabase = getServiceSupabase();
	// Sizes from the CDN first: they need no HighLevel API, so this part runs
	// even while the shared location is failing.
	const cdn = await fillLedgerSizesFromCdn(supabase, { limit: CDN_SIZES_PER_RUN, apply: true });
	let token: string;
	try {
		token = await getSharedGhlToken();
	} catch (err) {
		return Response.json({
			cdn,
			skipped: `Shared HighLevel unavailable: ${err instanceof Error ? err.message : String(err)}`,
		});
	}
	const users = await sharedGhlUsersToSync(supabase, token, USERS_PER_RUN);
	if (!users) {
		return Response.json({ cdn, error: "Could not list the shared location" }, { status: 502 });
	}

	let synced = 0;
	let inserted = 0;
	let sized = 0;
	const errors: string[] = [];
	for (const user of users) {
		if (Date.now() - started > BUDGET_MS) break;
		try {
			const out = await syncSharedGhlLedgerForUser({ supabase, token, ...user, apply: true });
			synced++;
			inserted += out.inserted;
			sized += out.sized;
			if (out.error) errors.push(`${user.userId}: ${out.error}`);
		} catch (err) {
			errors.push(`${user.userId}: ${err instanceof Error ? err.message : String(err)}`);
		}
	}
	return Response.json({
		cdn,
		candidates: users.length,
		synced,
		inserted,
		sized,
		errors: errors.slice(0, 20),
	});
}
