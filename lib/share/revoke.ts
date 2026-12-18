import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern, normalizeAuthEmail } from "@/lib/auth/app-user";

/**
 * Removing a collaborator, shared by every share surface (pipelines, projects,
 * avatars, objects, sets, storylines, voices, Product Lab offers, inspiration
 * libraries) and by their MCP tools.
 *
 * Two things this file exists for:
 *  1. A revoke can name the person by share id, user id or email.
 *     An email used to go straight into `.eq("id", …)` on a uuid column, and
 *     Postgres answered `invalid input syntax for type uuid: "a@b.com"`, which
 *     the routes and tools passed to the caller as a 500.
 *  2. A database error never reaches the caller as raw Postgres text: it is
 *     mapped to a sentence about the share and the matching HTTP status.
 */

export type PgLikeError =
	| { code?: string | null; message?: string | null; details?: string | null; hint?: string | null }
	| null
	| undefined;

export interface ShareDbErrorContext {
	/** Noun for the thing being shared: "pipeline", "project", "voice". */
	entity: string;
	/** What the caller passed to name the person, when it matters for the wording. */
	by?: "email" | "id";
}

/** Pure: a Postgres / PostgREST error as a caller-safe message and status. */
export function shareDbError(error: PgLikeError, ctx: ShareDbErrorContext): { status: number; error: string } {
	const code = (error?.code ?? "").toString();
	const message = (error?.message ?? "").toString();
	const entity = ctx.entity;
	if (code === "22P02" || /invalid input (syntax|value)/i.test(message)) {
		if (/enum/i.test(message)) {
			return { status: 400, error: `That role isn't available on this ${entity}.` };
		}
		return {
			status: 400,
			error:
				ctx.by === "email"
					? `That doesn't look like an email address. Pass the collaborator's email, user id, or the share id from the list.`
					: `That isn't a valid share id. Pass the collaborator's email, user id, or the share id from the list.`,
		};
	}
	if (code === "PGRST116") {
		return {
			status: 404,
			error:
				ctx.by === "email"
					? `No collaborator with that email on this ${entity}.`
					: `No collaborator with that id on this ${entity}.`,
		};
	}
	if (code === "23505") return { status: 409, error: `That person already has access to this ${entity}.` };
	if (code === "23503") return { status: 404, error: `That person or ${entity} no longer exists.` };
	if (code === "23502" || code === "23514") {
		return { status: 400, error: `That change isn't allowed on this ${entity}.` };
	}
	if (code === "42501" || /row-level security|permission denied/i.test(message)) {
		return { status: 403, error: `You don't have permission to change who can access this ${entity}.` };
	}
	if (code === "57014" || code === "40001" || code === "40P01" || /timeout|timed out/i.test(message)) {
		return { status: 503, error: `Sharing is busy right now. Try again in a moment.` };
	}
	return { status: 500, error: `Could not update sharing on this ${entity}. Try again.` };
}

/** A JSON Response for a share database error. Logs the raw error server-side. */
export function shareErrorResponse(error: PgLikeError, ctx: ShareDbErrorContext | string): Response {
	const c = typeof ctx === "string" ? { entity: ctx } : ctx;
	const mapped = shareDbError(error, c);
	if (mapped.status >= 500) console.error(`[share] ${c.entity}:`, error?.code, error?.message);
	return Response.json({ error: mapped.error }, { status: mapped.status });
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string | null | undefined): boolean {
	return typeof value === "string" && UUID_RE.test(value.trim());
}

export type RevokeTarget =
	| { kind: "empty" }
	| { kind: "email"; email: string }
	| { kind: "handle"; handle: string }
	| { kind: "id"; id: string };

/** Pure: what a revoke argument names. */
export function classifyRevokeTarget(raw: unknown): RevokeTarget {
	const value = typeof raw === "string" ? raw.trim() : "";
	if (!value) return { kind: "empty" };
	if (value.includes("@") && !value.startsWith("@")) return { kind: "email", email: normalizeAuthEmail(value) };
	if (value.startsWith("@")) return { kind: "handle", handle: value.slice(1) };
	return { kind: "id", id: value };
}

/** Where one share surface keeps its shares and invites. */
export interface ShareTableSpec {
	/** Noun used in messages: "pipeline". */
	entity: string;
	sharesTable: string;
	/** Column on both tables naming the shared thing: "pipeline_id". */
	entityColumn: string;
	/** Share row primary key, or null when the table has none (project_members). */
	shareIdColumn?: string | null;
	invitesTable?: string | null;
	/** Whether the invites table has an email column (pending email invites). */
	invitesHaveEmail?: boolean;
	/** Share roles a revoke must never remove (the project owner). */
	protectedRoles?: readonly string[];
}

export interface RevokedShare {
	id: string | null;
	userId: string;
	role: string | null;
}

export interface RevokedInvite {
	id: string;
	email: string | null;
	role: string | null;
}

export type RevokeResult =
	| {
			ok: true;
			matchedBy: "shareId" | "userId" | "email" | "inviteId";
			removedShares: RevokedShare[];
			revokedInvites: RevokedInvite[];
	  }
	| { ok: false; status: number; error: string };

type Rows = Array<Record<string, unknown>>;

function shareRows(rows: Rows | null | undefined, spec: ShareTableSpec): RevokedShare[] {
	return (rows ?? []).map((r) => ({
		id: spec.shareIdColumn === null ? null : ((r[spec.shareIdColumn ?? "id"] as string | undefined) ?? null),
		userId: r.user_id as string,
		role: (r.role as string | undefined) ?? null,
	}));
}

function inviteRows(rows: Rows | null | undefined): RevokedInvite[] {
	return (rows ?? []).map((r) => ({
		id: r.id as string,
		email: (r.email as string | null | undefined) ?? null,
		role: (r.role as string | undefined) ?? null,
	}));
}

/**
 * Removes one collaborator (or revokes one pending invite) from `entityId`.
 * `rawTarget` may be a share id, a user id, an invite id or an email. An email removes that person's share and revokes
 * any open invite sent to that address. Never creates a user and never
 * returns raw database text.
 */
export async function revokeCollaborator(
	supabase: SupabaseClient,
	spec: ShareTableSpec,
	entityId: string,
	rawTarget: unknown,
): Promise<RevokeResult> {
	const target = classifyRevokeTarget(rawTarget);
	const entity = spec.entity;
	const shareSelect = spec.shareIdColumn === null ? "user_id, role" : `${spec.shareIdColumn ?? "id"}, user_id, role`;
	const fail = (error: PgLikeError, by: "email" | "id"): RevokeResult => {
		const mapped = shareDbError(error, { entity, by });
		if (mapped.status >= 500) console.error(`[share] revoke ${entity}:`, error?.code, error?.message);
		return { ok: false, ...mapped };
	};

	const deleteSharesWhere = async (column: string, values: string[]) => {
		let q = supabase.from(spec.sharesTable).delete().eq(spec.entityColumn, entityId);
		q = values.length === 1 ? q.eq(column, values[0]) : q.in(column, values);
		for (const role of spec.protectedRoles ?? []) q = q.neq("role", role);
		return q.select(shareSelect);
	};

	if (target.kind === "empty") {
		return { ok: false, status: 400, error: "Pass the collaborator's email, user id, or the share id from the list." };
	}
	if (target.kind === "handle") {
		return {
			ok: false,
			status: 400,
			error: "To remove someone, pass their email, user id, or the share id from the list (not an @handle).",
		};
	}

	if (target.kind === "id") {
		const id = target.id;
		if (spec.shareIdColumn !== null) {
			const byId = await deleteSharesWhere(spec.shareIdColumn ?? "id", [id]);
			if (byId.error) return fail(byId.error, "id");
			if (byId.data?.length) {
				return { ok: true, matchedBy: "shareId", removedShares: shareRows(byId.data as unknown as Rows, spec), revokedInvites: [] };
			}
		}
		const byUser = await deleteSharesWhere("user_id", [id]);
		if (byUser.error) return fail(byUser.error, "id");
		if (byUser.data?.length) {
			return { ok: true, matchedBy: "userId", removedShares: shareRows(byUser.data as unknown as Rows, spec), revokedInvites: [] };
		}
		if (spec.invitesTable) {
			const inv = await supabase
				.from(spec.invitesTable)
				.update({ revoked_at: new Date().toISOString() })
				.eq(spec.entityColumn, entityId)
				.eq("id", id)
				.is("revoked_at", null)
				.is("used_at", null)
				.select(spec.invitesHaveEmail ? "id, email, role" : "id, role");
			if (inv.error) return fail(inv.error, "id");
			if (inv.data?.length) {
				return { ok: true, matchedBy: "inviteId", removedShares: [], revokedInvites: inviteRows(inv.data as unknown as Rows) };
			}
		}
		return {
			ok: false,
			status: 404,
			error: spec.invitesTable
				? `No collaborator or open invite with that id on this ${entity}.`
				: `No collaborator with that id on this ${entity}.`,
		};
	}

	// email: find the person, then their share, and revoke the open invites
	// sent to that address.
	const users = await supabase.from("users").select("id").ilike("email", emailLikePattern(target.email)).limit(5);
	if (users.error) return fail(users.error, "email");
	const userIds = ((users.data ?? []) as Rows).map((u) => u.id as string).filter(Boolean);

	let removedShares: RevokedShare[] = [];
	if (userIds.length) {
		const del = await deleteSharesWhere("user_id", userIds);
		if (del.error) return fail(del.error, "email");
		removedShares = shareRows(del.data as unknown as Rows, spec);
	}

	let revokedInvites: RevokedInvite[] = [];
	if (spec.invitesTable && spec.invitesHaveEmail) {
		const inv = await supabase
			.from(spec.invitesTable)
			.update({ revoked_at: new Date().toISOString() })
			.eq(spec.entityColumn, entityId)
			.ilike("email", emailLikePattern(target.email))
			.is("revoked_at", null)
			.is("used_at", null)
			.select("id, email, role");
		if (inv.error) return fail(inv.error, "email");
		revokedInvites = inviteRows(inv.data as unknown as Rows);
	}

	if (!removedShares.length && !revokedInvites.length) {
		return {
			ok: false,
			status: 404,
			error: `No collaborator with that email on this ${entity}.`,
		};
	}
	return {
		ok: true,
		matchedBy: "email",
		removedShares,
		revokedInvites,
	};
}

/** Share table layouts, one per surface. */
export const SHARE_SPECS = {
	pipeline: {
		entity: "pipeline",
		sharesTable: "pipeline_shares",
		entityColumn: "pipeline_id",
		invitesTable: "pipeline_invites",
		invitesHaveEmail: true,
	},
	avatar: {
		entity: "avatar",
		sharesTable: "avatar_shares",
		entityColumn: "avatar_id",
		invitesTable: "avatar_invites",
		invitesHaveEmail: true,
	},
	object: {
		entity: "object",
		sharesTable: "object_shares",
		entityColumn: "object_id",
		invitesTable: "object_invites",
		invitesHaveEmail: true,
	},
	set: {
		entity: "set",
		sharesTable: "set_shares",
		entityColumn: "set_id",
		invitesTable: "set_invites",
		invitesHaveEmail: true,
	},
	storyline: {
		entity: "storyline",
		sharesTable: "storyline_shares",
		entityColumn: "storyline_id",
		invitesTable: "storyline_invites",
		invitesHaveEmail: true,
	},
	voice: {
		entity: "voice",
		sharesTable: "cloned_voice_shares",
		entityColumn: "voice_id",
		invitesTable: "cloned_voice_invites",
		invitesHaveEmail: true,
	},
	productLabOffer: {
		entity: "offer",
		sharesTable: "product_lab_offer_shares",
		entityColumn: "offer_id",
		invitesTable: "product_lab_offer_invites",
		invitesHaveEmail: true,
	},
	inspirationLibrary: {
		entity: "library",
		sharesTable: "inspiration_library_shares",
		entityColumn: "library_id",
		invitesTable: "inspiration_library_invites",
		invitesHaveEmail: true,
	},
} as const satisfies Record<string, ShareTableSpec>;

/** Response body for a revoke failure. */
export function revokeFailureResponse(result: Extract<RevokeResult, { ok: false }>): Response {
	return Response.json({ error: result.error }, { status: result.status });
}

/** Pure: the first value that is an email, for routes that take `email` or an email in `id` / `inviteId`. */
export function emailTargetOf(...values: Array<string | null | undefined>): string | null {
	for (const v of values) {
		const t = classifyRevokeTarget(v);
		if (t.kind === "email") return t.email;
	}
	return null;
}

/** A 400 for an id parameter that is not a uuid (Postgres would answer 22P02), or null when it is fine. */
export function invalidShareIdResponse(value: string | null | undefined, entity: string): Response | null {
	if (value == null || isUuid(value)) return null;
	return Response.json(
		{
			error: `That isn't a valid share or invite id. To remove someone by email, pass email and the ${entity} id.`,
		},
		{ status: 400 },
	);
}
