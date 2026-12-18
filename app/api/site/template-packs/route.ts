import type { AppRequest } from "@/src/web/http";
import { pluginSubmitterForRequest } from "@/lib/site/plugin-submitter";
import { siteRenderAnywhereCheck } from "@/lib/site/plugin-cloud-render-server";
import { refreshSiteSettings, siteSettings } from "@/lib/site/settings";
import { TEMPLATE_PACK_LIMITS } from "@/lib/template/packs";
import { forgetOfferedTemplatePacks } from "@/lib/template/sources/pack";
import { offeredTemplatePacks, packRequirements, submitTemplatePack, TemplatePackError } from "@/lib/template/sources/pack-store";

export const maxDuration = 60;

/**
 * Template packs on this site (lib/template/packs.ts, which has the format
 * and what must be kept in step with it).
 *
 * GET — { packs }: the packs offered here (of each its newest approved
 *   version), one line per template, without the edits. For signed-in people:
 *   the templates themselves are taken through the `pack` template source.
 * POST { pack, note? } — send a pack (the pack as a JSON object, or its file's
 *   text). Who may is the site's `pluginSubmissions` setting, but always with
 *   an account; the owner always may. The pack is checked, then
 *   { id, name, version, review, templates, requires }: "submitted" waits for
 *   the owner, "approved" (the owner's own) is offered now. A pack that does
 *   not pass is a 400 with `problems`, one line each. Where the owner asks
 *   that every clip render anywhere, a pack with a clip whose plugin is not
 *   approved for cloud render is a 422.
 */
export async function GET(request: AppRequest) {
	const who = await pluginSubmitterForRequest(request);
	if (!who.userId) return Response.json({ error: "Sign in to see this site's template packs." }, { status: 401 });
	try {
		const packs = await offeredTemplatePacks();
		return Response.json({
			packs: packs.map((pack) => ({
				id: pack.id,
				name: pack.name,
				author: pack.author,
				version: pack.version,
				requires: packRequirements(pack),
				templates: pack.templates.map((t) => ({ id: t.id, name: t.name, thumbnail: t.thumbnail, ratios: t.ratios, outputType: t.outputType, variables: t.variables, requires: t.requires })),
			})),
		});
	} catch (err) {
		console.error("[site/template-packs]", err instanceof Error ? err.message : err);
		return Response.json({ error: "The template packs could not be read." }, { status: 503 });
	}
}

export async function POST(request: AppRequest) {
	// Refused before the body is read: nobody without an account sends 5 MB here.
	const who = await pluginSubmitterForRequest(request);
	if (!who.userId) return Response.json({ error: "Sign in to this site to send a template pack." }, { status: 401 });
	// The pack may be 5 MB; the envelope around it is small.
	const limit = TEMPLATE_PACK_LIMITS.maxBytes + 64 * 1024;
	if (Number(request.headers.get("content-length") ?? 0) > limit) return Response.json({ error: "The pack is larger than 5 MB." }, { status: 413 });
	const text = await request.text().catch(() => "");
	if (text.length > limit) return Response.json({ error: "The pack is larger than 5 MB." }, { status: 413 });
	let body: { pack?: unknown; note?: unknown } | null = null;
	try {
		body = JSON.parse(text) as { pack?: unknown; note?: unknown } | null;
	} catch {
		/* answered below */
	}
	if (!body || typeof body !== "object" || Array.isArray(body) || body.pack == null) return Response.json({ error: "Send { pack }." }, { status: 400 });
	await refreshSiteSettings();
	try {
		// Where the owner asks that every clip render anywhere, a pack with a clip whose plugin is not
		// approved for cloud render is not taken into the catalog (lib/site/plugin-cloud-render.ts).
		const result = await submitTemplatePack(siteSettings().pluginSubmissions, who, body.pack, typeof body.note === "string" ? body.note : "", undefined, (requires) => siteRenderAnywhereCheck(requires)?.message ?? null);
		if (result.review === "approved") forgetOfferedTemplatePacks();
		return Response.json(result);
	} catch (err) {
		if (err instanceof TemplatePackError) {
			return Response.json({ error: err.message, ...(err.problems.length ? { problems: err.problems } : {}) }, { status: err.status });
		}
		console.error("[site/template-packs]", err instanceof Error ? err.message : err);
		return Response.json({ error: "The pack could not be sent. Try again." }, { status: 503 });
	}
}
