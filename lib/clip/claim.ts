/**
 * clip-claim.ts — Cross-device per-clip claim helpers.
 *
 * Multiple devices/tabs can run generation for the same source video. Before a
 * device spends time rendering a clip it "claims" it via the pipeline_queue API,
 * which is backed by a unique index on (user_id, clip_key). Exactly one device
 * wins each clip; the others skip it. A heartbeat keeps the claim alive during a
 * long export so a crashed/closed device's clip becomes reclaimable later.
 *
 * The claimed row starts in status "trimming" and is promoted to "reviewing"
 * once the export + upload finish (or to "failed" if generation errors out).
 */

/**
 * A stable-per-tab device id used to label which device claimed a clip, so the
 * UI can show "being generated on another device". Persisted in sessionStorage
 * (per tab) and falls back to an ephemeral id when storage is unavailable.
 *
 * A hidden editor-session iframe is a separate JS realm but *shares its parent's
 * `sessionStorage`, so it would otherwise answer with the parent's device id and
 * both realms would look like one device to the job queue. Such a realm is
 * launched with `?__realm=dev_…` in its URL and uses that instead.
 *
 * Gated on the URL actually carrying `__realm`: this id is also the clip-claim
 * identity, and giving the main realm a new one mid-session would make the UI
 * report its own clips as "being generated on another device".
 */
let cachedDeviceId: string | null = null;
export function getDeviceId(): string {
	if (cachedDeviceId) return cachedDeviceId;
	const realmId = realmDeviceIdFromUrl();
	if (realmId) {
		cachedDeviceId = realmId;
		return realmId;
	}
	try {
		const KEY = "ec_device_id";
		const existing = sessionStorage.getItem(KEY);
		if (existing) {
			cachedDeviceId = existing;
			return existing;
		}
		const id = `dev_${crypto.randomUUID().slice(0, 8)}`;
		sessionStorage.setItem(KEY, id);
		cachedDeviceId = id;
		return id;
	} catch {
		cachedDeviceId = `dev_${Math.random().toString(36).slice(2, 10)}`;
		return cachedDeviceId;
	}
}

/** The device id a session realm was launched with, if this is one. */
function realmDeviceIdFromUrl(): string | null {
	if (typeof window === "undefined") return null;
	try {
		const raw = new URL(window.location.href).searchParams.get("__realm");
		const id = (raw ?? "").trim();
		return /^dev_[A-Za-z0-9_-]{4,40}$/.test(id) ? id : null;
	} catch {
		return null;
	}
}

/** A fresh per-realm device id, for the host spawning a session realm. */
export function newRealmDeviceId(): string {
	const rand =
		typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
			? crypto.randomUUID().slice(0, 8)
			: Math.random().toString(36).slice(2, 10);
	return `dev_${rand}`;
}

/**
 * Stable identifier for a source file. Prefer the provider file id (stable
 * across sessions); fall back to the URL only when no provider id is available.
 */
export function sourceKeyFor(opts: {
	provider?: string;
	fileId?: string;
	sourceVideoUrl: string;
}): string {
	if (opts.provider && opts.fileId) return `${opts.provider}:${opts.fileId}`;
	return opts.sourceVideoUrl;
}

/**
 * Deterministic per-clip key shared by all devices. Rounds times to the
 * millisecond to avoid float-equality mismatches between machines.
 */
export async function computeClipKey(opts: {
	sourceKey: string;
	pipelineId?: string | null;
	startSec: number;
	endSec: number;
	ratio: string;
	/**
	 * Optional uniqueness token used when a user deliberately recreates a clip
	 * that was previously made / is in-flight elsewhere. A non-empty value yields
	 * a brand-new clip_key, so the recreate inserts a SEPARATE row instead of
	 * colliding on the (user_id, clip_key) unique index. Omitted (the default)
	 * keeps the key identical to before, so all existing dedup behavior is
	 * unchanged.
	 */
	recreateNonce?: string;
}): Promise<string> {
	const parts: Array<string | number> = [
		opts.sourceKey,
		opts.pipelineId ?? "",
		Math.round(opts.startSec * 1000),
		Math.round(opts.endSec * 1000),
		opts.ratio || "source",
	];
	// Only append when present, so the hash is byte-for-byte identical to the
	// pre-existing format when no nonce is supplied (backward compatible).
	if (opts.recreateNonce) parts.push(opts.recreateNonce);
	const raw = parts.join("|");

	const bytes = new TextEncoder().encode(raw);
	const digest = await crypto.subtle.digest("SHA-1", bytes);
	return Array.from(new Uint8Array(digest))
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
}

/** A pipeline_queue row as returned by the clip-key lookup. */
export interface ExistingClipRow {
	id: string;
	status: string;
	claimed_by?: string | null;
	claimed_at?: string | null;
	trimmed_video_url?: string | null;
	clip_title?: string | null;
	[key: string]: unknown;
}

/** Statuses that mean the clip has already been produced (not just attempted). */
export const TERMINAL_CLIP_STATUSES = new Set([
	"reviewing",
	"approved",
	"scheduled",
	"posting",
	"posted",
]);

/**
 * How long a clip claim stays "fresh" without a heartbeat before another device
 * may reclaim it. Single source of truth shared by the client pre-check
 * (findClipConflict) and the server claim logic (app/api/pipeline-queue).
 */
export const CLAIM_LEASE_MS = 15 * 60 * 1000;

export type ClipConflict =
	| { kind: "previously-made"; row: ExistingClipRow }
	| { kind: "in-flight-elsewhere"; row: ExistingClipRow }
	| null;

/**
 * Look up existing pipeline_queue row(s) for one or more clip_keys (no side
 * effects) and classify whether manually generating would duplicate prior /
 * in-flight work. Pass every clip_key the generation would produce (e.g. one
 * per reframe ratio variant) so the warning can't be missed for a non-first
 * ratio. Returns null when there's nothing to warn about (no row, or only a
 * failed / stale row that would be reclaimed anyway). Prefers a "previously
 * made" conflict over an "in-flight elsewhere" one.
 */
export async function findClipConflict(params: {
	clipKeys: string[];
	myDeviceId: string;
}): Promise<ClipConflict> {
	const keys = Array.from(new Set(params.clipKeys.filter(Boolean)));
	if (keys.length === 0) return null;
	try {
		const qs = new URLSearchParams({ clipKey: keys.join(",") });
		const res = await fetch(`/api/pipeline-queue?${qs}`, { credentials: "include" });
		if (!res.ok) return null;
		const data = (await res.json()) as { items?: ExistingClipRow[] };
		const rows = data.items ?? [];
		if (rows.length === 0) return null;

		// Prefer a terminal (already-produced) row across all keys.
		const made = rows.find((r) => TERMINAL_CLIP_STATUSES.has(r.status));
		if (made) return { kind: "previously-made", row: made };

		// Otherwise, an in-progress row with a fresh lease owned by another device.
		const now = Date.now();
		const busy = rows.find((r) => {
			if (r.status !== "pending" && r.status !== "trimming") return false;
			if (!r.claimed_at) return false;
			const fresh = now - new Date(r.claimed_at).getTime() < CLAIM_LEASE_MS;
			return fresh && !!r.claimed_by && r.claimed_by !== params.myDeviceId;
		});
		if (busy) return { kind: "in-flight-elsewhere", row: busy };

		return null;
	} catch {
		// Network/parse error — don't block generation on the pre-check.
		return null;
	}
}

export interface ClaimResult {
	claimed: boolean;
	item?: { id: string } & Record<string, unknown>;
	claimToken?: string;
}

/** Attempt to claim a clip. Returns `{ claimed: false }` if another device owns it. */
export async function claimClip(params: {
	clipKey: string;
	pipelineId?: string | null;
	sourceVideoUrl: string;
	sourceVideoName?: string;
	startSec: number;
	endSec: number;
	clipTitle?: string;
	clipScore?: number;
	clipReason?: string;
	suggestedPlatform?: string;
	socialMeta?: Record<string, unknown>;
	claimedBy?: string;
}): Promise<ClaimResult> {
	const res = await fetch("/api/pipeline-queue", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			claim: true,
			clipKey: params.clipKey,
			pipelineId: params.pipelineId,
			sourceVideoUrl: params.sourceVideoUrl,
			sourceVideoName: params.sourceVideoName,
			startSec: params.startSec,
			endSec: params.endSec,
			clipTitle: params.clipTitle,
			clipScore: params.clipScore,
			clipReason: params.clipReason,
			suggestedPlatform: params.suggestedPlatform,
			socialMeta: params.socialMeta ?? {},
			claimedBy: params.claimedBy,
		}),
	});

	if (!res.ok) {
		// Treat a server error as "not claimed" so the caller skips rather than
		// risks a duplicate; it will be retried on a later run.
		console.warn(`[clip-claim] claim request failed (${res.status})`);
		return { claimed: false };
	}
	return (await res.json()) as ClaimResult;
}

/**
 * Start a heartbeat that keeps the claim lease fresh during a long export.
 * Returns a stop function; call it when the clip finishes or errors.
 * `onLost` fires if the server reports the claim was taken over (409).
 */
export function startClaimHeartbeat(
	id: string,
	claimToken: string,
	onLost?: () => void,
	intervalMs = 60_000,
): () => void {
	let stopped = false;
	const timer = setInterval(async () => {
		if (stopped) return;
		try {
			const res = await fetch("/api/pipeline-queue", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				credentials: "include",
				body: JSON.stringify({ id, claimToken, heartbeat: true }),
			});
			if (res.status === 409 && onLost) onLost();
		} catch {
			/* transient network error — next tick will retry */
		}
	}, intervalMs);

	return () => {
		stopped = true;
		clearInterval(timer);
	};
}

/** Promote a claimed clip to "reviewing" with its generated output. */
export async function finalizeClaim(params: {
	id: string;
	claimToken: string;
	trimmedVideoUrl: string;
	templateId?: string;
	socialMeta: Record<string, unknown>;
	clipTitle?: string;
}): Promise<{ ok: boolean; claimLost?: boolean; item?: Record<string, unknown> }> {
	const res = await fetch("/api/pipeline-queue", {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		credentials: "include",
		body: JSON.stringify({
			id: params.id,
			claimToken: params.claimToken,
			status: "reviewing",
			trimmedVideoUrl: params.trimmedVideoUrl,
			templateId: params.templateId,
			socialMeta: params.socialMeta,
			clipTitle: params.clipTitle,
		}),
	});
	if (res.status === 409) return { ok: false, claimLost: true };
	if (!res.ok) return { ok: false };
	const json = await res.json();
	const { keepStill } = await import("./still");
	await keepStill(params.id, params.trimmedVideoUrl);
	return { ok: true, item: json.item };
}

/** Release a claim after a failure so another attempt can pick it up. */
export async function releaseClaim(params: {
	id: string;
	claimToken: string;
	error?: string;
}): Promise<void> {
	try {
		await fetch("/api/pipeline-queue", {
			method: "PATCH",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			body: JSON.stringify({
				id: params.id,
				claimToken: params.claimToken,
				status: "failed",
				error: params.error ?? "Generation failed",
			}),
		});
	} catch {
		/* best-effort; lease will expire and allow reclaim */
	}
}
