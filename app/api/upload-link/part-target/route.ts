import type { AppRequest } from "@/src/web/http";
import { readGhlUploadReceipt } from "@/integrations/highlevel";
import { confirmAccountUpload, MyFilesError, offerAccountUpload } from "@/lib/storage/account";
import { ownStoreFor } from "@/lib/storage/account/connection-store";
import { recordStorageObject } from "@/lib/storage/object-ledger";
import { StorageQuotaError } from "@/lib/storage/quota";
import { StorageFullError } from "@/lib/storage/usage";
import { verifyUploadToken } from "@/lib/upload/auth";
import { isLinkSession, notLinkSessionResponse } from "@/lib/upload/link-ledger";

/**
 * POST /api/upload-link/part-target
 *
 * Where one file or part of an upload link goes, as `/api/upload-link/reserve`
 * chose, and (asked again with what landed) recording it in the link owner's
 * storage ledger. Never a credential: the page sends the bytes to an address
 * good for this one upload. People's files are never kept in this install's
 * Supabase.
 *
 * `storage: "account"`: the owner's My Files, in the account's order
 * (lib/storage/account: HighLevel through our relay, whose ticket names the
 * owner's folder; a folder of their own when HighLevel cannot keep it).
 * Answers { target: "ghl", upload_url } (POST the bytes there; its answer
 * carries a signed `receipt`) or { target: "put", upload_url, upload_method,
 * upload_headers, upload_form?, upload_ref } (lib/storage/direct-upload.ts).
 *
 * `storage: "own"`: the folder the owner chose for uploads in their own
 * storage, a `put` address there.
 *
 * Then, with `receipt` (HighLevel) or `confirm: upload_ref` (put), what landed
 * is recorded (kind `upload-link`) and answered as { fileId, url, name? }.
 *
 * Body: { token, sessionId, storage, filename, contentType, sizeBytes, receipt?, confirm? }
 */
export async function POST(request: AppRequest) {
	let body: {
		token?: string;
		sessionId?: string;
		filename?: string;
		contentType?: string;
		sizeBytes?: number;
		storage?: string;
		confirm?: string;
		receipt?: string;
	};
	try {
		body = await request.json();
	} catch {
		return Response.json({ error: "Invalid JSON" }, { status: 400 });
	}
	const claims = verifyUploadToken(body.token);
	if (!claims) return Response.json({ error: "This upload link has expired." }, { status: 401 });
	// An address is handed only to the browser the link is bound to (its
	// first reserve), never to whoever else holds the URL.
	if (!(await isLinkSession(claims, body.sessionId))) return notLinkSessionResponse();
	const sizeBytes = Number(body.sizeBytes) || 0;
	if (sizeBytes > claims.maxTotalBytes) {
		return Response.json({ error: "That file is larger than this link allows." }, { status: 413 });
	}
	const filename = (body.filename ?? "").trim();
	if (!filename) return Response.json({ error: "filename is required" }, { status: 400 });
	const contentType = body.contentType || "application/octet-stream";
	const projectId = claims.projectId ?? null;

	if (typeof body.receipt === "string" && body.receipt) return recordReceipt(claims.userId, projectId, body.receipt, filename, contentType);
	if (typeof body.confirm === "string" && body.confirm) return confirmPut(claims.userId, projectId, body.confirm, filename, contentType, sizeBytes);
	if (body.storage === "own") return ownStorage(claims.userId, filename, contentType, sizeBytes);
	if (body.storage === "account") return accountStorage(claims.userId, filename, contentType, sizeBytes);
	return Response.json({ error: "storage must be account or own" }, { status: 400 });
}

/** A HighLevel upload through our relay: its signed receipt is the only word taken for what was stored. */
async function recordReceipt(userId: string, projectId: string | null, raw: string, filename: string, contentType: string): Promise<Response> {
	const receipt = readGhlUploadReceipt(raw);
	if (!receipt || receipt.userId !== userId) {
		return Response.json({ error: "That file did not arrive in the link owner's files. Try again." }, { status: 409 });
	}
	await recordStorageObject({
		userId,
		provider: "ghl",
		url: receipt.url,
		ghlMediaId: receipt.mediaId,
		ghlLocationId: receipt.locationId,
		filename: receipt.name || filename,
		contentType,
		sizeBytes: receipt.sizeBytes || null,
		kind: "upload-link",
		projectId,
	});
	return Response.json({ fileId: receipt.mediaId, url: receipt.url, ...(receipt.name ? { name: receipt.name } : {}) });
}

/** A `put` address's upload: what the store says landed. */
async function confirmPut(
	userId: string,
	projectId: string | null,
	uploadRef: string,
	filename: string,
	contentType: string,
	sizeBytes: number,
): Promise<Response> {
	const stored = await confirmAccountUpload(userId, uploadRef);
	if (!stored) return Response.json({ error: "The file did not arrive in the link owner's storage. Try again." }, { status: 409 });
	await recordStorageObject({
		...stored.ledger,
		userId,
		url: stored.url,
		filename: stored.name ?? filename,
		contentType,
		sizeBytes: sizeBytes || null,
		kind: "upload-link",
		projectId,
	});
	return Response.json({ fileId: stored.fileId ?? stored.url, url: stored.url, ...(stored.name ? { name: stored.name } : {}) });
}

/** One file or part into the owner's My Files, in the account's order. */
async function accountStorage(userId: string, filename: string, contentType: string, sizeBytes: number): Promise<Response> {
	try {
		const { offer } = await offerAccountUpload(
			{ userId, pathPrefix: `${userId}/my-files`, area: "my-files", role: "input", where: "upload-link/part-target" },
			{ name: filename, contentType, sizeBytes },
			{ checkType: true },
		);
		if (offer.target === "ghl") return Response.json({ target: "ghl", upload_url: offer.upload_url });
		return Response.json({
			target: "put",
			upload_url: offer.upload_url,
			upload_method: offer.upload_method,
			upload_headers: offer.upload_headers,
			...(offer.upload_form ? { upload_form: offer.upload_form } : {}),
			upload_ref: offer.upload_ref,
		});
	} catch (err) {
		if (err instanceof StorageFullError || err instanceof StorageQuotaError) {
			return Response.json({ error: err.message }, { status: 413 });
		}
		if (err instanceof MyFilesError) return Response.json({ error: err.message }, { status: err.status });
		console.warn("[upload-link/part-target] account storage offer failed:", err);
		return Response.json({ error: "The link owner's storage did not accept the file. Try again in a moment." }, { status: 502 });
	}
}

/** One file or part into the owner's own storage: their uploads folder, else their outputs folder (the reserve offers it when account storage is full). */
async function ownStorage(userId: string, filename: string, contentType: string, sizeBytes: number): Promise<Response> {
	const input = await ownStoreFor(userId, "input");
	const own = input.store ? input : await ownStoreFor(userId, "output");
	if (!own.store) {
		return Response.json({ error: `Your upload folder cannot be used right now${own.problem ? ` (${own.problem})` : ""}.` }, { status: 409 });
	}
	try {
		const { offer } = await offerAccountUpload(
			{ userId, pathPrefix: `${userId}/my-files`, area: "my-files", role: "input", where: "upload-link/part-target" },
			{ name: filename, contentType, sizeBytes },
			{ stores: [], own },
		);
		if (offer.target !== "put") throw new Error(`unexpected ${offer.target} offer`);
		return Response.json({
			upload_url: offer.upload_url,
			upload_method: offer.upload_method,
			upload_headers: offer.upload_headers,
			...(offer.upload_form ? { upload_form: offer.upload_form } : {}),
			upload_ref: offer.upload_ref,
		});
	} catch (err) {
		console.warn("[upload-link/part-target] own storage offer failed:", err);
		return Response.json({ error: `Your upload folder${own.label ? ` (${own.label})` : ""} did not accept the file.` }, { status: 502 });
	}
}
