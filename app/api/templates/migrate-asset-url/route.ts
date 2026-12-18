import type { AppRequest } from "@/src/web/http";
import { getSessionUserForRequest } from "@/lib/auth/session";
import { isOwnSupabaseStorageUrl, urlNeedsMigration } from "@/lib/storage/urls";
import { ensureGhlUrlForTemplate } from "@/lib/my-files/upload";

/**
 * POST /api/templates/migrate-asset-url
 *
 * Given a list of URLs that may be Supabase, re-upload them
 * to GHL and return the permanent GHL URLs.
 *
 * Body: { urls: Array<{ url: string; filename?: string }> }
 * Returns: { results: Array<{ original: string; migrated: string; changed: boolean }> }
 */
export async function POST(request: AppRequest) {
	const auth = await getSessionUserForRequest(request);
	if (!auth.ok) return auth.response;

	let body: { urls: Array<{ url: string; filename?: string }> };
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	if (!Array.isArray(body.urls) || body.urls.length === 0) {
		return Response.json({ error: "urls array is required" }, { status: 400 });
	}

	// Cap batch size to prevent abuse
	const MAX_BATCH = 50;
	const urls = body.urls.slice(0, MAX_BATCH);

	const results = await Promise.all(
		urls.map(async ({ url, filename }) => {
			// Only this install's own storage is re-hosted; anything else comes back unchanged.
			if (typeof url !== "string" || !urlNeedsMigration(url) || !isOwnSupabaseStorageUrl(url)) {
				return { original: url, migrated: url, changed: false };
			}
			const migrated = await ensureGhlUrlForTemplate(
				auth.internalUserId,
				url,
				filename,
			);
			return {
				original: url,
				migrated,
				changed: migrated !== url,
			};
		}),
	);

	const migratedCount = results.filter((r) => r.changed).length;
	console.log(`[migrate-asset-url] Migrated ${migratedCount}/${results.length} URLs for user ${auth.internalUserId}`);

	return Response.json({ results });
}
