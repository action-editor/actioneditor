import type { AppRequest } from "@/src/web/http";
import { DEV_SITE_KEY_TTL_MS, mintDevSiteKey, newDevSiteKeyId } from "@/lib/dev-site/key";
import { siteOwnerForRequest } from "@/lib/site/owner";
import { refreshSiteSettings, SiteSettingError, saveSiteSettings, siteSettings } from "@/lib/site/settings";

/**
 * POST /api/site/dev-key — the site's owner makes a local development key
 * (lib/dev-site/key.ts). Answers { key, expiresAt } once: the site keeps only
 * the key's id, and the key made before stops working.
 *
 * DELETE — ends the current key without making another.
 */
export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	await refreshSiteSettings({ force: true });
	if (!siteSettings().localDevelopment) {
		return Response.json({ error: "Switch local development on and save first." }, { status: 409 });
	}
	const secret = process.env.GHL_SHARED_SECRET;
	if (!secret) return Response.json({ error: "This site has no session secret (GHL_SHARED_SECRET)." }, { status: 503 });
	const keyId = newDevSiteKeyId();
	const expiresAt = Date.now() + DEV_SITE_KEY_TTL_MS;
	try {
		await saveSiteSettings({ localDevelopmentKeyId: keyId }, { userId: owner.userId });
	} catch (err) {
		if (err instanceof SiteSettingError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}
	return Response.json(
		{ key: mintDevSiteKey({ secret, keyId, expiresAt }), expiresAt: new Date(expiresAt).toISOString() },
		{ headers: { "cache-control": "no-store" } },
	);
}

export async function DELETE(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	try {
		await saveSiteSettings({ localDevelopmentKeyId: null }, { userId: owner.userId });
	} catch (err) {
		if (err instanceof SiteSettingError) return Response.json({ error: err.message }, { status: err.status });
		throw err;
	}
	return Response.json({ ok: true });
}
