import { appOrigin, requireAppOrigin } from "@/lib/site/app-origin";
import { siteName } from "@/lib/site/name";
import type { SupabaseClient } from "@supabase/supabase-js";
import { emailLikePattern } from "@/lib/auth/app-user";
import { generateInviteToken } from "@/lib/auth/invite-token";
import { sendEmail } from "@/lib/email/send";
import { guestCheckoutEmail, guestCheckoutRateLimited } from "@/lib/payments/guest-checkout";
import {
	STANDALONE_FONT,
	STANDALONE_LIGHT as L,
	standaloneEmailButton,
	STANDALONE_RADIUS,
} from "@/lib/theme/standalone-page";

/**
 * Inviting someone to an avatar by an email address that has no account yet.
 *
 * The invite is a row of `avatar_invites` with that address and a token. It
 * reaches the person two ways: an email with the link (lib/email/send.ts, the
 * app's own sender), and the link itself, which the owner can copy from the
 * share modal and send themselves. Signing in with the invited address also
 * turns it into a share on its own (resolvePendingAvatarInvites,
 * lib/avatar/access.ts).
 *
 * The share modal (app/api/avatars/shares) and the avatar_share tool both use
 * {@link inviteAvatarByEmail}, so the two do the same thing.
 */

export const AVATAR_INVITE_DAYS = 7;

export function avatarInvitePath(token: string): string {
	return `/avatar-invite/${token}`;
}

/** The invite's full address, on the app's own host. */
export function avatarInviteUrl(
	token: string,
	env: Record<string, string | undefined> = process.env,
): string {
	const base = requireAppOrigin({ env }, "Avatar invites");
	return `${base}${avatarInvitePath(token)}`;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** Longest avatar name put in an invite email. */
export const AVATAR_INVITE_NAME_MAX = 40;

/**
 * Pure: the avatar's name as an invite email may show it, or null. The owner
 * chose the name, and the email goes from the app's own sender to an address
 * the owner typed, so the name is the only words of theirs in it: letters,
 * digits, spaces and - ' _ & only (no dots, slashes or @, so no link or
 * address can be spelled out), at most {@link AVATAR_INVITE_NAME_MAX}
 * characters.
 */
export function avatarInviteName(raw: string | null | undefined): string | null {
	if (typeof raw !== "string") return null;
	const cleaned = raw
		.normalize("NFKC")
		.replace(/[^\p{L}\p{N} '\-_&]/gu, " ")
		.replace(/\s+/g, " ")
		.trim();
	if (!cleaned) return null;
	if (cleaned.length <= AVATAR_INVITE_NAME_MAX) return cleaned;
	return `${cleaned.slice(0, AVATAR_INVITE_NAME_MAX - 1).trimEnd()}…`;
}

/**
 * Pure: the message. The person did not ask for it (the owner typed their
 * address), so its words are fixed, the owner writes none of them, and it
 * says that ignoring it does nothing. The avatar's name is the one exception,
 * and it goes through {@link avatarInviteName}.
 */
export function buildAvatarInviteEmail(opts: {
	to: string;
	ownerEmail: string | null;
	avatarName: string | null;
	url: string;
}): { subject: string; text: string; html: string } {
	const site = siteName();
	const who = opts.ownerEmail ?? `Someone on ${site}`;
	const name = avatarInviteName(opts.avatarName);
	const quoted = name ? `the avatar "${name}"` : "an avatar";
	const subject = opts.ownerEmail
		? `${opts.ownerEmail} shared ${quoted} with you on ${site}`
		: `An avatar was shared with you on ${site}`;
	const lead = `shared ${quoted} with you on ${site}, the video editor your AI can run.`;
	const how = `Open the link to add it to your account. Sign in, or make a free account, with this email address (${opts.to}). The link works for ${AVATAR_INVITE_DAYS} days.`;
	const ignore = "If you were not expecting this, ignore this email: nothing happens unless you open the link.";
	const questions = "Questions? Reply to this email.";

	const text = [`${who} ${lead}`, `${how}\n${opts.url}`, ignore, questions].join("\n\n");

	const muted = `color:${L.muted};font-size:14px`;
	// The site's accent (/admin → Design), else the built-in one.
	const button = standaloneEmailButton();
	const html = [
		`<div style="font-family:${STANDALONE_FONT};font-size:16px;line-height:1.5;color:${L.text};max-width:520px;margin:0 auto;padding:24px">`,
		`<p><strong>${escapeHtml(who)}</strong> ${escapeHtml(lead)}</p>`,
		`<p>${escapeHtml(how)}</p>`,
		`<p style="margin:28px 0"><a href="${escapeHtml(opts.url)}" style="background:${button.background};color:${button.text};text-decoration:none;font-weight:600;padding:12px 22px;border-radius:${STANDALONE_RADIUS.card};display:inline-block">Open the invite</a></p>`,
		`<p style="${muted}">${escapeHtml(ignore)}</p>`,
		`<p style="${muted}">${questions}</p>`,
		"</div>",
	].join("");

	return { subject, text, html };
}

export interface AvatarEmailInvite {
	id: string;
	email: string;
	role: string;
	created_at: string;
	token: string;
	path: string;
	url: string;
}

export interface AvatarEmailInviteResult {
	invite: AvatarEmailInvite;
	/** The email went out now, or already had for this invite in the last day. */
	emailed: boolean;
	/** An open invite to this address already existed and was reused. */
	existing: boolean;
}

/**
 * Invite an address to an avatar and email them the link. Reuses an open,
 * unexpired invite to the same address; the email is sent once per invite a
 * day (the transport's idempotency key), so adding the same address twice
 * does not email them twice. Throws when the invite cannot be written.
 */
export async function inviteAvatarByEmail(
	supabase: SupabaseClient,
	opts: { avatarId: string; email: string; invitedBy: string },
): Promise<AvatarEmailInviteResult> {
	const email = opts.email.trim().toLowerCase();
	const columns = "id, email, role, token, created_at, expires_at";
	const { data: open, error: openErr } = await supabase
		.from("avatar_invites")
		.select(columns)
		.eq("avatar_id", opts.avatarId)
		.ilike("email", emailLikePattern(email))
		.is("used_at", null)
		.is("revoked_at", null)
		.order("created_at", { ascending: false })
		.limit(1)
		.maybeSingle();
	if (openErr) throw openErr;
	const reusable =
		open && (!open.expires_at || new Date(open.expires_at as string).getTime() > Date.now()) ? open : null;

	let row = reusable;
	if (!row) {
		const { data, error } = await supabase
			.from("avatar_invites")
			.insert({
				avatar_id: opts.avatarId,
				email,
				role: "user",
				token: generateInviteToken(),
				created_by: opts.invitedBy,
				expires_at: new Date(Date.now() + AVATAR_INVITE_DAYS * 86_400_000).toISOString(),
			})
			.select(columns)
			.single();
		if (error || !data) throw error ?? new Error("Could not create the invite");
		row = data;
	}

	const token = row.token as string;
	const invite: AvatarEmailInvite = {
		id: row.id as string,
		email: (row.email as string) ?? email,
		role: (row.role as string) ?? "user",
		created_at: row.created_at as string,
		token,
		path: avatarInvitePath(token),
		url: avatarInviteUrl(token),
	};
	const emailed = await sendAvatarInviteEmail(supabase, {
		inviteId: invite.id,
		avatarId: opts.avatarId,
		invitedBy: opts.invitedBy,
		to: invite.email,
		url: invite.url,
	});
	return { invite, emailed, existing: Boolean(reusable) };
}

/**
 * Email one invite's link. True when sent (or already sent today); never throws.
 *
 * Counted per inviter with the team-seat limit (`guestCheckoutRateLimited`, 12
 * in ten minutes): every send goes from the app's own address to one the
 * inviter typed, so without a limit any account could mail anyone through us.
 * Over the limit the invite still exists and its link can be copied; only the
 * email is skipped (false). So it is where only the request says what the
 * site's address is: the inviter could have written any into it.
 */
export async function sendAvatarInviteEmail(
	supabase: SupabaseClient,
	opts: { inviteId: string; avatarId: string; invitedBy: string; to: string; url: string },
): Promise<boolean> {
	const to = guestCheckoutEmail(opts.to);
	if (!to) return false;
	if (!appOrigin({ forOthers: true })) {
		console.warn("[avatar-invite] email not sent: the site's address is not named (PUBLIC_APP_URL, or /admin → Site → Address)");
		return false;
	}
	if (guestCheckoutRateLimited(`avatar-invite:${opts.invitedBy}`)) {
		console.warn("[avatar-invite] email not sent: inviter over the rate limit");
		return false;
	}
	try {
		const [{ data: avatar }, { data: owner }] = await Promise.all([
			supabase.from("user_avatars").select("name").eq("id", opts.avatarId).maybeSingle(),
			supabase.from("users").select("email").eq("id", opts.invitedBy).maybeSingle(),
		]);
		const message = buildAvatarInviteEmail({
			to,
			ownerEmail: guestCheckoutEmail(owner?.email),
			avatarName: typeof avatar?.name === "string" ? avatar.name : null,
			url: opts.url,
		});
		return await sendEmail({
			to,
			...message,
			idempotencyKey: `avatar-invite/${opts.inviteId}`,
			tags: { kind: "avatar-invite", invite: opts.inviteId },
		});
	} catch (err) {
		console.warn("[avatar-invite] email not sent", err instanceof Error ? err.message : err);
		return false;
	}
}
