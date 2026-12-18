import { createClient, type SupabaseClient } from "@supabase/supabase-js";
import { supabaseFetch } from "@/lib/supabase/fetch";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";

let cached: SupabaseClient | null = null;

/** Service-role client for extension API routes (bypasses RLS). */
export function getExtensionServiceSupabase(): SupabaseClient {
	if (cached) return cached;
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = serviceRoleKey();
	if (!url || !key) throw new Error("Supabase not configured");
	cached = createClient(url, key, { global: { fetch: supabaseFetch } });
	return cached;
}
