import type { AppRequest } from "@/src/web/http";
import { hubBucketApi } from "../../hub";
import { readHubUploadTicket } from "../../hub-upload";
import { validHuggingFaceName } from "../../reader";

/** One short line of JSON: anything longer is not what the library sends for one file. */
const MAX_BODY = 4096;

/**
 * POST /api/huggingface/hub/api/buckets/<owner>/<bucket>/batch
 *
 * The second of the two requests Hugging Face's library makes for an upload
 * into a bucket connected by signing in (../../hub-upload.ts): adding the
 * file, by the hash of the bytes it has just sent to the Xet storage.
 *
 * The Hub's own `batch` also copies and deletes. Here one line passes, and
 * only an `addFile` for the path the ticket names, rebuilt from its checked
 * parts: a ticket writes its one file and nothing else in the bucket. It is
 * sent on with the sign-in's token, and the Hub's answer goes back as it is.
 */
export async function POST(request: AppRequest, { params }: { params: Promise<{ namespace: string; bucket: string }> }) {
	const { namespace, bucket } = await params;
	if (!validHuggingFaceName(namespace) || !validHuggingFaceName(bucket)) return Response.json({ error: "Not a bucket" }, { status: 404 });
	const ticket = readHubUploadTicket(request.headers.get("authorization"), { namespace, bucket });
	if (!ticket) return Response.json({ error: "This upload address has run out. Start the upload again." }, { status: 401 });

	const body = await request.text().catch(() => "");
	const lines = body.length <= MAX_BODY ? body.split("\n").filter((l) => l.trim()) : [];
	let line: { type?: unknown; path?: unknown; xetHash?: unknown } | null = null;
	try {
		line = lines.length === 1 ? JSON.parse(lines[0]) : null;
	} catch {
		line = null;
	}
	if (!line || line.type !== "addFile" || line.path !== ticket.path || typeof line.xetHash !== "string" || !/^[0-9a-f]{64}$/.test(line.xetHash)) {
		return Response.json({ error: "This upload address adds one file, at the path it was given for." }, { status: 403 });
	}
	const res = await fetch(`${hubBucketApi(ticket)}/batch`, {
		method: "POST",
		headers: { authorization: `Bearer ${ticket.token}`, "content-type": "application/x-ndjson" },
		body: JSON.stringify({ type: "addFile", path: ticket.path, xetHash: line.xetHash }),
	}).catch(() => null);
	if (!res) return Response.json({ error: "Hugging Face did not answer. Try again in a minute." }, { status: 502 });
	// 200, or 422 with the lines that failed: both are the Hub's JSON, which the library reads.
	if (res.ok || res.status === 422) return new Response(await res.text(), { status: res.status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
	await res.body?.cancel().catch(() => {});
	return Response.json(
		{ error: res.status === 401 ? "Hugging Face no longer accepts this connection. Connect Hugging Face again in Settings." : `Hugging Face refused the file (${res.status}).` },
		{ status: res.status === 401 ? 409 : 502 },
	);
}
