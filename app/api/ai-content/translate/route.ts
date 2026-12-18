import type { AppRequest } from "@/src/web/http";
import { hasFeature } from "@/lib/plan/entitlements-read";
import { detectScriptLang, kokoroVoiceLang } from "@/lib/speech/script-lang";
import { translateOnFleet } from "@/lib/translate/on-fleet";
import { getCookieUserId } from "@/lib/auth/user-cookie";

const CODES = new Set(["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]);

export async function POST(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });

	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const text =
		typeof body.text === "string" ? body.text.trim().slice(0, 8000) : "";
	if (!text)
		return Response.json({ error: "text is required" }, { status: 400 });

	const source =
		typeof body.source === "string" && CODES.has(body.source)
			? body.source
			: detectScriptLang(text);
	const target =
		typeof body.target === "string" && CODES.has(body.target)
			? body.target
			: kokoroVoiceLang(typeof body.voiceId === "string" ? body.voiceId : "");
	if (!source || !target) {
		return Response.json(
			{ error: "source and target are required" },
			{ status: 400 },
		);
	}
	if (source === target) {
		return Response.json({ text, source, target });
	}

	// A Free account translates in its own browser when that browser can
	// (the client says so; a phone cannot load the models): the boxes are for
	// accounts with cloud compute and for phones.
	if (body.tabCan === true && !(await hasFeature(userId, "cloud_compute"))) {
		return Response.json(
			{ error: "Translating in this browser.", where: "tab" },
			{ status: 409 },
		);
	}

	try {
		const translated = await translateOnFleet({ text, source, target, userId });
		return Response.json({ text: translated, source, target });
	} catch (e) {
		return Response.json(
			{ error: e instanceof Error ? e.message : "Translation failed" },
			{ status: 503 },
		);
	}
}
