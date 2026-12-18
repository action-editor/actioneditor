import { getCookieUserId } from "@/lib/auth/user-cookie";
import { isUserEntitled } from "@/lib/plan/user-entitlement";
import { getServiceSupabase } from "@/lib/supabase/service";

const HITS = new Map<string, number[]>();
const WINDOW_MS = 60_000;
const MAX = 20;

export async function requireProductLabUser(): Promise<string | null> {
	return getCookieUserId();
}

export function ownerGenerateRateAllow(ownerId: string): boolean {
	const now = Date.now();
	const prev = (HITS.get(ownerId) ?? []).filter((t) => now - t < WINDOW_MS);
	if (prev.length >= MAX) {
		HITS.set(ownerId, prev);
		return false;
	}
	prev.push(now);
	HITS.set(ownerId, prev);
	return true;
}

export async function ownerIsEntitled(ownerId: string): Promise<boolean> {
	const supabase = getServiceSupabase();
	return (await isUserEntitled(supabase, ownerId)).entitled;
}
