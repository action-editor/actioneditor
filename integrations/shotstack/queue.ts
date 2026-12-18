import { siteRenderRoute } from "@/lib/site/plugin-cloud-render-server";
import { TemplateNeedsPluginError } from "@/lib/template/requires";
import type { SupabaseClient } from "@supabase/supabase-js";
import { renderShotStack, shotstackApiKey } from "./render";

export type QueueShotStackInput = {
	/** Whose render this is. */
	userId: string;
	edit: Record<string, unknown>;
	duration_seconds: number;
	env?: "stage" | "v1";
	use_own_key?: boolean;
};

export type QueueShotStackSuccess = {
	ok: true;
	id: string;
	status: string;
	url?: string;
};

export type QueueShotStackFailure = {
	ok: false;
	status: number;
	error: string;
	/** Stable error code for client branching (e.g. `project_cap_full`). */
	code?: "bad_request" | "render_failed" | "cloud_render_agentcash" | "TEMPLATE_NEEDS_PLUGIN";
};

export type QueueShotStackResult = QueueShotStackSuccess | QueueShotStackFailure;

export async function queueShotStackRender(supabase: SupabaseClient, input: QueueShotStackInput): Promise<QueueShotStackResult> {
	const { userId, edit, duration_seconds, env = "v1", use_own_key = false } = input;

	if (!edit || typeof edit !== "object") {
		return { ok: false, status: 400, error: "edit is required", code: "bad_request" };
	}
	if (typeof duration_seconds !== "number" || duration_seconds <= 0) {
		return {
			ok: false,
			status: 400,
			error: "duration_seconds must be a positive number",
			code: "bad_request",
		};
	}

	if (env !== "stage") {
		return {
			ok: false,
			status: 403,
			error:
				"Production ShotStack is sold via the Agent API at $0.10/min (x402). Export in the browser, or POST /api/agent/shotstack/render.",
			code: "cloud_render_agentcash",
		};
	}

	// A template that needs a plugin never goes to ShotStack (`renderRoute`,
	// lib/site/plugin-cloud-render.ts). Asked here first, so the answer names the plugin or the
	// site's setting whether or not a key is set; `renderShotStack` asks again.
	const route = siteRenderRoute(edit, { target: "shotstack", cloudEditorPath: false });
	if (route.to === "refuse") return { ok: false, status: route.status, error: route.message, code: route.code };

	let apiKey: string | null = null;
	if (use_own_key) {
		const { data: userRow } = await supabase.from("users").select("shotstack_api_key_encrypted").eq("id", userId).single();
		apiKey = userRow?.shotstack_api_key_encrypted ?? null;
	}
	if (!apiKey) {
		apiKey = shotstackApiKey(env);
	}
	if (!apiKey) {
		return { ok: false, status: 503, error: "ShotStack not configured" };
	}

	let result: Awaited<ReturnType<typeof renderShotStack>>;
	try {
		result = await renderShotStack({ edit, env, apiKey });
	} catch (e) {
		if (e instanceof TemplateNeedsPluginError) {
			return { ok: false, status: e.status, error: e.message, code: e.code };
		}
		const msg = e instanceof Error ? e.message : "ShotStack render failed";
		return { ok: false, status: 500, error: msg, code: "render_failed" };
	}

	if (!result) {
		return { ok: false, status: 500, error: "ShotStack render failed", code: "render_failed" };
	}

	// Staging renders are free: nothing is charged.
	const { error: renderError } = await supabase.from("shotstack_renders").insert({
		user_id: userId,
		shotstack_render_id: result.id,
		request_json: edit,
		status: result.status,
		credits_used: 0,
		env,
	});
	if (renderError) {
		console.error("[shotstack] shotstack_renders insert failed:", renderError);
	}

	return {
		ok: true,
		id: result.id,
		status: result.status,
		url: result.url,
	};
}
