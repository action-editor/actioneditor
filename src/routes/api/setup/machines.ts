import { createFileRoute } from "@tanstack/react-router";
import { checkSetupAccess } from "@/lib/admin/session";
import { loadAdminMachines } from "@/lib/fleet/admin-machines";
import { clearLaneHold } from "@/lib/fleet/lane-holds";
import { refreshSiteSettings, SiteSettingError, saveSiteSettings, siteSettings } from "@/lib/site/settings";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Admin → Machines (src/screens/admin-machines.tsx).
 *
 *   GET                                  { machines, failedJobs, quiet }: every machine, the kinds of work it
 *                                        is held from and why, its health, and machines' failed jobs of the
 *                                        last 24 hours (lib/fleet/admin-machines.ts); whether idle machines
 *                                        may rest (the setting `quietMachines`)
 *   POST { instanceId, lane | null }     clear one lane's hold (null: every hold) once the machine is fixed
 *   POST { quiet }                       save whether idle machines may rest
 *
 * The setup token or a signed-in admin (lib/admin/session.ts checkSetupAccess).
 */

function json(body: unknown, status = 200): Response {
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", "cache-control": "no-store" },
	});
}

export const Route = createFileRoute("/api/setup/machines")({
	server: {
		handlers: {
			GET: async ({ request }) => {
				const refused = await checkSetupAccess(request);
				if (refused) return json(refused.body, refused.status);
				try {
					await refreshSiteSettings({ force: true });
					return json({ ...(await loadAdminMachines(getServiceSupabase())), quiet: siteSettings().quietMachines });
				} catch (e) {
					return json({ error: e instanceof Error ? e.message : "Could not read the machines." }, 500);
				}
			},
			POST: async ({ request }) => {
				const refused = await checkSetupAccess(request);
				if (refused) return json(refused.body, refused.status);
				const body = (await request.json().catch(() => null)) as { instanceId?: unknown; lane?: unknown; quiet?: unknown } | null;
				if (typeof body?.quiet === "boolean") {
					try {
						return json({ quiet: (await saveSiteSettings({ quietMachines: body.quiet }, { userId: null })).quietMachines });
					} catch (e) {
						return json({ error: e instanceof Error ? e.message : "Could not save it." }, e instanceof SiteSettingError ? e.status : 500);
					}
				}
				const instanceId = typeof body?.instanceId === "string" ? body.instanceId.trim() : "";
				const lane = typeof body?.lane === "string" && body.lane.trim() ? body.lane.trim() : null;
				if (!instanceId) return json({ error: "instanceId required" }, 400);
				const ok = await clearLaneHold(getServiceSupabase(), instanceId, lane);
				return ok ? json({ ok: true }) : json({ error: "No such machine." }, 404);
			},
		},
	},
});
