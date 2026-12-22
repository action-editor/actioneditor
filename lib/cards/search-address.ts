/**
 * lib/cards/search-address.ts — the address a person's searches read a file
 * under.
 *
 * A file in HighLevel's media library has two addresses with one file id:
 * `HighLevel` (the location's library) and `SharedStorage` ("My Files"). A
 * person's search lists it under one of them (their own file index decides).
 * Work that a search must find again ("Make searchable by meaning") is done
 * at that address, whichever row the button was pressed on: pressed on the
 * other one, it used to save vectors no search read.
 *
 * New pairs share one canonical id (migration
 * 20261222160000_source_file_twin_address.sql); this also covers a pair that
 * was split before it, and tells the caller when the file is under neither
 * address in the person's searches, so the screen does not say "can now be
 * found" of cards a search will not find.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { type ReachableSet, recentReachableKeys } from "@/lib/media/search/reachable";
import { reachableKeyOf } from "@/lib/media/search/types";

const TWIN: Record<string, string> = { HighLevel: "SharedStorage", SharedStorage: "HighLevel" };

/** The same file's other address, or null for a provider that has one address a file. */
export function twinAddress(address: { provider: string; fileId: string }): { provider: string; fileId: string } | null {
	const provider = TWIN[address.provider];
	return provider ? { provider, fileId: address.fileId } : null;
}

export interface SearchAddress {
	/** Where the work is done: the address the person's searches list, else the one given. */
	provider: string;
	fileId: string;
	/** True: their searches list the file here. False: under neither address. Null: the listing was cut short, so it is not known. */
	inSearch: boolean | null;
	/** The work moved to the file's other address. */
	moved: boolean;
}

/** Pure: the address among a reach set's that names this file. */
export function searchAddressIn(reach: Pick<ReachableSet, "keys" | "truncated">, address: { provider: string; fileId: string }): SearchAddress {
	if (reach.keys.has(reachableKeyOf(address.provider, address.fileId))) return { ...address, inSearch: true, moved: false };
	const twin = twinAddress(address);
	if (twin && reach.keys.has(reachableKeyOf(twin.provider, twin.fileId))) return { ...twin, inSearch: true, moved: true };
	return { ...address, inSearch: reach.truncated ? null : false, moved: false };
}

/** The address this person's searches read the file under. A listing that fails leaves the address as given, not known to be searched. */
export async function searchAddressOf(
	supabase: SupabaseClient,
	userId: string,
	address: { provider: string; fileId: string },
	deps: { reach?: typeof recentReachableKeys } = {},
): Promise<SearchAddress> {
	try {
		return searchAddressIn(await (deps.reach ?? recentReachableKeys)(supabase, userId, {}), address);
	} catch (err) {
		console.warn("[cards] the search address of a file was not read:", err instanceof Error ? err.message : err);
		return { ...address, inSearch: null, moved: false };
	}
}
