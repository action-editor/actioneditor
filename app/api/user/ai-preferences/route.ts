import type { AppRequest } from "@/src/web/http";
import { cookies } from "@/src/web/request";
import { readSessionCookie, SESSION_COOKIE } from "@/lib/ghl/sso";
import { currentModelId, DEFAULT_MODEL_ID } from "@/lib/llm/backends/model-catalog";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * User AI Preferences API
 *
 * Persists the user's LLM backend, model, and custom GGUF URL so their
 * choice is restored across tabs, sessions, and devices.
 *
 * GET  /api/user/ai-preferences → { backend, modelId, customGgufUrl, sttModelId }
 * PATCH /api/user/ai-preferences → update any subset of fields
 */

async function getInternalUser() {
	const cookieStore = await cookies();
	const raw = cookieStore.get(SESSION_COOKIE)?.value;
	return readSessionCookie(raw);
}

// ─── GET ─────────────────────────────────────────────────────────────────────

export async function GET() {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const supabase = getServiceSupabase();

	const { data, error } = await supabase
		.from("user_ai_preferences")
		.select("llm_backend, llm_model_id, llm_custom_gguf_url, stt_model_id")
		.eq("user_id", userId)
		.maybeSingle();

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	// Return defaults if no row exists yet
	return Response.json({
		backend: (data?.llm_backend as string) ?? "wllama",
		modelId: currentModelId((data?.llm_model_id as string) ?? DEFAULT_MODEL_ID),
		customGgufUrl: (data?.llm_custom_gguf_url as string) ?? null,
		sttModelId: (data?.stt_model_id as string) ?? "whisper-tiny-en",
	});
}

// ─── PATCH ───────────────────────────────────────────────────────────────────

export async function PATCH(request: AppRequest) {
	const userId = await getInternalUser();
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const body = await request.json();
	const { backend, modelId, customGgufUrl, sttModelId } = body;

	// Validate backend if provided
	if (backend && backend !== "wllama" && backend !== "webllm") {
		return Response.json(
			{ error: "backend must be 'wllama' or 'webllm'" },
			{ status: 400 },
		);
	}

	const supabase = getServiceSupabase();

	// Build update fields (only set provided values)
	const upsertData: Record<string, unknown> = {
		user_id: userId,
		updated_at: new Date().toISOString(),
	};

	if (typeof backend === "string") upsertData.llm_backend = backend;
	if (typeof modelId === "string") upsertData.llm_model_id = modelId;
	if (customGgufUrl !== undefined) upsertData.llm_custom_gguf_url = customGgufUrl ?? null;
	if (typeof sttModelId === "string") upsertData.stt_model_id = sttModelId;

	const { error } = await supabase
		.from("user_ai_preferences")
		.upsert(upsertData, { onConflict: "user_id" });

	if (error) {
		return Response.json({ error: error.message }, { status: 500 });
	}

	return Response.json({ ok: true });
}
