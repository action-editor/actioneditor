/**
 * The one gate a cloud route calls to accept a host session
 * (header X-AE-Host-Session, integrations/hosts/session.ts).
 *
 * - No header: {@link authorizeHostCloud} and {@link hostSessionForRead}
 *   return null before any read, and the route runs exactly as before.
 * - A header that does not verify (forged, expired, revoked or re-keyed
 *   site, a tier the site withdrew): 401 { error: "unauthorized" }, whatever
 *   cookie came with it.
 * - Tier "free", a host user without `actioneditor_use_cloud` (or the
 *   visitor id "0"), or a billing account whose plan lacks the feature: 403.
 * - Tier "site" past the role's monthly allowance (`host_connections.role_policy`):
 *   402, as the project credit cap answers (lib/project-credit-cap.ts).
 * - Otherwise a grant: the account that pays, the tag to put on the job, and
 *   record()/release() for the credits it reserved.
 *
 * The billing account's own plan gate and Free credits still apply on top
 * (featureGateForRequest, called with the billing account and no pipeline or
 * project: a host user names none of the account's, so no other owner's
 * plan can be borrowed through a body field).
 *
 * Jobs are tagged in args (`__host`), which every retry copies; the
 * mcp_jobs.host_connection_id / host_user_id columns are filled from it by a trigger
 * for indexing. A host session reads a job
 * only when the row is the billing account's AND carries this site's and this
 * host user's tag: the owner's own jobs and other host users' jobs
 * are not found ({@link canReadHostJob}).
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { fileTranscriptRow } from "@/lib/transcript/file";
import type { TrialBucket } from "@/lib/job/requirements";
import { readJobFollowingRetries } from "@/lib/mcp/retry-chain";
import type { Feature } from "@/lib/plan/grants";
import { resolveHostBillingUser } from "./billing";
import {
	requireHostSession,
	HOST_SESSION_HEADER,
	type HostSession,
	hostMonthStartMs,
} from "./session";
import type { HostConnection, HostStore } from "./store";
import { createSupabaseHostUsageStore, type HostUsageStore } from "./usage";

/** The plugin capability a host user needs for cloud work. */
export const HOST_CLOUD_CAP = "actioneditor_use_cloud";
/** The args key a host session's job carries; the migration's trigger reads it. */
export const HOST_JOB_TAG_ARG = "__host";

export interface HostJobTag {
	host_connection_id: string;
	host_user_id: string;
}

type PaidFeature = Exclude<Feature, "team_share">;

export interface HostCloudOptions {
	/** Credits this work takes from the role's monthly allowance (tier "site"). */
	cost: number;
	/** The plan feature the billing account needs (as the cookie route gates it). */
	feature: PaidFeature;
	/** Names the gate in logs. */
	where: string;
	/** The job's tool, kept on the ledger row. */
	tool: string;
	/** The Free-plan credit bucket the cookie route admits with, if any. */
	trial?: TrialBucket;
}

/** The billing account's own plan check: the existing gate's answer and its trial note. */
export type HostPlanGate = (input: {
	request: Request;
	billingUserId: string;
	feature: PaidFeature;
	where: string;
	trial?: TrialBucket;
}) => Promise<{ denied: Response | null; note: (response: Response) => Response }>;

export interface HostCloudDeps {
	store: HostStore;
	usage: HostUsageStore;
	planGate: HostPlanGate;
	nowMs?: number;
	secret?: string;
}

export interface HostCloudRefusal {
	ok: false;
	status: 401 | 402 | 403 | 503;
	body: { error: string; code?: string; cap?: number; used?: number; requested?: number };
}

export interface HostCloudGrant {
	ok: true;
	session: HostSession;
	site: HostConnection;
	billingUserId: string;
	jobTag: HostJobTag;
	/** The job's args with the tag added (and any tag the caller sent replaced). */
	tagArgs<T extends Record<string, unknown>>(args: T): T & { [HOST_JOB_TAG_ARG]: HostJobTag };
	/** The work started: keep the reserved credits, at `creditsSpent`, against `jobId`. Never throws. */
	record(creditsSpent: number, jobId?: string | null): Promise<void>;
	/** The work did not start: give the reservation back. Never throws; a no-op after record(). */
	release(): Promise<void>;
	/** The success response, with the billing account's Free-credit note when one admitted it. */
	note(response: Response): Response;
}

export type HostReadAuth = { ok: true; session: HostSession } | HostCloudRefusal;

const UNAUTHORIZED: HostCloudRefusal = { ok: false, status: 401, body: { error: "unauthorized" } };

function refuse(status: HostCloudRefusal["status"], code: string, error: string, extra: Partial<HostCloudRefusal["body"]> = {}): HostCloudRefusal {
	return { ok: false, status, body: { error, code, ...extra } };
}

const TIER_FREE = refuse(403, "host_tier_free", "Cloud work needs the site's account or your own linked account.");

/** The refusal as the route answers it. */
export function hostCloudResponse(refusal: HostCloudRefusal): Response {
	return Response.json(refusal.body, { status: refusal.status, headers: { "Cache-Control": "no-store" } });
}

/** True when the request carries the session header at all (even empty or junk). */
export function carriesHostSession(request: { headers: Headers }): boolean {
	return request.headers.get(HOST_SESSION_HEADER) !== null;
}

/** The headers the existing gate reads besides the body: the IP (Free-credit IP cap) and the background marker. */
const PLAN_GATE_HEADERS = ["x-forwarded-for", "x-real-ip", "x-ec-background"];

const defaultPlanGate: HostPlanGate = async ({ request, billingUserId, feature, where, trial }) => {
	const { featureGateForRequest, withTrialNote } = await import("@/lib/plan/entitlements-read");
	// featureGateForRequest also lets the owner of a pipeline or project named
	// in the query or body pay. A host user names none of the account's,
	// so it sees a request with neither (and no cookie).
	const url = new URL(request.url);
	const headers = new Headers();
	for (const name of PLAN_GATE_HEADERS) {
		const v = request.headers.get(name);
		if (v !== null) headers.set(name, v);
	}
	const bare = new Request(`${url.origin}${url.pathname}`, { method: "GET", headers });
	const denied = await featureGateForRequest(bare, billingUserId, feature, `host:${where}`, trial ? { trial } : {});
	return { denied, note: (response) => withTrialNote(bare, response) };
};

async function defaultStore(): Promise<HostStore> {
	return (await import("./supabase-store")).createSupabaseHostStore();
}

const SESSION_UNAVAILABLE = refuse(503, "host_unavailable", "Host sessions cannot be checked right now. Try again shortly.");

/**
 * The verified session, null for one that does not verify, or "unavailable"
 * when the site could not be read (an outage, or the WordPress tables not
 * there yet): a JSON 503 rather than an unhandled 500.
 */
async function verifiedSession(
	request: { headers: Headers },
	store: HostStore,
	nowMs: number | undefined,
	secret: string | undefined,
): Promise<HostSession | null | "unavailable"> {
	try {
		return await requireHostSession(request, { store, nowMs, secret });
	} catch (err) {
		console.warn("[hosts/cloud-gate] session check failed:", err instanceof Error ? err.message : "unknown");
		return "unavailable";
	}
}

/**
 * For routes that only read or cancel a job: null without the header, 401
 * for a session that does not verify, otherwise the session. Which jobs it
 * may see is {@link canReadHostJob}.
 */
export async function hostSessionForRead(
	request: { headers: Headers },
	deps: Partial<Pick<HostCloudDeps, "store" | "nowMs" | "secret">> = {},
): Promise<HostReadAuth | null> {
	if (!carriesHostSession(request)) return null;
	const session = await verifiedSession(request, deps.store ?? (await defaultStore()), deps.nowMs, deps.secret);
	if (session === "unavailable") return SESSION_UNAVAILABLE;
	if (!session) return UNAUTHORIZED;
	// A free session never starts a job, so it has none to read.
	if (session.tier === "free" || !session.billingUserId) return TIER_FREE;
	return { ok: true, session };
}

/** What may still be spent this month: the cap check resolveHostBillingUser makes. */
function capCheck(site: HostConnection, session: HostSession, used: number, cost: number) {
	return resolveHostBillingUser(site, { userId: null, role: session.role }, { tier: "site", creditsUsedThisMonth: used, creditsNeeded: cost });
}

function capRefusal(cap: number | null, used: number, requested: number): HostCloudRefusal {
	return refuse(402, "host_role_cap_full", "This role has used its cloud credits for this month on the site's account.", {
		cap: cap ?? 0,
		used,
		requested,
	});
}

const USAGE_UNAVAILABLE = refuse(503, "host_usage_unavailable", "Cloud work from connected sites is not available right now.");

/**
 * Null when the request has no session header (the route continues as it is
 * today); otherwise a refusal or a grant. A grant for tier "site" has already
 * reserved `cost` credits: call record() once the work started, release() if
 * it did not.
 */
export async function authorizeHostCloud(
	request: Request,
	opts: HostCloudOptions,
	deps: Partial<HostCloudDeps> = {},
): Promise<HostCloudGrant | HostCloudRefusal | null> {
	if (!carriesHostSession(request)) return null;
	const nowMs = deps.nowMs ?? Date.now();
	const store = deps.store ?? (await defaultStore());
	const session = await verifiedSession(request, store, nowMs, deps.secret);
	if (session === "unavailable") return SESSION_UNAVAILABLE;
	if (!session) return UNAUTHORIZED;
	if (session.tier === "free" || !session.billingUserId) return TIER_FREE;
	if (session.hostUserId === "0" || !session.caps.includes(HOST_CLOUD_CAP)) {
		return refuse(403, "host_cap_missing", "Your role is not allowed to use cloud work on this site.");
	}
	let site: HostConnection | null;
	try {
		site = await store.getConnection(session.connectionId);
	} catch (err) {
		console.warn("[hosts/cloud-gate] site read failed:", err instanceof Error ? err.message : "unknown");
		return SESSION_UNAVAILABLE;
	}
	if (!site || site.revokedAt !== null) return UNAUTHORIZED;
	const cost = Number.isFinite(opts.cost) && opts.cost > 0 ? opts.cost : 0;
	const billingUserId = session.billingUserId;
	const usage = deps.usage ?? createSupabaseHostUsageStore();
	const monthStart = hostMonthStartMs(nowMs);
	const key = { connectionId: session.connectionId, hostUserId: session.hostUserId, sinceMs: monthStart };

	// Tier "site": refuse past the role's allowance before anything is spent.
	if (session.tier === "site") {
		let used: number;
		try {
			used = await usage.sumCredits(key);
		} catch (err) {
			console.warn("[hosts/cloud-gate] usage read failed:", err instanceof Error ? err.message : "unknown");
			return USAGE_UNAVAILABLE;
		}
		const billing = capCheck(site, session, used, cost);
		// siteStillAllows already checked this; a mismatch must never bill the owner.
		if (billing.billingUserId !== billingUserId) return UNAUTHORIZED;
		if (billing.capExceeded) return capRefusal(billing.monthlyCap, used, cost);
	}

	const plan = await (deps.planGate ?? defaultPlanGate)({
		request,
		billingUserId,
		feature: opts.feature,
		where: opts.where,
		trial: opts.trial,
	});
	if (plan.denied) {
		return refuse(403, "host_plan", "The account this site uses for cloud work does not include this. Ask the site's admin.");
	}

	// Reserve, then count again with the reservation in: two requests racing
	// for the last credit both see each other and neither overshoots the cap
	// (at worst both are refused and one retries).
	let reservationId: string | null = null;
	if (session.tier === "site" && cost > 0) {
		try {
			const row = await usage.insert({
				connectionId: session.connectionId,
				hostUserId: session.hostUserId,
				billingUserId,
				tool: opts.tool,
				credits: cost,
				jobId: null,
				createdAt: nowMs,
			});
			reservationId = row.id;
			const total = await usage.sumCredits(key);
			const billing = capCheck(site, session, Math.max(0, total - cost), cost);
			if (billing.capExceeded) {
				await usage.remove(row.id);
				return capRefusal(billing.monthlyCap, Math.max(0, total - cost), cost);
			}
		} catch (err) {
			console.warn("[hosts/cloud-gate] usage reserve failed:", err instanceof Error ? err.message : "unknown");
			if (reservationId) await usage.remove(reservationId).catch(() => {});
			return USAGE_UNAVAILABLE;
		}
	}

	const jobTag: HostJobTag = { host_connection_id: session.connectionId, host_user_id: session.hostUserId };
	let state: "open" | "recorded" | "released" = "open";
	return {
		ok: true,
		session,
		site,
		billingUserId,
		jobTag,
		tagArgs: (args) => ({ ...args, [HOST_JOB_TAG_ARG]: { ...jobTag } }),
		async record(creditsSpent, jobId = null) {
			if (state !== "open") return;
			state = "recorded";
			if (session.tier !== "site") return;
			const credits = Number.isFinite(creditsSpent) && creditsSpent > 0 ? creditsSpent : 0;
			try {
				if (reservationId) {
					await usage.update(reservationId, { credits, jobId });
				} else if (credits > 0) {
					await usage.insert({
						connectionId: session.connectionId,
						hostUserId: session.hostUserId,
						billingUserId,
						tool: opts.tool,
						credits,
						jobId,
						createdAt: nowMs,
					});
				}
			} catch (err) {
				// The work is running; the reservation (if any) still counts.
				console.warn("[hosts/cloud-gate] usage record failed:", err instanceof Error ? err.message : "unknown");
			}
		},
		async release() {
			if (state !== "open") return;
			state = "released";
			if (!reservationId) return;
			try {
				await usage.remove(reservationId);
			} catch (err) {
				console.warn("[hosts/cloud-gate] usage release failed:", err instanceof Error ? err.message : "unknown");
			}
		},
		note: plan.note,
	};
}

/** The tag a job's args carry, or null. */
export function hostJobTagOf(args: unknown): HostJobTag | null {
	if (!args || typeof args !== "object" || Array.isArray(args)) return null;
	const tag = (args as Record<string, unknown>)[HOST_JOB_TAG_ARG];
	if (!tag || typeof tag !== "object" || Array.isArray(tag)) return null;
	const { host_connection_id, host_user_id } = tag as Record<string, unknown>;
	return typeof host_connection_id === "string" && typeof host_user_id === "string" ? { host_connection_id, host_user_id } : null;
}

/**
 * Whether a host session may see this mcp_jobs row: the billing
 * account's row, tagged with this site and this host user. Owning the
 * account is not enough (an author must not read the owner's other jobs or
 * another author's). The columns, when selected and filled, must agree too.
 */
export function canReadHostJob(
	session: Pick<HostSession, "connectionId" | "hostUserId" | "tier" | "billingUserId">,
	row: { user_id?: unknown; args?: unknown; host_connection_id?: unknown; host_user_id?: unknown } | null | undefined,
): boolean {
	if (!row || session.tier === "free" || !session.billingUserId) return false;
	if (row.user_id !== session.billingUserId) return false;
	const tag = hostJobTagOf(row.args);
	if (!tag || tag.host_connection_id !== session.connectionId || tag.host_user_id !== session.hostUserId) return false;
	if (row.host_connection_id != null && row.host_connection_id !== session.connectionId) return false;
	if (row.host_user_id != null && row.host_user_id !== session.hostUserId) return false;
	return true;
}

const JOB_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

type JobReader = Pick<SupabaseClient, "from">;

/** Whether the session may see job `jobId` (the row itself, before any retry). */
export async function hostJobVisible(
	supabase: JobReader,
	jobId: string,
	session: HostSession,
): Promise<{ visible: boolean; error?: string }> {
	if (!JOB_ID.test(jobId) || !session.billingUserId) return { visible: false };
	const { data, error } = await supabase
		.from("mcp_jobs")
		.select("user_id, args")
		.eq("id", jobId)
		.eq("user_id", session.billingUserId)
		.maybeSingle();
	if (error) return { visible: false, error: error.message };
	return { visible: canReadHostJob(session, data as Record<string, unknown> | null) };
}

/**
 * readJobFollowingRetries for a host session: the asked-for row and the
 * row it reports (a retry) must both carry the session's tag; otherwise the
 * job is not found.
 */
export async function readHostJobFollowingRetries<T extends Record<string, unknown>>(
	supabase: Parameters<typeof readJobFollowingRetries>[0],
	jobId: string,
	session: HostSession,
	columns: string,
): Promise<{ jobId: string; row: (T & { args?: unknown }) | null; error?: string }> {
	const first = await hostJobVisible(supabase, jobId, session);
	if (first.error) return { jobId, row: null, error: first.error };
	if (!first.visible || !session.billingUserId) return { jobId, row: null };
	const found = await readJobFollowingRetries<T>(supabase, jobId, session.billingUserId, columns);
	if (found.error) return found;
	if (found.row && !canReadHostJob(session, { user_id: session.billingUserId, args: found.row.args })) {
		return { jobId, row: null };
	}
	return found;
}

// ── Transcription of a WordPress file ──────────────────────────────────────

/**
 * The provider a host session's transcript is filed under. Its file id
 * is `host:<connection id>:<host user id>:<the host's file id>`, so the
 * transcript row (external_media_transcripts is keyed by provider + file id
 * only) can never be one of the account's own files, nor another WordPress
 * user's.
 */
export const HOST_TRANSCRIBE_PROVIDER = "Host";

const CLIENT_FILE_ID = /^[A-Za-z0-9_.-]{1,128}$/;

export function hostTranscriptFileId(tag: HostJobTag, clientFileId: unknown): string | null {
	const id = typeof clientFileId === "string" ? clientFileId.trim() : typeof clientFileId === "number" ? String(clientFileId) : "";
	if (!CLIENT_FILE_ID.test(id)) return null;
	return `host:${tag.host_connection_id}:${tag.host_user_id}:${id}`;
}

/** Whether a (provider, file id) is this session's own WordPress transcript. */
export function isOwnHostTranscript(session: Pick<HostSession, "connectionId" | "hostUserId">, provider: unknown, fileId: unknown): boolean {
	return (
		provider === HOST_TRANSCRIBE_PROVIDER &&
		typeof fileId === "string" &&
		fileId.startsWith(`host:${session.connectionId}:${session.hostUserId}:`) &&
		CLIENT_FILE_ID.test(fileId.slice(`host:${session.connectionId}:${session.hostUserId}:`.length))
	);
}

/** Query parameters that carry the plugin's REST session token (integrations/wordpress/host/site-client.ts fileUrl uses `t`). */
const TOKEN_PARAMS = new Set(["t", "token", "_wpnonce", "x-actioneditor-token"]);
const TOKEN_SHAPED = /^[a-f0-9]{64}$/i;
const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "0.0.0.0"]);

/**
 * The address the worker fetches a WordPress file from. It must be https on
 * the site's own origin, carry no credentials, and not carry the plugin's
 * REST session token (that token can do everything the plugin's routes do, and
 * the job's args are stored and handed to a worker). The site gives a
 * short-lived, read-only address for one attachment instead.
 */
export function hostSourceUrl(raw: unknown, siteUrl: string): { ok: true; url: string } | { ok: false; error: string } {
	if (typeof raw !== "string" || !raw.trim() || raw.length > 2048) return { ok: false, error: "url is required" };
	let u: URL;
	let site: URL;
	try {
		u = new URL(raw.trim());
		site = new URL(siteUrl);
	} catch {
		return { ok: false, error: "url is not a valid address" };
	}
	if (u.protocol !== "https:" || LOOPBACK_HOSTS.has(u.hostname)) {
		return { ok: false, error: "url must be an https address on the WordPress site" };
	}
	if (u.origin !== site.origin) return { ok: false, error: "url must be on the WordPress site that opened the editor" };
	if (u.username || u.password) return { ok: false, error: "url must not carry credentials" };
	for (const [key, value] of u.searchParams) {
		if (TOKEN_PARAMS.has(key.toLowerCase()) || TOKEN_SHAPED.test(value)) {
			return { ok: false, error: "url must not carry the site's session token; ask the site for a file link" };
		}
	}
	u.hash = "";
	return { ok: true, url: u.toString() };
}

export interface HostTranscript {
	text: string;
	words: unknown[];
	language: string | null;
	durationSec: number | null;
}

/** The transcript a host session's job wrote, or null. Only for (provider, file id) that passed {@link isOwnHostTranscript}. */
export async function readHostTranscript(
	supabase: SupabaseClient,
	provider: string,
	fileId: string,
): Promise<HostTranscript | null> {
	const { data, error } = await fileTranscriptRow(supabase, { provider, fileId }, "transcript_json");
	if (error || !data) return null;
	const doc = (data as { transcript_json?: Record<string, unknown> | null }).transcript_json;
	if (!doc || typeof doc !== "object") return null;
	return {
		text: typeof doc.text === "string" ? doc.text : "",
		words: Array.isArray(doc.words) ? doc.words : [],
		language: typeof doc.language === "string" ? doc.language : null,
		durationSec: typeof doc.duration_sec === "number" ? doc.duration_sec : null,
	};
}
