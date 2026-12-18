import type { AppRequest } from "@/src/web/http";
import {
	appendPlaylistItems,
	bumpSkip,
	createPlaylist,
	deletePlaylist,
	getPlaylistForUser,
	listPlaylistItems,
	listPlaylists,
	removePlaylistItemsById,
	reorderPlaylistItemIds,
	replacePlaylistItems,
	forkPlaylistGroup,
	convertPlaylistItem,
	renamePlaylistItem,
	patchPlaylistItem,
	resolvePlaySlots,
	syncLivestreamClock,
	updatePlaylistMeta,
} from "@/lib/livestream/playlists";
import { sessionMayMintLinks } from "@/lib/auth/link-session";
import { SESSION_COOKIE } from "@/lib/ghl/sso";
import { livestreamHttpContext } from "@/lib/livestream/http-ctx";
import { livestreamPollMs } from "@/lib/livestream/settings";
import { mintObsPlayerUrl } from "@/lib/livestream/obs-player-auth";
import { McpToolError } from "@/lib/mcp/types";

function appBase(req: AppRequest): string {
	return (
		process.env.PUBLIC_APP_URL ||
		process.env.PUBLIC_SITE_URL ||
		req.nextUrl.origin
	);
}

function fail(e: unknown) {
	if (e instanceof McpToolError) {
		return Response.json({ error: e.message }, { status: e.status });
	}
	const message = e instanceof Error ? e.message : "failed";
	return Response.json({ error: message }, { status: 500 });
}

export async function GET(request: AppRequest) {
	const id = request.nextUrl.searchParams.get("id");
	const ctx = await livestreamHttpContext();
	if (!ctx) return Response.json({ error: "Unauthorized" }, { status: 401 });
	try {
		if (id) {
			let pl = await getPlaylistForUser(ctx, id);
			pl = await syncLivestreamClock(ctx, pl);
			const wantItems = request.nextUrl.searchParams.get("items") === "1";
			const previewItemId = request.nextUrl.searchParams.get("previewItemId");
			const items =
				wantItems || previewItemId
					? await listPlaylistItems(ctx, id, { previewItemId })
					: undefined;
			const slots = pl.parsed.enabled ? await resolvePlaySlots(ctx, pl) : [];
			return Response.json({
				playlist: {
					id: pl.id,
					name: pl.name,
					settings: pl.parsed,
					playhead: pl.playhead,
					...(items ? { items } : {}),
				},
				slots,
				pollMs: livestreamPollMs(pl.parsed.enabled),
			});
		}
		// The caller's own playlists (listPlaylists is scoped by user_id).
		const playlists = await listPlaylists(ctx);
		return Response.json({ playlists });
	} catch (e) {
		return fail(e);
	}
}

export async function POST(request: AppRequest) {
	const ctx = await livestreamHttpContext();
	if (!ctx) return Response.json({ error: "Unauthorized" }, { status: 401 });
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	try {
		const name =
			typeof body.name === "string" && body.name.trim()
				? body.name.trim()
				: "New Livestream";
		const id = await createPlaylist(ctx, name);
		const pl = await getPlaylistForUser(ctx, id);
		return Response.json(
			{
				playlist: {
					id: pl.id,
					name: pl.name,
					settings: pl.parsed,
					playhead: pl.playhead,
				},
			},
			{ status: 201 },
		);
	} catch (e) {
		return fail(e);
	}
}

export async function PATCH(request: AppRequest) {
	let body: Record<string, unknown>;
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const id = typeof body.id === "string" ? body.id : "";
	const ctx = await livestreamHttpContext();
	if (!ctx) return Response.json({ error: "Unauthorized" }, { status: 401 });
	if (!id) return Response.json({ error: "id required" }, { status: 400 });
	// An OBS link opens a session of its own: only the person's own full sign-in makes one,
	// never a short session a link opened or a worker box's (it would outlive the cookie).
	if (body.mintObs === true && !sessionMayMintLinks(request.cookies.get(SESSION_COOKIE)?.value)) {
		return Response.json({ error: "Forbidden" }, { status: 403 });
	}
	try {
		const op = typeof body.op === "string" ? body.op : "update";
		if (op === "add" && Array.isArray(body.items)) {
			await appendPlaylistItems(ctx, id, body.items);
		} else if (op === "remove" && Array.isArray(body.itemIds)) {
			await removePlaylistItemsById(
				ctx,
				id,
				body.itemIds.map((x) => String(x)),
			);
		} else if (op === "reorder" && Array.isArray(body.itemIds)) {
			await reorderPlaylistItemIds(
				ctx,
				id,
				body.itemIds.map((x) => String(x)),
			);
		} else if (op === "set" && Array.isArray(body.items)) {
			await replacePlaylistItems(ctx, id, body.items);
		} else if (op === "skip") {
			await bumpSkip(ctx, id, { skip: true });
		} else if (op === "ended") {
			await bumpSkip(ctx, id, { ended: true });
		} else if (op === "fork" && typeof body.itemId === "string") {
			await forkPlaylistGroup(ctx, id, body.itemId);
		} else if (op === "convert" && typeof body.itemId === "string") {
			await convertPlaylistItem(ctx, id, body.itemId);
		} else if (op === "restart") {
			await updatePlaylistMeta(ctx, id, { restart: true });
		} else if (op === "rename" && typeof body.itemId === "string") {
			if (typeof body.name === "string") {
				await renamePlaylistItem(ctx, id, body.itemId, body.name);
			}
			if (typeof body.durationSec === "number") {
				await patchPlaylistItem(ctx, id, body.itemId, {
					durationSec: body.durationSec,
				});
			}
		} else {
			await updatePlaylistMeta(ctx, id, {
				name: typeof body.name === "string" ? body.name : undefined,
				canvasRatio:
					typeof body.canvasRatio === "string" ? body.canvasRatio : undefined,
				canvasWidth:
					body.canvasWidth === null
						? null
						: typeof body.canvasWidth === "number"
							? body.canvasWidth
							: undefined,
				canvasHeight:
					body.canvasHeight === null
						? null
						: typeof body.canvasHeight === "number"
							? body.canvasHeight
							: undefined,
				loop: typeof body.loop === "boolean" ? body.loop : undefined,
				enabled: typeof body.enabled === "boolean" ? body.enabled : undefined,
				restartEveryHours:
					body.restartEveryHours === null
						? null
						: typeof body.restartEveryHours === "number"
							? body.restartEveryHours
							: undefined,
				idleImageUrl:
					body.idleImageUrl === null
						? null
						: typeof body.idleImageUrl === "string"
							? body.idleImageUrl
							: undefined,
				idleImageName:
					body.idleImageName === null
						? null
						: typeof body.idleImageName === "string"
							? body.idleImageName
							: undefined,
				endItem:
					body.endItem === null
						? null
						: body.endItem && typeof body.endItem === "object"
							? (body.endItem as never)
							: undefined,
			});
			if (Array.isArray(body.items)) {
				await replacePlaylistItems(ctx, id, body.items);
			}
		}
		const pl = await getPlaylistForUser(ctx, id);
		const items = await listPlaylistItems(ctx, id);
		let obsUrl: string | null = null;
		if (body.mintObs === true) {
			obsUrl = mintObsPlayerUrl({
				appBaseUrl: appBase(request),
				userId: ctx.userId,
				playlistId: id,
			}).url;
		}
		return Response.json({
			playlist: {
				id: pl.id,
				name: pl.name,
				settings: pl.parsed,
				playhead: pl.playhead,
				items,
			},
			obsUrl,
		});
	} catch (e) {
		return fail(e);
	}
}

export async function DELETE(request: AppRequest) {
	const id = request.nextUrl.searchParams.get("id");
	const ctx = await livestreamHttpContext();
	if (!ctx) return Response.json({ error: "Unauthorized" }, { status: 401 });
	if (!id) return Response.json({ error: "id required" }, { status: 400 });
	try {
		await deletePlaylist(ctx, id);
		return Response.json({ ok: true });
	} catch (e) {
		return fail(e);
	}
}
