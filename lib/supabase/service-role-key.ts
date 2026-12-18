/**
 * The service role key for this app's own Supabase project.
 *
 * On HighLevel AI Studio with Cloud enabled, the platform puts Cloud's own
 * `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` into the server's
 * environment. While the app still runs on its own project,
 * its key is stored
 * there as `AE_SUPABASE_SERVICE_ROLE_KEY`, which wins when set; everywhere
 * else the usual name is read.
 */
export function serviceRoleKey(env: Record<string, string | undefined> = process.env): string | undefined {
	return env.AE_SUPABASE_SERVICE_ROLE_KEY || env.SUPABASE_SERVICE_ROLE_KEY;
}
