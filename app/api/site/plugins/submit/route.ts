import type { AppRequest } from "@/src/web/http";
import { finishSubmission, PluginSubmissionError, startSubmission } from "@/lib/site/plugin-review-server";
import { pluginSubmitterForRequest } from "@/lib/site/plugin-submitter";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";

export const maxDuration = 120;

/**
 * Send a plugin to this site's directory.
 * Who may is the site's `pluginSubmissions` setting; the owner always may.
 *
 * POST { step: "start", size } — { path, uploadUrl }: PUT the .aeplugin there.
 * POST { step: "finish", path, note? } — the file is checked as the desktop
 *   app checks it, then { id, name, version, review }: "submitted" waits for
 *   the owner, "approved" (the owner's own) is in the directory now.
 */
export async function POST(request: AppRequest) {
	const body = (await request.json().catch(() => null)) as { step?: unknown; size?: unknown; path?: unknown; note?: unknown } | null;
	if (!body || typeof body !== "object") return Response.json({ error: "Send a JSON object." }, { status: 400 });
	await refreshSiteSettings();
	const mode = siteSettings().pluginSubmissions;
	const who = await pluginSubmitterForRequest(request);
	try {
		if (body.step === "start") return Response.json(await startSubmission(mode, who, Number(body.size)));
		if (body.step === "finish" && typeof body.path === "string") {
			return Response.json(await finishSubmission(mode, who, body.path, typeof body.note === "string" ? body.note : ""));
		}
		return Response.json({ error: "Unknown step." }, { status: 400 });
	} catch (err) {
		if (err instanceof PluginSubmissionError) return Response.json({ error: err.message }, { status: err.status });
		console.error("[site/plugins/submit]", err instanceof Error ? err.message : err);
		return Response.json({ error: "The plugin could not be sent. Try again." }, { status: 503 });
	}
}
