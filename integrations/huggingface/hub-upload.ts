/**
 * A page's upload into a Hugging Face bucket that was connected by signing in.
 *
 * Hugging Face has no plain address a file can be sent to with a sign-in's
 * token: the bytes go to its Xet storage in chunks, and the file is then added
 * to the bucket by the hash of what was sent. Hugging Face's library does
 * both from a page, asking the Hub for two things on the way. Here those two
 * requests come to this site instead (./routes/hub.ts), so the page never
 * holds the sign-in's token:
 *
 *   1. `xet-write-token`: a pass to the Xet storage that works for a few
 *      minutes and can only add chunks. This site fetches it with the token
 *      and hands it on.
 *   2. `batch`: add the file. This site lets through one line only, for the
 *      path the ticket names, and sends it with the token.
 *
 * The page proves what it may do with a ticket: signed by this site, good for
 * an hour, naming one bucket and one path. The token rides inside it sealed
 * (lib/credentials/seal.ts), so the two routes need no session and no
 * database read, and the ticket's holder cannot read it. An upload link's
 * visitor or a box's page holds such a ticket like a presigned address: it
 * writes that one file and nothing else.
 *
 * Server only.
 */

import { open, seal } from "@/lib/credentials/seal";
import { signState, verifyState } from "@/lib/ghl/sso";
import type { StorageDirectUpload } from "@/lib/storage/providers/writer";
import { XET_UPLOAD_HEADERS, XET_UPLOAD_PROTOCOL } from "@/lib/storage/direct-upload";
import type { HubBucket } from "./hub";

/** Where Hugging Face's library is pointed instead of the Hub: this site's two routes live under it. */
export const HF_HUB_UPLOAD_PATH = "/api/huggingface/hub";

/** As long as S3's presigned uploads. The token inside is good for longer (./connect.ts). */
const TICKET_SECONDS = 3600;
const SEAL_PURPOSE = "huggingface-upload-ticket";
/** Hugging Face's library refuses a token that does not start so. */
const TICKET_PREFIX = "hf_";

type TicketPayload = { k: "hf_upload"; ns: string; b: string; p: string; x: number; s: string };

export interface HubUploadTicket extends HubBucket {
	/** The one path this ticket may add. */
	path: string;
	/** The sign-in's access token. */
	token: string;
}

/** The token as only this server reads it, bound to the account it is for. */
export function sealHubToken(namespace: string, token: string): string {
	return seal(SEAL_PURPOSE, namespace, token);
}

/** What a page is handed for one file: where Hugging Face's library is pointed, and the ticket it sends as its token. */
export function hubUploadOffer(at: HubBucket, path: string, sealedToken: string, now: number = Date.now()): StorageDirectUpload {
	const expires = now + TICKET_SECONDS * 1000;
	const ticket = signState({ k: "hf_upload", ns: at.namespace, b: at.bucket, p: path, x: expires, s: sealedToken } satisfies TicketPayload);
	return {
		url: HF_HUB_UPLOAD_PATH,
		method: "POST",
		headers: {
			[XET_UPLOAD_HEADERS.protocol]: XET_UPLOAD_PROTOCOL,
			[XET_UPLOAD_HEADERS.repo]: `buckets/${at.namespace}/${at.bucket}`,
			// A header's value is Latin-1: the path travels percent-encoded.
			[XET_UPLOAD_HEADERS.path]: encodeURIComponent(path),
			Authorization: `Bearer ${TICKET_PREFIX}${ticket}`,
		},
		ref: { namespace: at.namespace, bucket: at.bucket, key: path },
		expiresAt: new Date(expires).toISOString(),
	};
}

/** The ticket of a request's Authorization header, when it is ours, in date and for this bucket. */
export function readHubUploadTicket(authorization: string | null | undefined, at: HubBucket, now: number = Date.now()): HubUploadTicket | null {
	const sent = authorization?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? "";
	if (!sent.startsWith(TICKET_PREFIX)) return null;
	const data = verifyState<Partial<TicketPayload>>(sent.slice(TICKET_PREFIX.length));
	if (!data || data.k !== "hf_upload" || typeof data.ns !== "string" || typeof data.b !== "string" || typeof data.p !== "string") return null;
	if (typeof data.x !== "number" || data.x < now || typeof data.s !== "string") return null;
	if (data.ns !== at.namespace || data.b !== at.bucket) return null;
	try {
		return { namespace: data.ns, bucket: data.b, path: data.p, token: open(SEAL_PURPOSE, data.ns, data.s) };
	} catch {
		return null;
	}
}
