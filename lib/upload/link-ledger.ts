/**
 * lib/upload/link-ledger.ts — Server-side enforcement for hosted upload links.
 *
 * The signed token (lib/upload/auth.ts) says what a link is *allowed* to do; this
 * module tracks what it has *done*. Every part of every file goes through
 * `reserveUploadPart` before the browser is handed an upload target, so the caps
 * bind even though the bytes themselves never pass through a function — that is
 * the whole point of reserving up front rather than measuring afterwards.
 */

import { getServiceSupabase } from "@/lib/supabase/service";
import type { UploadTokenClaims } from "@/lib/upload/auth";

type Supabase = ReturnType<typeof getServiceSupabase>;

export type ReserveReason =
	| "ok"
	| "unknown_link"
	| "revoked"
	| "expired"
	| "session_conflict"
	| "file_limit"
	| "byte_limit"
	| "invalid_bytes";

export interface ReserveResult {
	allowed: boolean;
	reason: ReserveReason;
	filesRemaining: number;
	bytesRemaining: number;
}

/** Human-readable rejections; these reach the person holding the link. */
const REASON_MESSAGES: Record<ReserveReason, string> = {
	ok: "",
	unknown_link: "This upload link is not recognized. Ask for a fresh link.",
	revoked: "This upload link has been turned off. Ask for a fresh link.",
	expired: "This upload link has expired. Ask for a fresh link.",
	session_conflict:
		"This upload link is already being used in another browser. Each link works from one browser only — open it in the browser that started the upload, or ask for a fresh link.",
	file_limit:
		"This upload link has reached the number of files it was created for. Ask for a fresh link to add more.",
	byte_limit:
		"This file would put the link over the total size it was created for. Ask for a fresh link, or upload a smaller file.",
	invalid_bytes: "The reported file size is not valid.",
};

export function reserveMessage(reason: ReserveReason): string {
	return REASON_MESSAGES[reason] ?? "This upload could not be authorized.";
}

/**
 * Create the ledger row for a freshly minted token. Called at mint time so the
 * caps are recorded from the claims we just signed, never from a request body.
 */
export async function createUploadLinkLedgerRow(
	claims: UploadTokenClaims,
	supabase: Supabase = getServiceSupabase(),
): Promise<void> {
	const { error } = await supabase.from("upload_link_usage").insert({
		jti: claims.jti,
		user_id: claims.userId,
		purpose: claims.purpose,
		pipeline_id: claims.pipelineId ?? null,
		project_id: claims.projectId ?? null,
		folder_id: claims.folderId ?? null,
		max_files: claims.maxFiles,
		max_total_bytes: claims.maxTotalBytes,
		expires_at: new Date(claims.exp).toISOString(),
	});
	if (error) throw new Error(`Failed to record upload link: ${error.message}`);
}

/**
 * Reserve budget for one part. `newFile` must be true exactly once per file (its
 * first part) — that is when a file slot is spent.
 *
 * The caps, the session binding and the increment are evaluated inside one
 * locked statement (see the migration), so parallel parts cannot both pass a
 * check and then both spend.
 */
export async function reserveUploadPart(
	claims: UploadTokenClaims,
	opts: { sessionId: string; bytes: number; newFile: boolean },
	supabase: Supabase = getServiceSupabase(),
): Promise<ReserveResult> {
	const { data, error } = await supabase.rpc("reserve_upload_link_bytes", {
		p_jti: claims.jti,
		p_session_id: opts.sessionId,
		p_bytes: Math.max(0, Math.floor(opts.bytes)),
		p_new_file: opts.newFile,
	});
	if (error) throw new Error(`Upload link check failed: ${error.message}`);
	const row = (Array.isArray(data) ? data[0] : data) as
		| {
				allowed: boolean;
				reason: ReserveReason;
				files_remaining: number;
				bytes_remaining: number;
		  }
		| undefined;
	if (!row) {
		return {
			allowed: false,
			reason: "unknown_link",
			filesRemaining: 0,
			bytesRemaining: 0,
		};
	}
	return {
		allowed: row.allowed === true,
		reason: row.reason,
		filesRemaining: Number(row.files_remaining ?? 0),
		bytesRemaining: Number(row.bytes_remaining ?? 0),
	};
}

/**
 * Give back a reservation whose upload never happened (the direct POST to the
 * storage provider failed). Without this a flaky connection would silently eat a
 * link's budget: the bytes were charged before they were sent.
 */
export async function releaseUploadPart(
	claims: UploadTokenClaims,
	opts: { bytes: number; newFile: boolean },
	supabase: Supabase = getServiceSupabase(),
): Promise<void> {
	const { data } = await supabase
		.from("upload_link_usage")
		.select("files_used, bytes_used")
		.eq("jti", claims.jti)
		.maybeSingle();
	if (!data) return;
	const bytes = Math.max(0, Math.floor(opts.bytes));
	await supabase
		.from("upload_link_usage")
		.update({
			bytes_used: Math.max(0, Number(data.bytes_used ?? 0) - bytes),
			files_used: Math.max(
				0,
				Number(data.files_used ?? 0) - (opts.newFile ? 1 : 0),
			),
		})
		.eq("jti", claims.jti);
}

export interface UploadLinkStatus {
	filesUsed: number;
	filesRemaining: number;
	bytesUsed: number;
	bytesRemaining: number;
	maxFiles: number;
	maxTotalBytes: number;
	revoked: boolean;
	expiresAt: string;
	boundToSession: string | null;
}

/** What the upload page shows: how much of this link's budget is left. */
export async function getUploadLinkStatus(
	claims: UploadTokenClaims,
	supabase: Supabase = getServiceSupabase(),
): Promise<UploadLinkStatus | null> {
	const { data } = await supabase
		.from("upload_link_usage")
		.select(
			"files_used, bytes_used, max_files, max_total_bytes, revoked_at, expires_at, session_id",
		)
		.eq("jti", claims.jti)
		.maybeSingle();
	if (!data) return null;
	const maxFiles = Number(data.max_files ?? 0);
	const maxTotalBytes = Number(data.max_total_bytes ?? 0);
	const filesUsed = Number(data.files_used ?? 0);
	const bytesUsed = Number(data.bytes_used ?? 0);
	return {
		filesUsed,
		filesRemaining: Math.max(0, maxFiles - filesUsed),
		bytesUsed,
		bytesRemaining: Math.max(0, maxTotalBytes - bytesUsed),
		maxFiles,
		maxTotalBytes,
		revoked: data.revoked_at != null,
		expiresAt: String(data.expires_at),
		boundToSession: (data.session_id as string | null) ?? null,
	};
}

/**
 * The status a holder of the token may see. The bound session id is what lets
 * the first browser keep using the link, so handing it to whoever asks would let
 * any browser the link was forwarded to send it as its own.
 */
export function publicLinkStatus(
	status: UploadLinkStatus | null,
): (Omit<UploadLinkStatus, "boundToSession"> & { claimed: boolean }) | null {
	if (!status) return null;
	const { boundToSession, ...rest } = status;
	return { ...rest, claimed: boundToSession != null };
}

/**
 * Whether `sessionId` is the session the link is bound to. Binding happens on
 * the first reserve, so every later call (a part's upload target, attaching
 * the finished file, a refund) must come from that session; without the check a
 * forwarded link could attach files or take refunds from any browser.
 */
export async function isLinkSession(
	claims: UploadTokenClaims,
	sessionId: unknown,
	supabase: Supabase = getServiceSupabase(),
): Promise<boolean> {
	const id = typeof sessionId === "string" ? sessionId.trim() : "";
	if (!id) return false;
	const { data } = await supabase
		.from("upload_link_usage")
		.select("session_id")
		.eq("jti", claims.jti)
		.maybeSingle();
	return typeof data?.session_id === "string" && data.session_id === id;
}

/** The answer to a call from a session the link is not bound to. */
export function notLinkSessionResponse(): Response {
	return Response.json(
		{ ok: false, reason: "session_conflict", message: reserveMessage("session_conflict") },
		{ status: 403 },
	);
}

/** Turn a link off early (e.g. the user says they shared it by mistake). */
export async function revokeUploadLink(
	jti: string,
	userId: string,
	supabase: Supabase = getServiceSupabase(),
): Promise<boolean> {
	const { data } = await supabase
		.from("upload_link_usage")
		.update({ revoked_at: new Date().toISOString() })
		.eq("jti", jti)
		.eq("user_id", userId)
		.is("revoked_at", null)
		.select("jti")
		.maybeSingle();
	return Boolean(data);
}
