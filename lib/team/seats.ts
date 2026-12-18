import type { SupabaseClient } from "@supabase/supabase-js";
import { generateInviteToken } from "@/lib/auth/invite-token";
import { resolveUserIdentifier } from "@/lib/share/members";
import { teamInviteBlockedReason } from "@/lib/team/seat-cap";

export { teamInviteBlockedReason } from "@/lib/team/seat-cap";

export type TeamRole = "owner" | "member";

export interface TeamRow {
	id: string;
	owner_user_id: string;
	max_seats: number;
}

export interface TeamMemberRow {
	team_id: string;
	user_id: string;
	role: TeamRole;
	invited_by: string | null;
	accepted_at: string;
	user: {
		id: string;
		name: string | null;
		email: string | null;
	};
}

export interface TeamInviteRow {
	id: string;
	team_id: string;
	token: string;
	identifier_hint: string | null;
	expires_at: string | null;
	created_at: string;
}

export async function getTeamForOwner(
	supabase: SupabaseClient,
	ownerUserId: string,
): Promise<TeamRow | null> {
	const { data, error } = await supabase
		.from("teams")
		.select("id, owner_user_id, max_seats")
		.eq("owner_user_id", ownerUserId)
		.maybeSingle();
	if (error) {
		console.error("[team-seats] getTeamForOwner failed:", error.message);
		return null;
	}
	return (data as TeamRow | null) ?? null;
}

export async function getTeamMembership(
	supabase: SupabaseClient,
	userId: string,
): Promise<{ team: TeamRow; role: TeamRole } | null> {
	const { data, error } = await supabase
		.from("team_members")
		.select("role, team:teams!inner(id, owner_user_id, max_seats)")
		.eq("user_id", userId)
		.maybeSingle();
	if (error) {
		console.error("[team-seats] getTeamMembership failed:", error.message);
		return null;
	}
	if (!data) return null;
	const teamRel = Array.isArray(data.team) ? data.team[0] : data.team;
	if (!teamRel) return null;
	return { team: teamRel as TeamRow, role: data.role as TeamRole };
}

/**
 * Seat holder (not the owner): the team and its owner, so entitlements can
 * check the owner still holds Team / Team Lifetime without this module
 * importing `plan-entitlements` (that file imports us).
 */
export async function getSponsoringTeamOwner(
	supabase: SupabaseClient,
	userId: string,
): Promise<{ team: TeamRow; ownerUserId: string } | null> {
	const membership = await getTeamMembership(supabase, userId);
	if (!membership) return null;
	if (membership.team.owner_user_id === userId) return null;
	return { team: membership.team, ownerUserId: membership.team.owner_user_id };
}

export async function ensureTeamForOwner(
	supabase: SupabaseClient,
	opts: {
		ownerUserId: string;
		/** Seats the owner's team plan gives, owner included. One seat is no team. */
		maxSeats: number;
	},
): Promise<TeamRow | null> {
	if (opts.maxSeats <= 1) return null;

	const existing = await getTeamForOwner(supabase, opts.ownerUserId);
	if (existing) {
		await supabase
			.from("teams")
			.update({
				max_seats: opts.maxSeats,
				updated_at: new Date().toISOString(),
			})
			.eq("id", existing.id);
		await supabase.from("team_members").upsert(
			{
				team_id: existing.id,
				user_id: opts.ownerUserId,
				role: "owner",
				accepted_at: new Date().toISOString(),
			},
			{ onConflict: "team_id,user_id" },
		);
		return { ...existing, max_seats: opts.maxSeats };
	}

	const { data, error } = await supabase
		.from("teams")
		.insert({
			owner_user_id: opts.ownerUserId,
			max_seats: opts.maxSeats,
		})
		.select("id, owner_user_id, max_seats")
		.single();
	if (error || !data) {
		console.error("[team-seats] ensureTeamForOwner insert failed:", error?.message);
		return null;
	}
	await supabase.from("team_members").insert({
		team_id: data.id,
		user_id: opts.ownerUserId,
		role: "owner",
		accepted_at: new Date().toISOString(),
	});
	return data as TeamRow;
}

export async function listTeamMemberUserIds(
	supabase: SupabaseClient,
	teamId: string,
): Promise<string[]> {
	const { data } = await supabase.from("team_members").select("user_id").eq("team_id", teamId);
	return (data ?? []).map((row) => row.user_id as string);
}

export async function listTeamMembers(
	supabase: SupabaseClient,
	teamId: string,
): Promise<TeamMemberRow[]> {
	const { data, error } = await supabase
		.from("team_members")
		.select(`
			team_id, user_id, role, invited_by, accepted_at,
			user:users!team_members_user_id_fkey(id, name, email)
		`)
		.eq("team_id", teamId)
		.order("created_at", { ascending: true });
	if (error) {
		console.error("[team-seats] listTeamMembers failed:", error.message);
		return [];
	}
	return (data ?? []).map((row) => {
		const userRel = Array.isArray(row.user) ? row.user[0] : row.user;
		return {
			team_id: row.team_id as string,
			user_id: row.user_id as string,
			role: row.role as TeamRole,
			invited_by: (row.invited_by as string | null) ?? null,
			accepted_at: row.accepted_at as string,
			user: {
				id: (userRel?.id as string) ?? (row.user_id as string),
				name: (userRel?.name as string | null) ?? null,
				email: (userRel?.email as string | null) ?? null,
			},
		};
	});
}

export async function listTeamInvites(
	supabase: SupabaseClient,
	teamId: string,
): Promise<TeamInviteRow[]> {
	const { data, error } = await supabase
		.from("team_invites")
		.select("id, team_id, token, identifier_hint, expires_at, created_at")
		.eq("team_id", teamId)
		.is("revoked_at", null)
		.is("used_at", null)
		.order("created_at", { ascending: false });
	if (error) {
		console.error("[team-seats] listTeamInvites failed:", error.message);
		return [];
	}
	return (data ?? []) as TeamInviteRow[];
}

export async function countTeamSeats(
	supabase: SupabaseClient,
	teamId: string,
): Promise<number> {
	const { count } = await supabase
		.from("team_members")
		.select("user_id", { count: "exact", head: true })
		.eq("team_id", teamId);
	return count ?? 0;
}

/** Invite links that are still open: not used, not revoked. They hold a seat each. */
export async function countPendingTeamInvites(
	supabase: SupabaseClient,
	teamId: string,
): Promise<number> {
	const { count } = await supabase
		.from("team_invites")
		.select("id", { count: "exact", head: true })
		.eq("team_id", teamId)
		.is("revoked_at", null)
		.is("used_at", null);
	return count ?? 0;
}

/**
 * Seats this team has handed out since `sinceIso`, by link or by address:
 * every one leaves a used invite behind, which stays when the seat is removed.
 */
export async function countTeamSeatsGivenSince(
	supabase: SupabaseClient,
	teamId: string,
	sinceIso: string,
): Promise<number> {
	const { count } = await supabase
		.from("team_invites")
		.select("id", { count: "exact", head: true })
		.eq("team_id", teamId)
		.gte("used_at", sinceIso);
	return count ?? 0;
}

/**
 * The record of a seat the owner gave by typing an address
 * (lib/team/seat-email.ts): an invite that was used the moment it was made.
 * It is what {@link countTeamSeatsGivenSince} counts, so a seat given this way
 * is counted like one taken through a link. It has no expiry, which an invite
 * link always has: that is how the two are told apart
 * ({@link wasGivenSeatByAddress}). Never throws: the seat stands without its
 * record.
 */
export async function recordTeamSeatByAddress(
	supabase: SupabaseClient,
	opts: { teamId: string; createdBy: string; userId: string; email: string },
): Promise<void> {
	const now = new Date().toISOString();
	const { error } = await supabase.from("team_invites").insert({
		team_id: opts.teamId,
		token: generateInviteToken(),
		identifier_hint: opts.email,
		created_by: opts.createdBy,
		used_at: now,
		used_by: opts.userId,
	});
	if (error) console.error("[team-seats] seat record failed:", error.message);
}

/**
 * Whether a team's owner ever gave this account a seat by typing its address:
 * it holds such a seat now, or a team's record of giving one names it (the
 * record stays when the seat is removed). A seat taken through an invite link
 * does not count: that person made their own account.
 */
export async function wasGivenSeatByAddress(
	supabase: SupabaseClient,
	userId: string,
): Promise<boolean> {
	if (!userId) return false;
	const [seat, record] = await Promise.all([
		supabase.from("team_members").select("team_id").eq("user_id", userId).not("invited_by", "is", null).limit(1),
		supabase.from("team_invites").select("id").eq("used_by", userId).is("expires_at", null).limit(1),
	]);
	return (seat.data?.length ?? 0) > 0 || (record.data?.length ?? 0) > 0;
}

export interface BouncedTeamSeat {
	email: string;
	/** When the bounce was noted. */
	at: string;
	/** The seat was opened again. False when it was kept: the person had signed in, or the send failed on our side. */
	seatOpened: boolean;
}

/**
 * Addresses whose seat email did not arrive in the last 30 days, newest first, each
 * once: for telling the team's owner which of the addresses they typed does
 * not take mail (lib/team/seat-bounce.ts notes the bounce on the seat's
 * record). An address that holds a seat again given since is left out.
 */
export async function listBouncedTeamSeats(
	supabase: SupabaseClient,
	teamId: string,
): Promise<BouncedTeamSeat[]> {
	const since = new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
	const [records, members] = await Promise.all([
		supabase
			.from("team_invites")
			.select("identifier_hint, used_by, used_at, revoked_at")
			.eq("team_id", teamId)
			.is("expires_at", null)
			.not("used_by", "is", null)
			.gte("used_at", since)
			.order("used_at", { ascending: false }),
		supabase.from("team_members").select("user_id").eq("team_id", teamId),
	]);
	if (records.error) {
		console.error("[team-seats] listBouncedTeamSeats failed:", records.error.message);
		return [];
	}
	const seated = new Set((members.data ?? []).map((m) => m.user_id as string));
	const out: BouncedTeamSeat[] = [];
	const seen = new Set<string>();
	for (const row of records.data ?? []) {
		const email = ((row.identifier_hint as string | null) ?? "").trim();
		if (!email || seen.has(email)) continue;
		// Newest record for this address decides: a seat given again since is not a bounce any more.
		seen.add(email);
		if (!row.revoked_at) continue;
		out.push({ email, at: row.revoked_at as string, seatOpened: !seated.has(row.used_by as string) });
	}
	return out;
}

export type CreateTeamInviteResult =
	| { ok: true; invite: TeamInviteRow }
	| { ok: false; error: string; status: number };

export async function createTeamInvite(
	supabase: SupabaseClient,
	opts: { team: TeamRow; createdBy: string; identifierHint?: string | null },
): Promise<CreateTeamInviteResult> {
	const used = await countTeamSeats(supabase, opts.team.id);
	const pending = await countPendingTeamInvites(supabase, opts.team.id);
	const blocked = teamInviteBlockedReason(used, pending, opts.team.max_seats);
	if (blocked) return { ok: false, status: 403, error: blocked };

	const token = generateInviteToken();
	const expiresAt = new Date(Date.now() + 14 * 24 * 3600 * 1000).toISOString();
	const { data, error } = await supabase
		.from("team_invites")
		.insert({
			team_id: opts.team.id,
			token,
			identifier_hint: opts.identifierHint?.trim() || null,
			created_by: opts.createdBy,
			expires_at: expiresAt,
		})
		.select("id, team_id, token, identifier_hint, expires_at, created_at")
		.single();
	if (error || !data) {
		return { ok: false, status: 500, error: error?.message ?? "Failed to create invite" };
	}
	return { ok: true, invite: data as TeamInviteRow };
}

export type AcceptTeamInviteResult =
	| { ok: true; teamId: string }
	| { ok: false; error: string; status: number };

export async function acceptTeamInvite(
	supabase: SupabaseClient,
	opts: { token: string; userId: string },
): Promise<AcceptTeamInviteResult> {
	const { data: invite } = await supabase
		.from("team_invites")
		.select("id, team_id, expires_at, used_at, revoked_at")
		.eq("token", opts.token)
		.maybeSingle();
	if (!invite) return { ok: false, status: 404, error: "Invite not found" };
	if (invite.revoked_at) return { ok: false, status: 410, error: "Invite has been revoked" };
	if (invite.used_at) return { ok: false, status: 410, error: "Invite has already been used" };
	if (invite.expires_at && new Date(invite.expires_at as string).getTime() < Date.now()) {
		return { ok: false, status: 410, error: "Invite has expired" };
	}

	const { data: team } = await supabase
		.from("teams")
		.select("id, owner_user_id, max_seats")
		.eq("id", invite.team_id)
		.maybeSingle();
	if (!team) return { ok: false, status: 404, error: "Team not found" };

	const used = await countTeamSeats(supabase, team.id as string);
	const existing = await getTeamMembership(supabase, opts.userId);
	if (existing && existing.team.id !== (team.id as string)) {
		return { ok: false, status: 409, error: "You're already on another team. Leave it first." };
	}
	const already = existing && existing.team.id === (team.id as string);
	if (!already && used >= (team.max_seats as number)) {
		return { ok: false, status: 403, error: "This team has no seats left." };
	}

	// Claim the invite before adding anyone, so two accepts of one token
	// cannot both take a seat. Only the request whose update matched goes on.
	const { data: claimed, error: claimError } = await supabase
		.from("team_invites")
		.update({ used_at: new Date().toISOString(), used_by: opts.userId })
		.eq("id", invite.id)
		.is("used_at", null)
		.is("revoked_at", null)
		.select("id")
		.maybeSingle();
	if (claimError) return { ok: false, status: 500, error: claimError.message };
	if (!claimed) return { ok: false, status: 410, error: "Invite has already been used" };

	if (!already) {
		const { error } = await supabase.from("team_members").insert({
			team_id: team.id,
			user_id: opts.userId,
			role: team.owner_user_id === opts.userId ? "owner" : "member",
			invited_by: null,
			accepted_at: new Date().toISOString(),
		});
		if (error) {
			// Give the invite back: nobody joined with it.
			await supabase
				.from("team_invites")
				.update({ used_at: null, used_by: null })
				.eq("id", invite.id)
				.eq("used_by", opts.userId);
			return { ok: false, status: 500, error: error.message };
		}
	}

	return { ok: true, teamId: team.id as string };
}

export async function removeTeamMember(
	supabase: SupabaseClient,
	opts: { team: TeamRow; actorUserId: string; targetUserId: string },
): Promise<{ ok: true } | { ok: false; error: string; status: number }> {
	const isOwner = opts.team.owner_user_id === opts.actorUserId;
	const isSelfLeave = opts.targetUserId === opts.actorUserId;
	if (!isOwner && !isSelfLeave) {
		return { ok: false, status: 403, error: "Only the team owner can remove seats." };
	}
	if (opts.targetUserId === opts.team.owner_user_id) {
		return { ok: false, status: 400, error: "The owner cannot leave their own team." };
	}
	await supabase
		.from("team_members")
		.delete()
		.eq("team_id", opts.team.id)
		.eq("user_id", opts.targetUserId);
	return { ok: true };
}

export async function revokeTeamInvite(
	supabase: SupabaseClient,
	opts: { teamId: string; inviteId: string },
): Promise<void> {
	await supabase
		.from("team_invites")
		.update({ revoked_at: new Date().toISOString() })
		.eq("id", opts.inviteId)
		.eq("team_id", opts.teamId);
}

/** Resolve an optional identifier so the invite hint can show who it is for. */
export async function hintForIdentifier(
	supabase: SupabaseClient,
	raw: string | null | undefined,
): Promise<string | null> {
	const trimmed = raw?.trim();
	if (!trimmed) return null;
	const resolved = await resolveUserIdentifier(supabase, trimmed);
	return resolved.ok ? trimmed : trimmed;
}

