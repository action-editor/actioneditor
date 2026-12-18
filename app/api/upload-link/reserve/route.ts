import type { AppRequest } from "@/src/web/http";
import { FULL_STORAGE_HINT } from "@/lib/storage/account";
import { ownStoreFor } from "@/lib/storage/account/connection-store";
import { verifyUploadToken } from "@/lib/upload/auth";
import { assertStorageRoom, StorageFullError } from "@/lib/storage/usage";
import {
	getUploadLinkStatus,
	publicLinkStatus,
	releaseUploadPart,
	reserveMessage,
	reserveUploadPart,
} from "@/lib/upload/link-ledger";

/**
 * POST /api/upload-link/reserve
 *
 * The gate in front of a hosted upload link's bytes. The page asks for one part
 * at a time; we charge that part against the link's signed budget FIRST and only
 * then say where the bytes go. Reserving before the upload (rather than
 * measuring after) is what makes the caps real when the bytes go browser-direct
 * to storage and never pass through a function.
 *
 * Body: { token, sessionId, bytes, newFile, name? }
 *   → { ok: true, target, filesRemaining, bytesRemaining }
 *   → { ok: false, reason, message }  (over budget / wrong session / expired)
 *
 * `target` never carries a credential: `{ storage: "own" }` (the person's own
 * upload folder) or `{ storage: "account" }` (their My Files, in the
 * account's order: HighLevel, else a folder of their own), and the page asks
 * /api/upload-link/part-target for each part's address. A HighLevel location
 * token is never answered: whoever holds an upload link is an outside guest,
 * and a location token is location-wide (in the shared location it reads,
 * replaces and deletes every account's files, and carries every other scope
 * the HighLevel app holds). The address is our relay instead
 * (integrations/highlevel/upload-relay.ts), whose ticket grants one file into
 * the owner's folder; the relay streams, so a part of up to 480 MB goes
 * through. People's files are never kept in this install's Supabase.
 */
export async function POST(request: AppRequest) {
	let body: {
		token?: string;
		sessionId?: string;
		bytes?: number;
		newFile?: boolean;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}

	const claims = verifyUploadToken(body.token);
	if (!claims) {
		return Response.json({ error: "invalid_upload_token" }, { status: 401 });
	}
	const sessionId = (body.sessionId ?? "").trim();
	if (!sessionId) {
		return Response.json({ error: "sessionId is required" }, { status: 400 });
	}
	const bytes = Number(body.bytes);
	if (!Number.isFinite(bytes) || bytes < 0) {
		return Response.json({ error: "bytes must be a number" }, { status: 400 });
	}
	// A part larger than the whole link's allowance can be refused before we
	// touch the ledger, with the clearer of the two messages.
	if (bytes > claims.maxTotalBytes) {
		return Response.json(
			{
				ok: false,
				reason: "byte_limit",
				message: reserveMessage("byte_limit"),
			},
			{ status: 200 },
		);
	}

	const reservation = await reserveUploadPart(claims, {
		sessionId,
		bytes,
		newFile: body.newFile !== false,
	});
	if (!reservation.allowed) {
		return Response.json(
			{
				ok: false,
				reason: reservation.reason,
				message: reserveMessage(reservation.reason),
				filesRemaining: reservation.filesRemaining,
				bytesRemaining: reservation.bytesRemaining,
			},
			{ status: 200 },
		);
	}

	// Where the person's uploads go (Settings): a folder in their own storage
	// when they chose one. Each part then gets its own address from
	// /api/upload-link/part-target. Their storage is not counted, so no room
	// check; a destination that cannot be used now falls through to account
	// storage, as every other upload does.
	const own = await ownStoreFor(claims.userId, "input");
	if (own.store?.offerUpload) {
		return Response.json({
			ok: true,
			target: { storage: "own", label: own.label ?? null },
			filesRemaining: reservation.filesRemaining,
			bytesRemaining: reservation.bytesRemaining,
		});
	}

	// Account storage (My Files): counted toward the account's storage cap.
	try {
		await assertStorageRoom({
			userId: claims.userId,
			destination: "shared_ghl",
			where: "upload-link/reserve",
			sizeBytes: bytes,
		});
	} catch (err) {
		if (!(err instanceof StorageFullError)) throw err;
		// Full: their outputs folder (not counted) takes it when they chose one;
		// part-target then gives each part an address there.
		const out = await ownStoreFor(claims.userId, "output");
		if (out.store?.offerUpload) {
			return Response.json({
				ok: true,
				target: { storage: "own", label: out.label ?? null },
				filesRemaining: reservation.filesRemaining,
				bytesRemaining: reservation.bytesRemaining,
			});
		}
		await releaseUploadPart(claims, { bytes, newFile: body.newFile !== false });
		return Response.json(
			{ ok: false, reason: "storage_full", message: `${err.message} ${FULL_STORAGE_HINT}` },
			{ status: 200 },
		);
	}

	return Response.json({
		ok: true,
		target: { storage: "account" },
		filesRemaining: reservation.filesRemaining,
		bytesRemaining: reservation.bytesRemaining,
	});
}

/**
 * GET /api/upload-link/reserve?token=...
 *
 * Remaining budget for the link, so the page can show what it may still upload
 * (and refuse an over-size file before starting).
 */
export async function GET(request: AppRequest) {
	const claims = verifyUploadToken(request.nextUrl.searchParams.get("token"));
	if (!claims) {
		return Response.json({ error: "invalid_upload_token" }, { status: 401 });
	}
	const status = publicLinkStatus(await getUploadLinkStatus(claims));
	if (!status) {
		return Response.json({ error: "unknown_link" }, { status: 404 });
	}
	// Never the bound session id: anyone holding the link can call this, and
	// with that id a second browser could upload as the first.
	return Response.json({
		...status,
		pipelineId: claims.pipelineId ?? null,
		projectId: claims.projectId ?? null,
	});
}
