import type { AppRequest } from "@/src/web/http";
import {
	bumpSkip,
	getPlaylistForUser,
	resolvePlaySlots,
	syncLivestreamClock,
} from "@/lib/livestream/playlists";
import {
	livestreamPollMs,
	nextRestartAtMs,
	playlistCanvasPixels,
} from "@/lib/livestream/settings";
import { maybeRefreshObsToken, obsContextFromToken } from "@/lib/livestream/obs-ctx";
import { McpToolError } from "@/lib/mcp/types";

function tokenOf(request: AppRequest): string | null {
	const q = request.nextUrl.searchParams.get("ot");
	if (q) return q;
	const auth = request.headers.get("authorization") ?? "";
	const m = /^Bearer\s+(.+)$/i.exec(auth);
	return m?.[1] ?? null;
}

export async function GET(request: AppRequest) {
	const parsed = obsContextFromToken(tokenOf(request));
	if (!parsed) {
		return Response.json({ error: "invalid_obs_player_token" }, { status: 401 });
	}
	try {
		let pl = await getPlaylistForUser(parsed.ctx, parsed.claims.playlistId);
		pl = await syncLivestreamClock(parsed.ctx, pl);
		const refreshOt = maybeRefreshObsToken(parsed.claims);
		const canvas = playlistCanvasPixels(pl.parsed);
		const restartAt = nextRestartAtMs(pl.parsed);
		const body = {
			playlistId: pl.id,
			name: pl.name,
			enabled: pl.parsed.enabled,
			sessionEpoch: pl.parsed.sessionEpoch,
			restartEveryHours: pl.parsed.restartEveryHours,
			liveStartedAt: pl.parsed.liveStartedAt,
			nextRestartAt: restartAt ? new Date(restartAt).toISOString() : null,
			pollMs: livestreamPollMs(pl.parsed.enabled),
			idleImageUrl: pl.parsed.idleImageUrl,
			loop: pl.parsed.loop,
			canvasRatio: pl.parsed.canvasRatio,
			canvasWidth: canvas.width,
			canvasHeight: canvas.height,
			playhead: pl.playhead,
			slots: [] as Awaited<ReturnType<typeof resolvePlaySlots>>,
			refreshOt,
		};
		if (pl.parsed.enabled) {
			body.slots = await resolvePlaySlots(parsed.ctx, pl);
		}
		return Response.json(body);
	} catch (e) {
		if (e instanceof McpToolError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		return Response.json({ error: "failed" }, { status: 500 });
	}
}

export async function POST(request: AppRequest) {
	const parsed = obsContextFromToken(tokenOf(request));
	if (!parsed) {
		return Response.json({ error: "invalid_obs_player_token" }, { status: 401 });
	}
	let body: Record<string, unknown> = {};
	try {
		body = await request.json();
	} catch {
		body = {};
	}
	const op = typeof body.op === "string" ? body.op : "";
	try {
		if (op === "ended") {
			await bumpSkip(parsed.ctx, parsed.claims.playlistId, { ended: true });
		} else if (op === "skip") {
			await bumpSkip(parsed.ctx, parsed.claims.playlistId, { skip: true });
		} else if (op === "seek") {
			await bumpSkip(parsed.ctx, parsed.claims.playlistId, {
				slotIndex: typeof body.slotIndex === "number" ? body.slotIndex : undefined,
				timeSec: typeof body.timeSec === "number" ? body.timeSec : undefined,
			});
		} else {
			return Response.json({ error: "op must be ended, skip, or seek" }, { status: 400 });
		}
		const pl = await getPlaylistForUser(parsed.ctx, parsed.claims.playlistId);
		const slots = await resolvePlaySlots(parsed.ctx, pl);
		return Response.json({ ok: true, playhead: pl.playhead, slots });
	} catch (e) {
		if (e instanceof McpToolError) {
			return Response.json({ error: e.message }, { status: e.status });
		}
		return Response.json({ error: "failed" }, { status: 500 });
	}
}
