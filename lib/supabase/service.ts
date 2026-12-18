import { createClient } from "@supabase/supabase-js";
import { supabaseFetch } from "@/lib/supabase/fetch";
import { serviceRoleKey } from "@/lib/supabase/service-role-key";

/** The service-role client. Its REST and Auth calls give up at a deadline (lib/supabase/fetch.ts). */
export function getServiceSupabase() {
	const url = process.env.PUBLIC_SUPABASE_URL;
	const key = serviceRoleKey();
	if (!url || !key) throw new Error("Supabase not configured");
	return createClient(url, key, { global: { fetch: supabaseFetch } });
}
