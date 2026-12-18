import { createFileRoute } from "@tanstack/react-router";
import { workflowModules } from "@/integrations/highlevel-workflows/modules";
import { checkSetupAccess } from "@/lib/admin/session";
import { appOrigin } from "@/lib/site/app-origin";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Admin → Webhooks (src/screens/admin-webhooks.tsx).
 *
 *   GET   { site, secretSet, appIdSet, modules, recentRefused, runs24h }: what to enter in
 *         this site's HighLevel marketplace app for every workflow trigger and action
 *         (integrations/highlevel-workflows/modules.ts), whether the switch secret is set,
 *         and the calls refused lately with the header names they carried.
 *
 * The setup token or a signed-in admin (lib/admin/session.ts checkSetupAccess). Never returns
 * the secret itself.
 */

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	});
}

export const Route = createFileRoute("/api/setup/webhooks")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const refused = await checkSetupAccess(request);
				if (refused) return json(refused.body, refused.status);
				const site = appOrigin({ request }) ?? new URL(request.url).origin;
				let recentRefused: Array<{ key: string; locationId: string | null; error: string | null; createdAt: string }> = [];
				const runs24h = { ok: 0, failed: 0 };
				try {
					const supabase = getServiceSupabase();
					const since = new Date(Date.now() - 86_400_000).toISOString();
					const [refusedRows, recent] = await Promise.all([
						supabase
							.from("ghl_workflow_runs")
							.select("key, location_id, error, created_at")
							.like("error", "Refused:%")
							.order("created_at", { ascending: false })
							.limit(10),
						supabase.from("ghl_workflow_runs").select("status").gte("created_at", since).limit(5000),
					]);
					recentRefused = (refusedRows.data ?? []).map((r) => ({
						key: r.key as string,
						locationId: (r.location_id as string | null) ?? null,
						error: (r.error as string | null) ?? null,
						createdAt: r.created_at as string,
					}));
					for (const r of recent.data ?? []) {
						if (r.status === "failed") runs24h.failed++;
						else runs24h.ok++;
					}
				} catch {
					// The tables may not exist yet on a new install: the instructions still show.
				}
				return json({
					site,
					secretSet: !!process.env.GHL_WORKFLOW_ACTION_SECRET,
					appIdSet: !!process.env.GHL_CLIENT_ID,
					modules: workflowModules(site),
					recentRefused,
					runs24h,
				});
			},
		},
	},
});
