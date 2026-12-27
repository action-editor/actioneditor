import type { AppRequest } from "@/src/web/http";
import { listFolderThroughIndex, locationFolderScope } from "../../folder-index";
import { listGhlFolderChildren } from "../../media-list";
import { fromRecorderLink, resolveRecorderRequestUser } from "@/lib/recorder/request-user";
import { getServiceSupabase } from "@/lib/supabase/service";

/**
 * GET /api/ghl/media/browse
 *
 * Browse files in a HighLevel location's Media Library.
 *
 * Query params:
 *   - location_id — the GHL location ID (required)
 *   - offset (default: 0)
 *   - limit (default: 100)
 *   - parent_id — folder ID to browse into (optional)
 *   - query — search text (optional)
 *   - type — "file" or "folder" filter (optional; always "folder" for a
 *     recorder link, which picks a folder and is not shown the files)
 *   - refresh=1 — ask HighLevel now, whatever our index says
 *
 * A folder is answered from our own index while its last listing can be
 * trusted (integrations/highlevel/folder-index.ts); a search (`query`) always asks HighLevel.
 *
 * HighLevel requires `type` on GET /medias/files — omitting it returns 422
 * ("type must be a string"). Folders and files are fetched separately and
 * every page is walked so a location is not capped at the first hundred.
 */
export async function GET(request: AppRequest) {
	const userId = await resolveRecorderRequestUser(request);
	if (!userId) {
		return Response.json({ error: "Unauthorized" }, { status: 401 });
	}

	const { searchParams } = request.nextUrl;
	const locationId = searchParams.get("location_id");
	if (!locationId) {
		return Response.json({ error: "location_id is required" }, { status: 400 });
	}

	const offset = Math.max(Number(searchParams.get("offset")) || 0, 0);
	const limit = Math.min(
		Math.max(Number(searchParams.get("limit")) || 100, 1),
		500,
	);
	const parentId = searchParams.get("parent_id") || "";
	const query = searchParams.get("query") || "";
	const type = fromRecorderLink(request) ? "folder" : searchParams.get("type") || "";

	const supabase = getServiceSupabase();

	// Verify the user has access to this location
	const { data: access } = await supabase
		.from("ghl_connection_users")
		.select("connection_id")
		.eq("user_id", userId);

	const connIds = (access ?? []).map((a) => a.connection_id);
	if (connIds.length === 0) {
		return Response.json(
			{ error: "No GHL connections found" },
			{ status: 404 },
		);
	}

	const { data: loc } = await supabase
		.from("ghl_locations")
		.select("id, location_id")
		.eq("location_id", locationId)
		.in("connection_id", connIds)
		.eq("is_active", true)
		.limit(1)
		.maybeSingle();

	if (!loc) {
		return Response.json(
			{ error: "Location not found or not accessible" },
			{ status: 404 },
		);
	}

	const { getValidLocationToken } = await import("@/lib/ghl");
	const token = await getValidLocationToken(loc.id);

	try {
		const listed = query
			? {
					...(await listGhlFolderChildren({ token, locationId, parentId, query })),
					fromIndex: false,
					asOf: null as number | null,
					stale: undefined as string | undefined,
				}
			: await listFolderThroughIndex({
					supabase,
					scope: locationFolderScope(locationId),
					token,
					folderId: parentId,
					fresh: searchParams.get("refresh") === "1",
				});

		if (listed.error && listed.items.length === 0) {
			console.error(
				"[ghl-media-browse] GHL API error:",
				listed.error,
				"parentId:",
				parentId || "(root)",
			);
			return Response.json({ error: listed.error }, { status: 502 });
		}

		if (listed.error) {
			console.warn(
				`[ghl-media-browse] Partial GHL failure:`,
				listed.error,
				"parentId:",
				parentId || "(root)",
			);
		}

		const filtered =
			type === "folder" || type === "file"
				? listed.items.filter((it) => it.type === type)
				: listed.items;
		const page = filtered.slice(offset, offset + limit);

		return Response.json({
			items: page,
			total: filtered.length,
			offset,
			limit,
			has_more: offset + page.length < filtered.length,
			location_id: locationId,
			from_index: listed.fromIndex,
			...(listed.asOf != null ? { as_of: new Date(listed.asOf).toISOString() } : {}),
			...(listed.stale ? { _stale: listed.stale } : {}),
			...(listed.error ? { _error: listed.error } : {}),
		});
	} catch (err) {
		console.error("[ghl-media-browse] Error:", err);
		return Response.json(
			{ error: err instanceof Error ? err.message : "Browse failed" },
			{ status: 500 },
		);
	}
}
