import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern, isPlaceholderAuthEmail } from "@/lib/auth/app-user";

/**
 * Share-aware access checks for `public.pipeline_configs` (media pipelines).
 *
 * The pipeline owner is `pipeline_configs.user_id` (the internal users.id,
 * stored as text). Additional users are granted access through
 * `pipeline_shares` at `viewer` (read-only review) or `editor`
 * (generate / approve / schedule) level.
 *
 * Routes that were historically scoped with `.eq("user_id", userId)` should
 * resolve the *owner* via {@link assertPipelineAccess} and operate against the
 * owner's rows, so a shared pipeline's queue, posting rules, and storage all
 * stay attributed to the owner regardless of which collaborator acted.
 */

export type PipelineRole = "owner" | "editor" | "viewer";

const ROLE_RANK: Record<PipelineRole, number> = {
	viewer: 1,
	editor: 2,
	owner: 3,
};

export interface PipelineMembership {
	role: PipelineRole;
	/** Internal users.id of the pipeline owner. */
	ownerId: string;
	pipelineId: string;
}

export class PipelineAccessError extends Error {
	readonly status: number;
	constructor(message: string, status = 403) {
		super(message);
		this.name = "PipelineAccessError";
		this.status = status;
	}
}

function normalizeRole(raw: unknown): PipelineRole | null {
	if (raw === "owner" || raw === "editor" || raw === "viewer") return raw;
	return null;
}

/**
 * Resolve the actor's role on `pipelineId`, plus the pipeline owner's user id.
 * Returns `null` when the pipeline doesn't exist or the user has no access.
 */
export async function getPipelineMembership(
	supabase: SupabaseClient,
	pipelineId: string,
	userId: string,
): Promise<PipelineMembership | null> {
	if (!pipelineId || !userId) return null;

	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("id, user_id")
		.eq("id", pipelineId)
		.maybeSingle();

	if (!pipeline?.id) return null;

	const ownerId = pipeline.user_id as string;
	const base = {
		ownerId,
		pipelineId: pipeline.id as string,
	};

	if (ownerId === userId) {
		return { role: "owner", ...base };
	}

	const { data: share } = await supabase
		.from("pipeline_shares")
		.select("role")
		.eq("pipeline_id", pipelineId)
		.eq("user_id", userId)
		.maybeSingle();

	const role = normalizeRole(share?.role);
	if (!role) return null;
	return { role, ...base };
}

/**
 * Throw `PipelineAccessError` (404/403) if the user can't act on `pipelineId`
 * at the requested role. Returns the resolved membership on success.
 */
export async function assertPipelineAccess(
	supabase: SupabaseClient,
	pipelineId: string,
	userId: string,
	required: PipelineRole = "viewer",
): Promise<PipelineMembership> {
	const membership = await getPipelineMembership(supabase, pipelineId, userId);
	if (!membership) {
		throw new PipelineAccessError("Pipeline not found", 404);
	}
	if (ROLE_RANK[membership.role] < ROLE_RANK[required]) {
		throw new PipelineAccessError(`Requires ${required} role on pipeline`, 403);
	}
	return membership;
}

export function roleSatisfies(actor: PipelineRole, required: PipelineRole): boolean {
	return ROLE_RANK[actor] >= ROLE_RANK[required];
}

/** For a finished job: the pipeline it names is one its account may change. */
export async function mayEditPipeline(supabase: SupabaseClient, pipelineId: string, userId: string): Promise<boolean> {
	const membership = await getPipelineMembership(supabase, pipelineId, userId);
	return membership != null && roleSatisfies(membership.role, "editor");
}

export interface QueueActor {
	/**
	 * The internal users.id that owns the queue rows. Equals the caller for
	 * owned pipelines; the pipeline owner when the caller is a collaborator.
	 * Routes should scope `pipeline_queue` / `posting_rules` to this id so all
	 * data stays attributed to the owner.
	 */
	effectiveUserId: string;
	role: PipelineRole;
	isShared: boolean;
}

/**
 * Resolve who a pipeline's queue rows belong to for the acting user, enforcing
 * `required` role. Throws `PipelineAccessError` on missing pipeline or
 * insufficient role. When `pipelineId` is null the caller acts only on their
 * own rows (no sharing context available).
 */
export async function resolvePipelineQueueActor(
	supabase: SupabaseClient,
	pipelineId: string | null | undefined,
	userId: string,
	required: PipelineRole = "viewer",
): Promise<QueueActor> {
	if (!pipelineId) {
		return { effectiveUserId: userId, role: "owner", isShared: false };
	}
	const membership = await assertPipelineAccess(supabase, pipelineId, userId, required);
	return {
		effectiveUserId: membership.ownerId,
		role: membership.role,
		isShared: membership.role !== "owner",
	};
}

export interface SharedPipelineEntry {
	id: string;
	owner_id: string;
	role: PipelineRole;
}

/**
 * Return pipelines shared *with* `userId` (excludes ones they own). Used to
 * augment the owned list so collaborators see shared pipelines too.
 */
export async function listSharedPipelines(
	supabase: SupabaseClient,
	userId: string,
): Promise<SharedPipelineEntry[]> {
	if (!userId) return [];

	const { data, error } = await supabase
		.from("pipeline_shares")
		.select("role, pipeline:pipeline_id(id, user_id)")
		.eq("user_id", userId);

	if (error) throw new PipelineAccessError(error.message, 500);

	const out: SharedPipelineEntry[] = [];
	for (const row of data ?? []) {
		const p = Array.isArray(row.pipeline) ? row.pipeline[0] : row.pipeline;
		if (!p?.id) continue;
		const role = normalizeRole(row.role);
		if (!role) continue;
		out.push({
			id: p.id as string,
			owner_id: p.user_id as string,
			role,
		});
	}
	return out;
}

/* ------------------------------------------------------------------ */
/*  Pipeline invites (pending email + shareable link)                  */
/* ------------------------------------------------------------------ */

export interface PipelineInviteRow {
	id: string;
	pipeline_id: string;
	role: Exclude<PipelineRole, "owner">;
	token: string;
	email: string | null;
	created_by: string | null;
	expires_at: string | null;
	created_at: string;
}

/**
 * Convert any pending email invites addressed to this user into real
 * `pipeline_shares` rows. Called on sign-in / pipeline load so an invited
 * person sees the shared pipeline as soon as they log in with a matching email.
 *
 * Best-effort: never throws (a failure here must not break the pipeline list).
 */
export async function resolvePendingPipelineInvites(
	supabase: SupabaseClient,
	userId: string,
): Promise<void> {
	if (!userId) return;
	try {
		const { data: user } = await supabase
			.from("users")
			.select("email")
			.eq("id", userId)
			.maybeSingle();

		const email = (user?.email as string | null)?.trim().toLowerCase();
		// Placeholder emails never match a real invite.
		if (!email || isPlaceholderAuthEmail(email)) return;

		const nowIso = new Date().toISOString();
		const { data: invites } = await supabase
			.from("pipeline_invites")
			.select("id, pipeline_id, role, created_by, expires_at")
			.ilike("email", emailLikePattern(email))
			.is("used_at", null)
			.is("revoked_at", null);

		for (const invite of invites ?? []) {
			if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
				continue;
			}
			const role = invite.role === "editor" ? "editor" : "viewer";
			// Loaded here: it asks lib/media/access.ts, which reads the pipelines this file guards.
			const { closeForeignNames } = await import("@/lib/pipeline/selection-names");
			await closeForeignNames(supabase, [invite.pipeline_id as string]);
			await supabase
				.from("pipeline_shares")
				.upsert(
					{
						pipeline_id: invite.pipeline_id,
						user_id: userId,
						role,
						added_by: (invite.created_by as string | null) ?? userId,
					},
					{ onConflict: "pipeline_id,user_id", ignoreDuplicates: true },
				);
			await supabase
				.from("pipeline_invites")
				.update({ used_at: nowIso, used_by: userId })
				.eq("id", invite.id);
		}
	} catch (e) {
		console.warn("[pipeline-access] resolvePendingPipelineInvites failed:", e);
	}
}

/**
 * List active (unused, unrevoked, unexpired) invites for a pipeline, for the
 * owner's share-management UI. Returns pending email invites and open links.
 */
export async function listPipelineInvites(
	supabase: SupabaseClient,
	pipelineId: string,
): Promise<PipelineInviteRow[]> {
	if (!pipelineId) return [];
	const { data, error } = await supabase
		.from("pipeline_invites")
		.select("id, pipeline_id, role, token, email, created_by, expires_at, created_at")
		.eq("pipeline_id", pipelineId)
		.is("used_at", null)
		.is("revoked_at", null)
		.order("created_at", { ascending: true });

	if (error) throw new PipelineAccessError(error.message, 500);

	const now = Date.now();
	return (data ?? [])
		.filter((r) => !r.expires_at || new Date(r.expires_at as string).getTime() >= now)
		.map((r) => ({
			id: r.id as string,
			pipeline_id: r.pipeline_id as string,
			role: (r.role === "editor" ? "editor" : "viewer") as Exclude<PipelineRole, "owner">,
			token: r.token as string,
			email: (r.email as string | null) ?? null,
			created_by: (r.created_by as string | null) ?? null,
			expires_at: (r.expires_at as string | null) ?? null,
			created_at: r.created_at as string,
		}));
}
