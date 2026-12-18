import { getServiceSupabase } from "@/lib/supabase/service";
import { requireSharedGhlLocationId, sharedGhlLocationId } from "@/lib/ghl/shared-location";

/**
 * Resolved upload destination.
 *
 * `supabase` = our existing post-media buckets ("Content Rewards AI account storage").
 * `ghl` = a HighLevel Media Library, uploaded via `POST /medias/upload-file`.
 *
 * `fallbackReason` is set when the resolver *wanted* to use GHL (user preference
 * or project override was 'ghl'/'auto') but couldn't, and ended up returning
 * supabase anyway. Callers can use this to surface "Saved to CRAI — GHL not
 * available because X" in the UI.
 */
export type StorageTarget =
	| {
			type: "supabase";
			fallbackReason?: "no_ghl_connection" | "no_location" | "upload_failed";
	  }
	| {
			type: "ghl";
			locationId: string;
			companyId: string | null;
			/**
			 * True when this is the app-owned shared location rather than a
			 * subaccount the user connected. Uploads still land in a per-user
			 * folder; the flag lets callers label the destination accurately and
			 * lets the upload helpers pick the app token instead of a user grant.
			 */
			shared?: boolean;
	  };

/** A person's choice; "supabase" (this install's storage) was retired 2026-12-17 and reads as the default. */
export type StoragePreference = "auto" | "ghl";

/** Column default and missing-row fallback: My Files (HighLevel). */
export const DEFAULT_STORAGE_PREFERENCE: StoragePreference = "ghl";

export interface ResolveStorageInput {
	internalUserId: string;
	/** Not read: projects are gone, so only the account's own setting applies. */
	projectId?: string | null;
	/**
	 * Active GHL context, typically the locationId/companyId passed in from a
	 * GHL Custom Page surface (carried via form data or query string). Takes
	 * priority over the user's saved `preferred_ghl_location_id` when resolving
	 * a location.
	 */
	activeGhlContext?: { locationId?: string | null; companyId?: string | null } | null;
}

/**
 * The HighLevel location an account's upload goes to: a location of its own,
 * else the app-owned shared one, else why neither. The HighLevel account store
 * (integrations/highlevel/storage.ts) uses it.
 * `savedLocationId` is `users.preferred_ghl_location_id`; undefined reads it.
 */
export async function resolveHighLevelTarget(
	input: ResolveStorageInput,
	savedLocationId?: string | null,
): Promise<Extract<StorageTarget, { type: "ghl" }> | { skip: "no_ghl_connection" | "no_location" }> {
	if (savedLocationId === undefined) {
		const { data: user } = await getServiceSupabase()
			.from("users")
			.select("preferred_ghl_location_id")
			.eq("id", input.internalUserId)
			.maybeSingle();
		savedLocationId = (user?.preferred_ghl_location_id as string | undefined) ?? null;
	}
	const location = await resolveGhlLocation({
		internalUserId: input.internalUserId,
		activeGhlContext: input.activeGhlContext,
		savedLocationId,
	});

	if (!location) {
		// No subaccount of their own — use the app-owned shared location. Uploads
		// are confined to a per-user folder (see ensureGhlUserFolder), so this is
		// tenant-isolated and yields permanent HighLevel URLs. Falling through to
		// Supabase here would 413 for anyone on a zero-byte storage cap.
		if (await sharedGhlLocationAvailable()) {
			return { type: "ghl", locationId: requireSharedGhlLocationId(), companyId: null, shared: true };
		}
		// Shared location misconfigured — keep the old behaviour so uploads still
		// land somewhere, and tell the UI why.
		const hasAnyConnection = await userHasAnyGhlConnection(input.internalUserId);
		return { skip: hasAnyConnection ? "no_location" : "no_ghl_connection" };
	}

	return { type: "ghl", locationId: location.locationId, companyId: location.companyId };
}

async function resolveGhlLocation(params: {
	internalUserId: string;
	activeGhlContext?: { locationId?: string | null; companyId?: string | null } | null;
	savedLocationId: string | null;
}): Promise<{ locationId: string; companyId: string | null } | null> {
	const supabase = getServiceSupabase();

	const candidateIds: string[] = [];
	const pushCandidate = (id: string | null | undefined) => {
		if (!id) return;
		if (!candidateIds.includes(id)) candidateIds.push(id);
	};
	pushCandidate(params.activeGhlContext?.locationId ?? null);
	pushCandidate(params.savedLocationId);

	// If neither of the above are set, try auto-picking: if the user has exactly
	// one linked GHL connection with at least one active location, use its first.
	if (candidateIds.length === 0) {
		const { data: links } = await supabase
			.from("ghl_connection_users")
			.select("connection_id")
			.eq("user_id", params.internalUserId);
		const connIds = (links ?? []).map((r) => r.connection_id).filter(Boolean);
		if (connIds.length === 0) return null;
		const { data: locs } = await supabase
			.from("ghl_locations")
			.select("location_id, connection_id")
			.in("connection_id", connIds)
			.eq("is_active", true)
			.limit(2);
		if ((locs?.length ?? 0) !== 1) return null;
		pushCandidate(locs?.[0]?.location_id);
	}

	// Verify each candidate is actually linked to this user and pull companyId.
	for (const locationId of candidateIds) {
		const { data: loc } = await supabase
			.from("ghl_locations")
			.select("id, connection_id")
			.eq("location_id", locationId)
			.eq("is_active", true)
			.maybeSingle();
		if (!loc) continue;

		const { data: access } = await supabase
			.from("ghl_connection_users")
			.select("id")
			.eq("connection_id", loc.connection_id)
			.eq("user_id", params.internalUserId)
			.maybeSingle();
		if (!access) continue;

		const { data: conn } = await supabase
			.from("ghl_connections")
			.select("company_id")
			.eq("id", loc.connection_id)
			.maybeSingle();

		return { locationId, companyId: (conn?.company_id as string | null) ?? null };
	}

	return null;
}

/**
 * Whether the app-owned shared location is usable. Guards against a missing or
 * deactivated `ghl_locations` row so a misconfiguration degrades to Supabase
 * instead of failing every upload.
 */
async function sharedGhlLocationAvailable(): Promise<boolean> {
	if (!sharedGhlLocationId()) return false;
	const supabase = getServiceSupabase();
	const { data } = await supabase
		.from("ghl_locations")
		.select("id")
		.eq("location_id", requireSharedGhlLocationId())
		.eq("is_active", true)
		.limit(1);
	return (data?.length ?? 0) > 0;
}

async function userHasAnyGhlConnection(internalUserId: string): Promise<boolean> {
	const supabase = getServiceSupabase();
	const { data } = await supabase
		.from("ghl_connection_users")
		.select("id")
		.eq("user_id", internalUserId)
		.limit(1);
	return (data?.length ?? 0) > 0;
}

/**
 * Public helper: return the list of GHL locations linked to this user that
 * could be used as `preferred_ghl_location_id`. Powers the settings dropdown.
 */
export async function listLinkedGhlLocationsForUser(internalUserId: string): Promise<
	Array<{ locationId: string; name: string | null; companyId: string | null }>
> {
	const supabase = getServiceSupabase();
	const { data: links } = await supabase
		.from("ghl_connection_users")
		.select("connection_id")
		.eq("user_id", internalUserId);
	const connIds = (links ?? []).map((r) => r.connection_id).filter(Boolean);
	if (connIds.length === 0) return [];

	// The column is location_name: asking for `name` failed the whole query,
	// and the error was dropped, so every account read as "no locations linked".
	const { data: locs, error: locsError } = await supabase
		.from("ghl_locations")
		.select("location_id, location_name, connection_id")
		.in("connection_id", connIds)
		.eq("is_active", true);
	if (locsError) console.error("[storage] linked HighLevel locations:", locsError.message);

	const { data: conns } = await supabase
		.from("ghl_connections")
		.select("id, company_id")
		.in("id", connIds);
	const companyMap = new Map<string, string | null>();
	for (const c of conns ?? []) companyMap.set(c.id as string, (c.company_id as string | null) ?? null);

	return (locs ?? []).map((l) => ({
		locationId: l.location_id as string,
		name: (l.location_name as string | null) ?? null,
		companyId: companyMap.get(l.connection_id as string) ?? null,
	}));
}

/** `storage_full`: the account's storage cap was reached, and a folder of the person's own kept the file. */
export type StorageFallbackReason = "no_ghl_connection" | "no_location" | "upload_failed" | "storage_full";

/**
 * Format a fallback reason for the UI. Callers can inline this or ignore.
 * `from` / `to`: the account stores' labels (lib/storage/account), when the
 * store passed over was not HighLevel; HighLevel's wording is unchanged.
 * `own`: a folder of the person's own storage kept it (`to` names it).
 */
export function describeFallback(reason: StorageFallbackReason, stores: { from?: string; to?: string; own?: boolean } = {}): string {
	if (reason === "storage_full") return `Your storage is full — saved to ${stores.to ?? "your own storage"} instead.`;
	if (stores.from && (stores.from !== "HighLevel" || (stores.own && stores.to))) {
		const to = stores.to ?? "account storage";
		return reason === "upload_failed"
			? `${stores.from} upload failed — saved to ${to} instead.`
			: `${stores.from} had no place for this file — saved to ${to} instead.`;
	}
	switch (reason) {
		case "no_ghl_connection":
			return "No HighLevel connection found — saved to Content Rewards AI storage instead.";
		case "no_location":
			return "Couldn't resolve a HighLevel location to upload to — saved to Content Rewards AI storage instead.";
		case "upload_failed":
			return "HighLevel upload failed — saved to Content Rewards AI storage instead.";
		default:
			return "";
	}
}
