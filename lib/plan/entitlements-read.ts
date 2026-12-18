/**
 * Server-side reader for feature entitlements (`user_entitlements`, written by
 * the sync in `lib/plan/entitlements.ts`).
 *
 * Gates call {@link requireFeature}. Plans are enforced unless
 * `ENTITLEMENTS_ENFORCE=0`, which runs shadow mode: a missing feature is logged
 * as a would-deny and the request is allowed, so the job → tier mapping can be
 * checked against real traffic before anyone is turned away.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	type Feature,
	FEATURES,
	FREE_GRANTS,
	grantsHaveFeature,
	mergeGrants,
	type PlanGrants,
	LEGACY_STARTER_GRANTS,
	STARTER_GRANTS,
	upgradeProductsForFeature,
} from "@/lib/plan/grants";
import type { TrialBucket } from "@/lib/job/requirements";
import { siteSettings } from "@/lib/site/settings";
import { getServiceSupabase } from "@/lib/supabase/service";
import { BACKGROUND_REQUEST_HEADER, formatTrialNote, TRIAL_NOTE_HEADER } from "@/lib/plan/upgrade-offers";

export interface Entitlements extends PlanGrants {
	userId: string;
	storagePoolOwnerId: string | null;
	uploadsBlocked: boolean;
	trialEligible: boolean;
	/** End of a downgrade grace window, while it lasts. */
	graceUntil: string | null;
}

/** HTTP 402 body the editor turns into an upgrade prompt. */
export interface UpgradeRequiredBody {
	error: string;
	upgrade: {
		feature: Feature;
		productIds: readonly string[];
		/** Set when the free trial credits for this were used up. */
		trial?: { bucket: TrialBucket; remaining: number };
	};
}

export class UpgradeRequiredError extends Error {
	readonly status = 402;
	constructor(
		readonly feature: Feature,
		readonly trial?: { bucket: TrialBucket; remaining: number; resetsAt?: string },
	) {
		super(
			trial
				? `You've used your free ${feature === "comfy" ? "generations" : "cloud credits"} for this month. It needs a plan with ${feature}`
				: `This needs a plan with ${feature}`,
		);
		this.name = "UpgradeRequiredError";
	}

	toBody(): UpgradeRequiredBody {
		return {
			error: this.message,
			upgrade: {
				feature: this.feature,
				productIds: upgradeProductsForFeature(this.feature),
				...(this.trial ? { trial: this.trial } : {}),
			},
		};
	}

	toResponse(): Response {
		return Response.json(this.toBody(), { status: this.status });
	}
}

/** Enforced unless `ENTITLEMENTS_ENFORCE=0` (shadow mode): an install that sets nothing enforces its plans. */
export function entitlementsEnforced(): boolean {
	return process.env.ENTITLEMENTS_ENFORCE?.trim() !== "0";
}

interface EntitlementRow {
	features: unknown;
	permanent_features: unknown;
	max_storage_bytes: number | string | null;
	max_hosted_social_accounts: number | null;
	storage_pool_owner_id: string | null;
	grace_tier: string | null;
	grace_until: string | null;
	uploads_blocked: boolean | null;
	trial_eligible: boolean | null;
}

function toFeatures(raw: unknown): Feature[] {
	if (!Array.isArray(raw)) return [];
	return raw.filter((v): v is Feature => (FEATURES as readonly string[]).includes(v));
}

/** Pure: a stored row (or its absence) to effective entitlements at `now`. */
export function entitlementsFromRow(
	userId: string,
	row: EntitlementRow | null,
	legacyHasUpgraded: boolean,
	now: number = Date.now(),
): Entitlements {
	if (!row) {
		// Not synced yet: read the legacy paid bit, which every paid SKU sets.
		const grants = legacyHasUpgraded ? LEGACY_STARTER_GRANTS : FREE_GRANTS;
		return {
			...grants,
			userId,
			storagePoolOwnerId: null,
			uploadsBlocked: false,
			// Monthly credits: every account without cloud processing has them.
			trialEligible: !grants.features.includes("cloud_compute"),
			graceUntil: null,
		};
	}
	const inGrace =
		row.grace_tier === "starter" &&
		row.grace_until !== null &&
		Date.parse(row.grace_until) > now;
	const stored: PlanGrants = {
		features: toFeatures(row.features),
		maxStorageBytes: Number(row.max_storage_bytes ?? FREE_GRANTS.maxStorageBytes),
		maxHostedSocialAccounts: row.max_hosted_social_accounts,
		storagePooled: row.storage_pool_owner_id !== null,
		maxSeats: 1,
	};
	const grants = mergeGrants(
		[stored, inGrace ? STARTER_GRANTS : null],
		toFeatures(row.permanent_features),
	);
	return {
		...grants,
		userId,
		storagePoolOwnerId: row.storage_pool_owner_id,
		uploadsBlocked: row.uploads_blocked === true,
		// Monthly credits: every account without cloud processing has them, a
		// downgraded one too (`trial_eligible` is legacy and no longer read).
		trialEligible: !grants.features.includes("cloud_compute"),
		graceUntil: inGrace ? row.grace_until : null,
	};
}

const CACHE_TTL_MS = 15_000;
const cache = new Map<string, { at: number; value: Entitlements }>();

export async function getEntitlements(
	userId: string,
	supabase: SupabaseClient = getServiceSupabase(),
): Promise<Entitlements> {
	const hit = cache.get(userId);
	if (hit && Date.now() - hit.at < CACHE_TTL_MS) return withSiteCredits(hit.value);
	const [{ data: row, error: rowError }, { data: user, error: userError }] = await Promise.all([
		supabase
			.from("user_entitlements")
			.select(
				"features, permanent_features, max_storage_bytes, max_hosted_social_accounts, storage_pool_owner_id, grace_tier, grace_until, uploads_blocked, trial_eligible",
			)
			.eq("user_id", userId)
			.maybeSingle(),
		supabase.from("users").select("has_upgraded").eq("id", userId).maybeSingle(),
	]);
	// Throw rather than read an outage as Free: gates catch this and allow.
	const readError = rowError ?? userError;
	if (readError) throw new Error(`entitlements read failed: ${readError.message}`);
	const value = entitlementsFromRow(
		userId,
		(row as EntitlementRow | null) ?? null,
		(user as { has_upgraded?: boolean } | null)?.has_upgraded === true,
	);
	cache.set(userId, { at: Date.now(), value });
	return withSiteCredits(value);
}

/**
 * Monthly cloud credits only while the site gives them (`freeCloudCredits` on the site page,
 * lib/site/settings.ts). Applied after the cache, so switching them off takes effect at once.
 */
function withSiteCredits(value: Entitlements): Entitlements {
	return value.trialEligible && !siteSettings().freeCloudCredits ? { ...value, trialEligible: false } : value;
}

/** Drop the cached read, e.g. right after a checkout resync. */
export function clearEntitlementsCache(userId?: string): void {
	if (userId) cache.delete(userId);
	else {
		cache.clear();
		payers.clear();
	}
}

/** Throws when entitlements cannot be read; gates treat that as allowed. */
export async function hasFeature(userId: string, feature: Feature): Promise<boolean> {
	return grantsHaveFeature(await getEntitlements(userId), feature);
}

const PAYER_TTL_MS = 5 * 60_000;
const payers = new Map<string, { at: number; ownerId: string | null }>();

/**
 * The owner of a pipeline `userId` was given a share of (`pipeline_shares`,
 * a teammate's `via_team` row included), cached briefly. Null when the user
 * has no share of it: naming a pipeline is not membership, so a paid
 * stranger's pipeline id covers nothing.
 */
async function sharedPipelineOwner(pipelineId: string, userId: string): Promise<string | null> {
	const key = `${pipelineId}:${userId}`;
	const hit = payers.get(key);
	if (hit && Date.now() - hit.at < PAYER_TTL_MS) return hit.ownerId;
	const supabase = getServiceSupabase();
	const [{ data: pipeline, error: pipelineError }, { data: share, error: shareError }] = await Promise.all([
		supabase.from("pipeline_configs").select("user_id").eq("id", pipelineId).maybeSingle(),
		supabase
			.from("pipeline_shares")
			.select("pipeline_id")
			.eq("pipeline_id", pipelineId)
			.eq("user_id", userId)
			.maybeSingle(),
	]);
	const readError = pipelineError ?? shareError;
	if (readError) throw new Error(`pipeline payer read failed: ${readError.message}`);
	const owner = (pipeline as { user_id?: string | null } | null)?.user_id ?? null;
	const ownerId = owner && share ? owner : null;
	if (payers.size > 5_000) payers.clear();
	payers.set(key, { at: Date.now(), ownerId });
	return ownerId;
}

/** The pipeline a piece of work belongs to, whose owner's plan pays. */
export interface WorkScope {
	pipelineId?: string | null;
}

/**
 * Whether work by `userId` is covered. In a pipeline someone else owns and
 * shared with the user, the owner's plan pays, so a free member of a paid
 * owner's pipeline is covered; a pipeline id alone, without a share, is not.
 */
export async function hasFeatureFor(
	userId: string,
	feature: Feature,
	scope: WorkScope = {},
): Promise<boolean> {
	if (await hasFeature(userId, feature)) return true;
	const pipelineId = scope.pipelineId?.trim();
	if (!pipelineId) return false;
	const ownerId = await sharedPipelineOwner(pipelineId, userId);
	return !!ownerId && ownerId !== userId && (await hasFeature(ownerId, feature));
}

/** Crons ask about the same owner every tick: log each gate once per half hour. */
const WOULD_DENY_LOG_TTL_MS = 30 * 60_000;
const wouldDenyLogged = new Map<string, number>();

function logWouldDeny(userId: string, feature: Feature, where: string): void {
	const key = `${userId}:${feature}:${where}`;
	const now = Date.now();
	const at = wouldDenyLogged.get(key);
	if (at && now - at < WOULD_DENY_LOG_TTL_MS) return;
	if (wouldDenyLogged.size > 5_000) wouldDenyLogged.clear();
	wouldDenyLogged.set(key, now);
	console.info("[entitlements] would deny", { userId, feature, where });
}

/**
 * Throw {@link UpgradeRequiredError} when the user lacks `feature`. In shadow
 * mode it only logs. `where` names the gate in that log.
 */
export async function requireFeature(
	userId: string,
	feature: Feature,
	where: string,
	opts: WorkScope = {},
): Promise<void> {
	try {
		if (await hasFeatureFor(userId, feature, opts)) return;
	} catch (err) {
		// An outage must not turn paying users away.
		console.warn("[entitlements] read failed; allowing", { userId, feature, where }, err);
		return;
	}
	if (!entitlementsEnforced()) {
		logWouldDeny(userId, feature, where);
		return;
	}
	throw new UpgradeRequiredError(feature);
}

/**
 * For route handlers: the 402 upgrade response when `feature` is missing and
 * enforcement is on, otherwise `null` (shadow mode logs and continues).
 */
export async function featureGate(
	userId: string,
	feature: Feature,
	where: string,
	opts: WorkScope = {},
): Promise<Response | null> {
	try {
		await requireFeature(userId, feature, where, opts);
		return null;
	} catch (err) {
		if (err instanceof UpgradeRequiredError) return err.toResponse();
		throw err;
	}
}

/**
 * For crons and background work: whether to go ahead for this owner. Shadow
 * mode logs the would-skip and returns true.
 */
export async function featureAllowed(
	userId: string,
	feature: Feature,
	where: string,
	opts: WorkScope = {},
): Promise<boolean> {
	try {
		await requireFeature(userId, feature, where, opts);
		return true;
	} catch (err) {
		if (err instanceof UpgradeRequiredError) return false;
		throw err;
	}
}

function idParam(value: unknown): string | null {
	return typeof value === "string" && value.trim() ? value.trim() : null;
}

/**
 * The pipeline a request is for, from its query string or JSON body. Reads a clone, so the handler can still read the body itself.
 */
export async function workScopeOf(request: Request): Promise<WorkScope> {
	const url = new URL(request.url);
	let body: Record<string, unknown> = {};
	if (request.headers.get("content-type")?.includes("application/json")) {
		try {
			const parsed = (await request.clone().json()) as unknown;
			if (parsed && typeof parsed === "object") body = parsed as Record<string, unknown>;
		} catch {
			// The handler reports a bad body itself.
		}
	}
	return {
		pipelineId: idParam(url.searchParams.get("pipelineId")) ?? idParam(body.pipelineId),
	};
}

/** Requests a trial credit let through, so the handler can say so in its response. */
const trialAdmissions = new WeakMap<Request, { bucket: TrialBucket; remaining: number; limit: number }>();

/**
 * {@link featureGate} with the owner of the request's pipeline counted. With `trial`, a Free account that still has credits in that bucket
 * gets through; the job spends the credit when a machine picks it up. A
 * background request (nobody clicked) never uses a credit. Pass the success
 * response through {@link withTrialNote} so the editor can show what is left.
 */
export async function featureGateForRequest(
	request: Request,
	userId: string,
	feature: Feature,
	where: string,
	opts: { trial?: TrialBucket } = {},
): Promise<Response | null> {
	const denied = await featureGate(userId, feature, where, await workScopeOf(request));
	if (!denied || !opts.trial) return denied;
	if (request.headers.get(BACKGROUND_REQUEST_HEADER) === "1") return denied;
	// From here the account is known not to be covered and gates enforce, so
	// a failed credit read refuses: only paid or unknown accounts fail open.
	try {
		// Lazy: trial-credits reads entitlements from this module.
		const { requestIp, trialAdmission } = await import("@/lib/plan/trial-credits");
		const admitted = await trialAdmission(userId, opts.trial, { ip: requestIp(request) });
		if (admitted) {
			trialAdmissions.set(request, { bucket: opts.trial, ...admitted });
			return null;
		}
	} catch (err) {
		console.warn("[entitlements] trial read failed; refusing an uncovered account", { userId, where }, err);
		return denied;
	}
	// "You've used your free credits" only for an account that has them: a
	// paid plan without this feature (a lifetime plan has cloud, not Comfy) never did.
	try {
		if (!(await getEntitlements(userId)).trialEligible) return denied;
	} catch {
		return denied;
	}
	let resetsAt: string | undefined;
	try {
		const { trialResetsAt } = await import("@/lib/plan/trial-credits");
		resetsAt = (await trialResetsAt(userId)) ?? undefined;
	} catch {
		/* the prompt just omits the date */
	}
	return new UpgradeRequiredError(feature, { bucket: opts.trial, remaining: 0, ...(resetsAt ? { resetsAt } : {}) }).toResponse();
}

/**
 * Mark a successful response to a request a trial credit let through
 * ({@link TRIAL_NOTE_HEADER}), so the browser can count it down and tell the
 * user. Other responses pass unchanged.
 */
export function withTrialNote(request: Request, response: Response): Response {
	const admitted = trialAdmissions.get(request);
	if (!admitted || !response.ok) return response;
	response.headers.set(
		TRIAL_NOTE_HEADER,
		formatTrialNote({ ...admitted, remaining: Math.max(admitted.remaining - 1, 0) }),
	);
	return response;
}
