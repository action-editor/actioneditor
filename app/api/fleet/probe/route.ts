import type { AppRequest } from "@/src/web/http";
import { getServiceSupabase } from "@/lib/supabase/service";
import { commissionOutcome, isComfyFeature } from "@/lib/fleet/features";
import { lastHeardAt } from "@/lib/fleet/quiet";
import { authorizedWorkerRequest } from "@/lib/fleet/worker-auth";

type FeatureStatus = "pass" | "fail" | "degraded" | "unknown";

type FeatureResult = {
	feature: string;
	status: FeatureStatus;
	durationMs?: number;
	missing?: string[];
	detail?: Record<string, unknown>;
};

/**
 * The worker routes' Bearer check (lib/fleet/worker-auth.ts), with the machine
 * the body names: its own token, or the shared Salad token for a machine that
 * has none. Tokens are compared in constant time.
 */
async function authorized(req: AppRequest): Promise<boolean> {
	const body = await req.clone().json().catch(() => ({}));
	return authorizedWorkerRequest(req, getServiceSupabase(), {
		bodyInstanceId: (body as { instanceId?: unknown } | null)?.instanceId,
	});
}

function asFeatureStatus(raw: unknown): FeatureStatus | null {
	return raw === "pass" || raw === "fail" || raw === "degraded" || raw === "unknown"
		? raw
		: null;
}

function parseFeatures(body: {
	feature?: string;
	status?: FeatureStatus;
	durationMs?: number;
	missing?: string[];
	detail?: Record<string, unknown>;
	features?: unknown;
}): FeatureResult[] {
	if (Array.isArray(body.features)) {
		const out: FeatureResult[] = [];
		for (const raw of body.features) {
			if (!raw || typeof raw !== "object") continue;
			const row = raw as Record<string, unknown>;
			const status = asFeatureStatus(row.status);
			if (typeof row.feature !== "string" || !row.feature || !status) continue;
			out.push({
				feature: row.feature,
				status,
				durationMs: typeof row.durationMs === "number" ? row.durationMs : undefined,
				missing: Array.isArray(row.missing) ? (row.missing as string[]) : undefined,
				detail:
					row.detail && typeof row.detail === "object"
						? (row.detail as Record<string, unknown>)
						: undefined,
			});
		}
		return out;
	}
	if (body.feature && body.status) {
		return [
			{
				feature: body.feature,
				status: body.status,
				durationMs: body.durationMs,
				missing: body.missing,
				detail: body.detail,
			},
		];
	}
	return [];
}

/**
 * POST /api/fleet/probe
 * Worker posts capability results. Old images send one feature; new images
 * batch `features[]`. Commission only while warming/provisioning/unhealthy —
 * never patch a ready row to unhealthy.
 */
export async function POST(req: AppRequest) {
	if (!(await authorized(req))) {
		return Response.json({ error: "unauthorized" }, { status: 401 });
	}
	const body = (await req.json().catch(() => ({}))) as {
		instanceId?: string;
		probeId?: string;
		feature?: string;
		status?: FeatureStatus;
		durationMs?: number;
		missing?: string[];
		detail?: Record<string, unknown>;
		done?: boolean;
		features?: unknown;
	};
	const features = parseFeatures(body);
	if (!body.instanceId || features.length === 0) {
		return Response.json(
			{ error: "instanceId and feature/status or features[] required" },
			{ status: 400 },
		);
	}
	const supabase = getServiceSupabase();
	const nowIso = new Date().toISOString();
	await supabase.from("machine_capabilities").upsert(
		features.map((f) => ({
			instance_id: body.instanceId,
			feature: f.feature,
			status: f.status,
			checked_at: nowIso,
			duration_ms: f.durationMs ?? null,
			missing: f.missing ?? null,
			detail: f.detail ?? {},
		})),
		{ onConflict: "instance_id,feature" },
	);

	if (!body.done) {
		void isComfyFeature;
		return Response.json({ ok: true });
	}

	const { data: row } = await supabase
		.from("worker_instances")
		.select("*")
		.eq("instance_id", body.instanceId)
		.maybeSingle();
	const status = row?.status as string | undefined;
	if (status === "ready") {
		return Response.json({ ok: true });
	}
	if (status !== "warming" && status !== "provisioning" && status !== "unhealthy") {
		return Response.json({ ok: true });
	}

	const { data: caps } = await supabase
		.from("machine_capabilities")
		.select("feature, status")
		.eq("instance_id", body.instanceId);
	const results: Record<string, FeatureStatus> = {};
	for (const c of caps ?? []) {
		results[c.feature as string] = c.status as FeatureStatus;
	}
	const outcome = commissionOutcome(results);
	const started = row?.last_seen_at ? lastHeardAt(row, Date.now()) : Date.now();
	const patch: Record<string, unknown> = {
		status: outcome === "ready" ? "ready" : "unhealthy",
		updated_at: nowIso,
	};
	if (outcome === "ready") {
		patch.last_ready_at = nowIso;
		patch.commissioned_at = nowIso;
		patch.commission_seconds = Math.max(0, Math.round((Date.now() - started) / 1000));
	}
	await supabase.from("worker_instances").update(patch).eq("instance_id", body.instanceId);
	void isComfyFeature;
	return Response.json({ ok: true });
}
