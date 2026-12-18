import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { getServiceSupabase } from "@/lib/supabase/service";
import {
	type AccountRoutes,
	mergeAccountRoutes,
	parseAccountRoutes,
	withAccountRoutes,
} from "@/lib/browser-ai/account-route-fields";

/**
 * Per-Device AI Model Preferences API
 *
 * Persists the user's per-task AI model preferences on a per-device basis so
 * a beefy desktop can run larger models while a phone sticks to tiny ones.
 *
 * GET  /api/user/device-ai-preferences?deviceId=xxx → { taskModelPreferences, browserAi }
 * PATCH /api/user/device-ai-preferences → upsert { deviceId, taskModelPreferences, browserAi?, routes? }
 *
 * `browserAi` is the one browser AI preference (lib/browser-ai/browser-ai-preference.ts);
 * `taskModelPreferences` mirrors its per-task resolution for the MCP tool and old clients.
 * Its route fields (where work runs, the cloud nudity level) belong to the
 * account (lib/browser-ai/account-route-fields.ts): a save keeps the ones
 * stored unless the panel sent the user's change as `routes`, which is then
 * written to every device row, and the reply carries the preference as stored.
 */

/** Sixteen KB is more than any preference needs; a larger body is not one. */
const MAX_BROWSER_AI_BYTES = 16 * 1024;

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

// ─── GET ─────────────────────────────────────────────────────────────────────

export async function GET(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const deviceId = request.nextUrl.searchParams.get("deviceId");
	if (!deviceId) {
		return Response.json(
			{ error: "deviceId query parameter required" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();

	const { data, error } = await supabase
		.from("device_ai_preferences")
		.select("task_model_preferences, browser_ai, updated_at")
		.eq("user_id", userId)
		.eq("device_id", deviceId)
		.maybeSingle();

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({
		taskModelPreferences: data?.task_model_preferences ?? {},
		browserAi: data?.browser_ai ?? null,
		updatedAt: data?.updated_at ?? null,
	});
}

// ─── PATCH ───────────────────────────────────────────────────────────────────

export async function PATCH(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	let body: {
		deviceId?: string;
		taskModelPreferences?: Record<string, unknown>;
		browserAi?: Record<string, unknown> | null;
		/** The account fields the user changed in the panel, when any. */
		routes?: Record<string, unknown> | null;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON body" }, { status: 400 });
	}

	const { deviceId, taskModelPreferences, browserAi } = body;
	if (!deviceId || typeof deviceId !== "string") {
		return Response.json(
			{ error: "deviceId is required" },
			{ status: 400 },
		);
	}
	if (!taskModelPreferences || typeof taskModelPreferences !== "object") {
		return Response.json(
			{ error: "taskModelPreferences object is required" },
			{ status: 400 },
		);
	}

	const hasBrowserAi = browserAi !== undefined && browserAi !== null;
	if (hasBrowserAi) {
		if (typeof browserAi !== "object" || Array.isArray(browserAi)) {
			return Response.json({ error: "browserAi must be an object" }, { status: 400 });
		}
		if (JSON.stringify(browserAi).length > MAX_BROWSER_AI_BYTES) {
			return Response.json({ error: "browserAi is too large" }, { status: 400 });
		}
	}

	const supabase = getServiceSupabase();

	// The route fields are the account's: this save keeps the ones stored (a
	// fresh profile adopts the account's), unless the panel sent `routes`, and
	// that change then goes to every other device row too.
	let stored: Record<string, unknown> | null = null;
	let explicit: AccountRoutes = {};
	let others: { device_id: string; browser_ai: unknown }[] = [];
	if (hasBrowserAi) {
		explicit = parseAccountRoutes(body.routes);
		const { data: rows } = await supabase
			.from("device_ai_preferences")
			.select("device_id, browser_ai, updated_at")
			.eq("user_id", userId)
			.order("updated_at", { ascending: false });
		const all = (rows ?? []) as { device_id: string; browser_ai: unknown }[];
		others = all.filter((r) => r.device_id !== deviceId);
		stored = mergeAccountRoutes({
			incoming: browserAi as Record<string, unknown>,
			own: all.find((r) => r.device_id === deviceId)?.browser_ai ?? null,
			account: others.find((r) => Object.keys(parseAccountRoutes(r.browser_ai)).length > 0)?.browser_ai ?? null,
			explicit,
		});
	}

	const { error } = await supabase
		.from("device_ai_preferences")
		.upsert(
			{
				user_id: userId,
				device_id: deviceId,
				task_model_preferences: taskModelPreferences,
				// Absent means "unchanged": an old client that only sends the task map
				// must not wipe the preference a newer tab saved.
				...(stored ? { browser_ai: stored } : {}),
				updated_at: new Date().toISOString(),
			},
			{ onConflict: "user_id,device_id" },
		);

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	if (Object.keys(explicit).length > 0) {
		// Not a touch of updated_at: the newest row stays the device last used.
		for (const row of others) {
			const next = withAccountRoutes(row.browser_ai, explicit);
			if (!next) continue;
			await supabase
				.from("device_ai_preferences")
				.update({ browser_ai: next })
				.eq("user_id", userId)
				.eq("device_id", row.device_id);
		}
	}

	return Response.json({ ok: true, browserAi: stored });
}
