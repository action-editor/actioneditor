import { createFileRoute } from "@tanstack/react-router";
import { checkSetupAccess } from "@/lib/admin/session";
import { loadAdminMachines } from "@/lib/fleet/admin-machines";
import { clearLaneHold } from "@/lib/fleet/lane-holds";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * Admin → Machines (src/screens/admin-machines.tsx).
 *
 *   GET                                  { machines, failedJobs }: every machine, the kinds of work it is
 *                                        held from and why, its health, and machines' failed jobs of the
 *                                        last 24 hours (lib/fleet/admin-machines.ts)
 *   POST { instanceId, lane | null }     clear one lane's hold (null: every hold) once the machine is fixed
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
					return json(await loadAdminMachines(getServiceSupabase()));
				} catch (e) {
					return json({ error: e instanceof Error ? e.message : "Could not read the machines." }, 500);
				}
			},
			POST: async ({ request }) => {
				const refused = await checkSetupAccess(request);
				if (refused) return json(refused.body, refused.status);
				const body = (await request.json().catch(() => null)) as { instanceId?: unknown; lane?: unknown } | null;
				const instanceId = typeof body?.instanceId === "string" ? body.instanceId.trim() : "";
				const lane = typeof body?.lane === "string" && body.lane.trim() ? body.lane.trim() : null;
				if (!instanceId) return json({ error: "instanceId required" }, 400);
				const ok = await clearLaneHold(getServiceSupabase(), instanceId, lane);
				return ok ? json({ ok: true }) : json({ error: "No such machine." }, 404);
			},
		},
	},
});
