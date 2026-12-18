import type { AppRequest } from "@/src/web/http";
import { getCookieUserId } from "@/lib/auth/user-cookie";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * The account's light/dark choice and text size (`users.theme_mode`,
 * `users.text_size`), read and written by the theme store when this browser
 * is set to "Save to my account"
 * (packages/actioneditor-editor/stores/theme-store.ts).
 *
 * GET answers `{ signedIn: false }` with no database read for a guest, so the
 * store can call it on every page. PUT `{ mode?: "light" | "dark", textSize?:
 * "normal" | "large" | "larger" }` saves whichever is given.
 */

type ThemeMode = "light" | "dark";
type TextSize = "normal" | "large" | "larger";

function isThemeMode(value: unknown): value is ThemeMode {
	return value === "light" || value === "dark";
}

function isTextSize(value: unknown): value is TextSize {
	return value === "normal" || value === "large" || value === "larger";
}

export async function GET() {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ signedIn: false, mode: null, textSize: null });
	const { data, error } = await getServiceSupabase()
		.from("users")
		.select("theme_mode, text_size")
		.eq("id", userId)
		.maybeSingle();
	if (error) return Response.json({ error: error.message }, { status: 500 });
	const row = data as { theme_mode?: unknown; text_size?: unknown } | null;
	return Response.json({
		signedIn: true,
		mode: isThemeMode(row?.theme_mode) ? row.theme_mode : null,
		textSize: isTextSize(row?.text_size) ? row.text_size : null,
	});
}

export async function PUT(request: AppRequest) {
	const userId = await getCookieUserId();
	if (!userId) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: { mode?: unknown; textSize?: unknown };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const update: { theme_mode?: ThemeMode; text_size?: TextSize } = {};
	if (body.mode !== undefined) {
		if (!isThemeMode(body.mode)) {
			return Response.json({ error: 'mode must be "light" or "dark"' }, { status: 400 });
		}
		update.theme_mode = body.mode;
	}
	if (body.textSize !== undefined) {
		if (!isTextSize(body.textSize)) {
			return Response.json({ error: 'textSize must be "normal", "large" or "larger"' }, { status: 400 });
		}
		update.text_size = body.textSize;
	}
	if (!update.theme_mode && !update.text_size) {
		return Response.json({ error: "Nothing to save" }, { status: 400 });
	}
	const { error } = await getServiceSupabase().from("users").update(update).eq("id", userId);
	if (error) return Response.json({ error: error.message }, { status: 500 });
	return Response.json({ signedIn: true, mode: update.theme_mode ?? null, textSize: update.text_size ?? null });
}
