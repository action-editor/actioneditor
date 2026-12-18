import type { AppRequest } from "@/src/web/http";
import { Qwen9ChatUnavailableError, completeQwen9Chat } from "@/lib/fleet/qwen9-chat-run";
import {
	heuristicImageTemplatePlan,
	parseImageTemplatePlan,
} from "@/lib/image/to-template/classify";
import {
	IMAGE_TEMPLATE_SYSTEM_PROMPT,
	imageTemplateUserPrompt,
} from "@/lib/image/to-template/prompt";
import { getSessionUserForRequest } from "@/lib/auth/session";

/**
 * POST /api/editor/image-to-template
 * Body: { ocrText, askAnswer }. Names merge slots from a vision transcript.
 * The 9B does not see the picture. A missing planner falls back to a guess.
 */
export async function POST(request: AppRequest) {
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;

	let body: { ocrText?: unknown; askAnswer?: unknown };
	try {
		body = (await request.json()) as { ocrText?: unknown; askAnswer?: unknown };
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const ocrText = typeof body.ocrText === "string" ? body.ocrText : "";
	const askAnswer = typeof body.askAnswer === "string" ? body.askAnswer : "";
	const guessed = heuristicImageTemplatePlan({ ocrText, askAnswer });

	try {
		const completed = await completeQwen9Chat({
			userId: auth.internalUserId,
			messages: [
				{ role: "system", content: IMAGE_TEMPLATE_SYSTEM_PROMPT },
				{ role: "user", content: imageTemplateUserPrompt({ ocrText, askAnswer }) },
			],
		});
		const plan = parseImageTemplatePlan(completed.text) ?? guessed;
		return Response.json({
			ok: true,
			source: plan === guessed ? "heuristic" : "model",
			plan,
		});
	} catch (err) {
		if (!(err instanceof Qwen9ChatUnavailableError)) {
			console.warn("[image-to-template] planner failed:", err);
		}
		return Response.json({ ok: true, source: "heuristic", plan: guessed });
	}
}
