import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";
import { listVideoPromptHistory, type RecordVideoPromptInput, recordVideoPrompt } from "@/lib/video/prompt-history";

/**
 * The video window's Prompts list (lib/video/prompt-history.ts).
 * GET: the list. POST: a clip made on the person's own compute, which our job table never sees.
 */
export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		return Response.json({ history: await listVideoPromptHistory(getServiceSupabase(), userId) });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Failed to load prompts" }, { status: 500 });
	}
}

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	try {
		const saved = await recordVideoPrompt(getServiceSupabase(), userId, body as RecordVideoPromptInput);
		if (!saved) return Response.json({ error: "A prompt is needed." }, { status: 400 });
		return Response.json({ ok: true });
	} catch (e) {
		return Response.json({ error: e instanceof Error ? e.message : "Failed to save the prompt" }, { status: 500 });
	}
}
