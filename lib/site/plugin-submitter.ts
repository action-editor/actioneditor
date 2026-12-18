import type { AppRequest } from "@/src/web/http";
import { isInstallOwner } from "@/lib/auth/admin";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { getServiceSupabase } from "@/lib/supabase/service";
import type { PluginSubmitter } from "./plugin-review";

/** Who is sending a plugin: their account on this site if they are signed in, and whether they own the site. */
export async function pluginSubmitterForRequest(request: AppRequest): Promise<PluginSubmitter> {
	const session = await getSessionUserForRequest(request);
	if (!session.ok) return { userId: null, owner: false };
	const { data } = await getServiceSupabase().from("users").select("email").eq("id", session.internalUserId).maybeSingle();
	return { userId: session.internalUserId, owner: isInstallOwner(data as { email?: string | null } | null) };
}
