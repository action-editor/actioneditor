import type { AppRequest } from "@/src/web/http";
import { StorageConnectError } from "@/lib/storage/providers/connect";
import { HUB_SERVER_UPLOAD_MAX, hubSendBytes, hubTooLargeMessage } from "../../hub-send";
import { readHubUploadTicket } from "../../hub-upload";

/**
 * POST /api/huggingface/hub/upload
 *
 * A file's bytes, as the request's whole body, for a Hugging Face bucket
 * connected by signing in, from a client that cannot run Hugging Face's
 * library (an agent with an HTTP client: lib/mcp/tools/sources.ts hands it
 * this address). The ticket (../../hub-upload.ts) names the one bucket and
 * path and carries the sign-in's token sealed: this site uploads the bytes
 * there (../../hub-send.ts) and nothing else can be written with it.
 *
 * The whole file is held in memory while it is sent, so one over 16 MB is
 * refused: a page uploads those.
 */
export async function POST(request: AppRequest) {
	const ticket = readHubUploadTicket(request.headers.get("authorization"), null);
	if (!ticket) return Response.json({ error: "This upload address has run out. Ask for a new one." }, { status: 401 });
	const said = Number(request.headers.get("content-length") ?? "");
	if (Number.isFinite(said) && said > HUB_SERVER_UPLOAD_MAX) {
		await request.body?.cancel().catch(() => {});
		return Response.json({ error: hubTooLargeMessage() }, { status: 413 });
	}
	const bytes = await readCapped(request, HUB_SERVER_UPLOAD_MAX);
	if (bytes === "too_large") return Response.json({ error: hubTooLargeMessage() }, { status: 413 });
	if (!bytes || bytes.byteLength === 0) return Response.json({ error: "Send the file's bytes as the request's body." }, { status: 400 });
	try {
		await hubSendBytes(ticket.token, ticket, ticket.path, bytes);
	} catch (err) {
		if (err instanceof StorageConnectError) return Response.json({ error: err.message }, { status: err.status });
		console.error("[huggingface] relay upload failed:", err);
		return Response.json({ error: "Hugging Face did not take the file. Try again in a minute." }, { status: 502 });
	}
	return Response.json({ ok: true, path: ticket.path, size: bytes.byteLength }, { headers: { "cache-control": "no-store" } });
}

/** The body, read no further than `max` bytes: a sender that named no length is still stopped there. */
async function readCapped(request: AppRequest, max: number): Promise<ArrayBuffer | "too_large" | null> {
	const reader = request.body?.getReader();
	if (!reader) return null;
	const parts: Uint8Array[] = [];
	let size = 0;
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			size += value.byteLength;
			if (size > max) {
				await reader.cancel().catch(() => {});
				return "too_large";
			}
			parts.push(value);
		}
	} catch {
		return null;
	}
	const out = new Uint8Array(size);
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.byteLength;
	}
	return out.buffer;
}
