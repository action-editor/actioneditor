import type { AppRequest } from "@/src/web/http";
import { hubXetWriteToken } from "../../hub";
import { readHubUploadTicket } from "../../hub-upload";
import { validHuggingFaceName } from "../../reader";

/**
 * GET /api/huggingface/hub/api/buckets/<owner>/<bucket>/xet-write-token
 *
 * The first of the two requests Hugging Face's library makes for an upload
 * into a bucket connected by signing in (../../hub-upload.ts): a pass to
 * Hugging Face's Xet storage that works for a few minutes and can only add
 * chunks of bytes, never a file. The request carries an upload ticket where
 * the library would send a token; this site fetches the pass with the
 * sign-in's real token, which never leaves the server, and hands it on.
 *
 * No session: the ticket is the proof, as a presigned address is on S3, so a
 * box's page or an upload link's visitor can use it.
 */
export async function GET(request: AppRequest, { params }: { params: Promise<{ namespace: string; bucket: string }> }) {
	const { namespace, bucket } = await params;
	if (!validHuggingFaceName(namespace) || !validHuggingFaceName(bucket)) return Response.json({ error: "Not a bucket" }, { status: 404 });
	const ticket = readHubUploadTicket(request.headers.get("authorization"), { namespace, bucket });
	if (!ticket) return Response.json({ error: "This upload address has run out. Start the upload again." }, { status: 401 });
	const res = await hubXetWriteToken(ticket.token, ticket, (i, init) => fetch(i, init), request.headers.get("x-xet-session-id")).catch(() => null);
	if (!res) return Response.json({ error: "Hugging Face did not answer. Try again in a minute." }, { status: 502 });
	if (!res.ok) {
		await res.body?.cancel().catch(() => {});
		// 401: the sign-in ended after the ticket was made.
		return Response.json(
			{ error: res.status === 401 ? "Hugging Face no longer accepts this connection. Connect Hugging Face again in Settings." : `Hugging Face refused the upload (${res.status}).` },
			{ status: res.status === 401 ? 409 : 502 },
		);
	}
	return new Response(await res.text(), { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}
