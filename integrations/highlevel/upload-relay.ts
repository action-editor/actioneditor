/**
 * A browser's upload into HighLevel, carried by our server.
 *
 * HighLevel's medias API takes one credential: a location's OAuth token, which
 * is location-wide. In the shared location it reads, replaces and deletes
 * every account's files, and it carries every other scope the HighLevel app
 * holds (contacts, social planner). So a token never leaves the server. An
 * upload route answers a **ticket** instead: a signed, short-lived note of
 * who may upload, into which location and folder, and how many bytes. The
 * browser POSTs the file's bytes to our own route with it
 * (routes/media/upload.ts), and the route streams them on to HighLevel with
 * the token it looks up itself.
 *
 * Nothing is held in memory: the request's body is framed as the one file
 * part of a multipart form and piped through, so a 480 MB part costs the
 * server a few kilobytes. What caps a file is the host's own limit on a
 * request body, and HighLevel's 500 MB.
 *
 * Server only.
 */

import { signState, verifyState } from "@/lib/ghl/sso";

/** The route the ticket is spent at (app/api/ghl/media/upload/route.ts). */
export const GHL_UPLOAD_RELAY_PATH = "/api/ghl/media/upload";

/** HighLevel refuses a larger file (lib/bulk-generate/source-parts.ts splits below it). */
export const GHL_UPLOAD_MAX_BYTES = 500 * 1024 * 1024;

/** Long enough to start the upload the target was asked for; each file or part asks again. */
const TICKET_TTL_MS = 60 * 60 * 1000;

const TICKET_KIND = "ghl-upload";

interface TicketPayload {
	k: typeof TICKET_KIND;
	u: string;
	l: string;
	f: string | null;
	b: number | null;
	e: number;
	/** A HighLevel workflow's save (see GhlUploadTicket.workflow). */
	w?: 1;
}

export interface GhlUploadTicket {
	/** Whose upload it is: the token and the folder are looked up as this account. */
	userId: string;
	locationId: string;
	/** The folder files go to when the upload names none (the account's own, in the shared location). */
	folderId: string | null;
	/** The size the target was asked for; a larger body is refused. Null when none was given. */
	maxBytes: number | null;
	/**
	 * A HighLevel workflow's file, for the location the workflow belongs to
	 * (lib/storage/workflow-save.ts): the location's own token writes it, with
	 * no person's grant asked, and never this site's shared location.
	 */
	workflow?: boolean;
}

/** Throws when `GHL_SHARED_SECRET` is unset, as every signed address here does. */
export function signGhlUploadTicket(ticket: GhlUploadTicket, now: number = Date.now()): string {
	return signState({
		k: TICKET_KIND,
		u: ticket.userId,
		l: ticket.locationId,
		f: ticket.folderId,
		b: ticket.maxBytes && ticket.maxBytes > 0 ? Math.ceil(ticket.maxBytes) : null,
		e: now + TICKET_TTL_MS,
		...(ticket.workflow ? { w: 1 as const } : {}),
	} satisfies TicketPayload);
}

/** The ticket's contents, or null when it is not ours, was changed, or has run out. */
export function readGhlUploadTicket(raw: string | null | undefined, now: number = Date.now()): GhlUploadTicket | null {
	const data = verifyState<Partial<TicketPayload>>(raw);
	if (!data || data.k !== TICKET_KIND) return null;
	if (typeof data.u !== "string" || !data.u || typeof data.l !== "string" || !data.l) return null;
	if (typeof data.e !== "number" || data.e < now) return null;
	return {
		userId: data.u,
		locationId: data.l,
		folderId: typeof data.f === "string" && data.f ? data.f : null,
		maxBytes: typeof data.b === "number" && data.b > 0 ? data.b : null,
		...(data.w === 1 ? { workflow: true } : {}),
	};
}

const RECEIPT_KIND = "ghl-upload-receipt";

/**
 * What the relay stored, signed: a caller with no session of the account (an
 * upload link's page) hands it back so the file is recorded as that
 * account's without its word for the file's id or address
 * (app/api/upload-link/part-target/route.ts). Good for an hour.
 */
export interface GhlUploadReceipt {
	userId: string;
	locationId: string;
	mediaId: string;
	url: string;
	name: string;
	sizeBytes: number;
}

interface ReceiptPayload {
	k: typeof RECEIPT_KIND;
	u: string;
	l: string;
	m: string;
	r: string;
	n: string;
	s: number;
	e: number;
}

export function signGhlUploadReceipt(receipt: GhlUploadReceipt, now: number = Date.now()): string {
	return signState({
		k: RECEIPT_KIND,
		u: receipt.userId,
		l: receipt.locationId,
		m: receipt.mediaId,
		r: receipt.url,
		n: receipt.name,
		s: receipt.sizeBytes,
		e: now + TICKET_TTL_MS,
	} satisfies ReceiptPayload);
}

/** The receipt's contents, or null when it is not ours, was changed, or has run out. */
export function readGhlUploadReceipt(raw: string | null | undefined, now: number = Date.now()): GhlUploadReceipt | null {
	const data = verifyState<Partial<ReceiptPayload>>(raw);
	if (!data || data.k !== RECEIPT_KIND) return null;
	if (typeof data.e !== "number" || data.e < now) return null;
	if (![data.u, data.l, data.m, data.r].every((v) => typeof v === "string" && v)) return null;
	return {
		userId: data.u as string,
		locationId: data.l as string,
		mediaId: data.m as string,
		url: data.r as string,
		name: typeof data.n === "string" ? data.n : "",
		sizeBytes: typeof data.s === "number" ? data.s : 0,
	};
}

/** What an upload route answers as `upload_url`: a path on this site, with the ticket. */
export function ghlUploadRelayUrl(ticket: GhlUploadTicket, now?: number): string {
	return `${GHL_UPLOAD_RELAY_PATH}?ticket=${encodeURIComponent(signGhlUploadTicket(ticket, now))}`;
}

const encoder = new TextEncoder();

/** A value inside a quoted multipart header parameter, escaped as browsers do. */
function headerValue(value: string): string {
	return value.replace(/\r/g, "%0D").replace(/\n/g, "%0A").replace(/"/g, "%22");
}

export interface MultipartFrame {
	/** The request's Content-Type, with the boundary. */
	contentType: string;
	/** The text fields and the file part's headers. */
	prefix: Uint8Array;
	/** The closing boundary. */
	suffix: Uint8Array;
	/** Prefix + file + suffix: the request's Content-Length. */
	totalBytes: number;
}

/** The bytes that go around a file of `sizeBytes` to make it a multipart form's last part. */
export function frameMultipartFile(
	fields: Array<[string, string]>,
	file: { field: string; filename: string; contentType: string; sizeBytes: number },
	boundary: string = `----ae-${crypto.randomUUID()}`,
): MultipartFrame {
	let head = "";
	for (const [name, value] of fields) {
		head += `--${boundary}\r\nContent-Disposition: form-data; name="${headerValue(name)}"\r\n\r\n${value.replace(/\r?\n/g, " ")}\r\n`;
	}
	// A media type is one line of plain characters; anything else is sent as bytes.
	const type = /^[\w.+-]+\/[\w.+-]+(;[ \w.+=-]*)?$/.test(file.contentType) ? file.contentType : "application/octet-stream";
	head += `--${boundary}\r\nContent-Disposition: form-data; name="${headerValue(file.field)}"; filename="${headerValue(file.filename)}"\r\nContent-Type: ${type}\r\n\r\n`;
	const prefix = encoder.encode(head);
	const suffix = encoder.encode(`\r\n--${boundary}--\r\n`);
	return {
		contentType: `multipart/form-data; boundary=${boundary}`,
		prefix,
		suffix,
		totalBytes: prefix.byteLength + file.sizeBytes + suffix.byteLength,
	};
}

/**
 * `prefix`, then `body`, then `suffix`, read as `body` is read (nothing is
 * buffered). The stream fails when `body` holds more or fewer bytes than
 * `sizeBytes`, so the length sent ahead of it is always true.
 */
export function framedStream(
	frame: Pick<MultipartFrame, "prefix" | "suffix">,
	body: ReadableStream<Uint8Array>,
	sizeBytes: number,
): ReadableStream<Uint8Array> {
	const reader = body.getReader();
	let started = false;
	let sent = 0;
	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			if (!started) {
				started = true;
				controller.enqueue(frame.prefix);
				return;
			}
			const { done, value } = await reader.read();
			if (done) {
				if (sent !== sizeBytes) {
					controller.error(new UploadSizeMismatchError(`The upload ended at ${sent} bytes of ${sizeBytes}`));
					return;
				}
				controller.enqueue(frame.suffix);
				controller.close();
				return;
			}
			sent += value.byteLength;
			if (sent > sizeBytes) {
				void reader.cancel().catch(() => {});
				controller.error(new UploadSizeMismatchError(`The upload is larger than the ${sizeBytes} bytes it said`));
				return;
			}
			controller.enqueue(value);
		},
		cancel(reason) {
			return reader.cancel(reason);
		},
	});
}

/** The body was not the size the request said. */
export class UploadSizeMismatchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "UploadSizeMismatchError";
	}
}
