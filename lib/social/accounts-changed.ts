/** Call after a person's own social accounts were added, imported or removed. Server only. */
import type { SupabaseClient } from "@supabase/supabase-js";
import { waitUntil } from "@/lib/util/wait-until";
import { dropTypedTwins } from "./typed-accounts-store";

/** Typed copies of accounts that are connected now go, then the marketing lists hear the new list, after the answer. Never throws. */
export async function socialAccountsChanged(supabase: SupabaseClient, userId: string): Promise<void> {
	await dropTypedTwins(supabase, userId);
	waitUntil(
		// Loaded here: the lists' own code (integrations/highlevel) imports accounts, which calls this.
		import("@/lib/marketing")
			.then(({ announceSocialAccounts }) => announceSocialAccounts(supabase, userId))
			.catch((err) => console.warn("[social-accounts] marketing lists not told", err instanceof Error ? err.message : err)),
	);
}
