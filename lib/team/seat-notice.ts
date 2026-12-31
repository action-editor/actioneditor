import { appOrigin, siteUrl } from "@/lib/site/app-origin";
import { siteName } from "@/lib/site/name";
import { emailSendingOn, sendEmail } from "@/lib/email/send";
import { guestCheckoutEmail } from "@/lib/payments/guest-checkout";
import {
	STANDALONE_FONT,
	STANDALONE_LIGHT as L,
	standaloneEmailButton,
	STANDALONE_RADIUS,
} from "@/lib/theme/standalone-page";

/**
 * The one email the app sends itself: telling someone that a team's owner
 * gave their address a seat (lib/team/seat-email.ts).
 *
 * It goes out through the app's own email (lib/email/send.ts): the sender
 * Supabase Auth's sign-in codes use, so it needs no setup of its own. Without
 * it, or without an address that is surely the site's to sign in at, nothing is
 * sent, and the screens that add a seat say so ({@link teamSeatEmailOn}).
 *
 * The person did not ask for this message: someone else typed their address.
 * So it is one message per seat, its words are fixed (the owner writes none of
 * them), and it says how to leave.
 */

/** Where the person signs in: the site's own address (/admin → Site), whichever host the owner was on. */
export function teamSeatSignInUrl(): string {
	return siteUrl("/login?next=%2Fapp", { forOthers: true });
}

/** Whether a new seat's owner is emailed. The screens read this to say what happens. */
export function teamSeatEmailOn(): boolean {
	return emailSendingOn() && appOrigin({ forOthers: true }) !== null;
}

export interface TeamSeatEmail {
	subject: string;
	text: string;
	html: string;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/**
 * Pure: the message. `to` and `ownerEmail` come from `guestCheckoutEmail`;
 * `ownerEmail` is null when the owner's account has no address to name.
 */
export function buildTeamSeatEmail(opts: { to: string; ownerEmail: string | null }): TeamSeatEmail {
	const site = siteName();
	const who = opts.ownerEmail ?? `The owner of a team on ${site}`;
	const subject = opts.ownerEmail ? `${opts.ownerEmail} added you to their ${site} team` : `You were added to a team on ${site}`;
	const lead = `added you to their team on ${site}, the video editor your AI can run.`;
	const covers = "Their plan now covers your account. To use it, sign in with this email address";
	const terms =
		"There is nothing to pay and nothing to accept. You keep your own workspace: projects are shared only when someone chooses to share them. If you would rather not be on the team, sign in and leave it under Settings, then Plan.";
	const questions = "Questions? Reply to this email.";

	const text = [
		`${who} ${lead}`,
		`${covers} (${opts.to}):\n${teamSeatSignInUrl()}`,
		terms,
		questions,
	].join("\n\n");

	const muted = `color:${L.muted};font-size:14px`;
	// The site's accent (/admin → Design), else the built-in one.
	const button = standaloneEmailButton();
	const html = [
		`<div style="font-family:${STANDALONE_FONT};font-size:16px;line-height:1.5;color:${L.text};max-width:520px;margin:0 auto;padding:24px">`,
		`<p><strong>${escapeHtml(who)}</strong> ${escapeHtml(lead)}</p>`,
		`<p>${covers} (<strong>${escapeHtml(opts.to)}</strong>).</p>`,
		`<p style="margin:28px 0"><a href="${escapeHtml(teamSeatSignInUrl())}" style="background:${button.background};color:${button.text};text-decoration:none;font-weight:600;padding:12px 22px;border-radius:${STANDALONE_RADIUS.card};display:inline-block">Sign in to ${escapeHtml(site)}</a></p>`,
		`<p style="${muted}">${terms}</p>`,
		`<p style="${muted}">${questions}</p>`,
		"</div>",
	].join("");

	return { subject, text, html };
}

/**
 * Email a seat's owner that they have it. True when they have been told:
 * sent now, or already sent for this seat in the last day. False when these
 * emails are off or the send failed, so the caller can say "let them know".
 * Never throws.
 *
 * The idempotency key is the seat (team and account). The transport sends a key once
 * in 24 hours and answers a repeat without sending, so a form posted twice
 * emails each teammate once, and removing a seat and giving it back does not
 * email the person again that day.
 */
export async function sendTeamSeatEmail(opts: {
	teamId: string;
	userId: string;
	to: string;
	ownerEmail: string | null | undefined;
}): Promise<boolean> {
	const to = guestCheckoutEmail(opts.to);
	if (!to) return false;
	if (!appOrigin({ forOthers: true })) {
		console.warn("[team-seat] email not sent: the site's address is not named (PUBLIC_APP_URL, or /admin → Site → Address)");
		return false;
	}
	const message = buildTeamSeatEmail({ to, ownerEmail: guestCheckoutEmail(opts.ownerEmail) });
	return sendEmail({
		to,
		...message,
		idempotencyKey: `team-seat/${opts.teamId}/${opts.userId}`,
		// The seat, for a bounce to find it again (lib/team/seat-bounce.ts).
		tags: { kind: "team-seat", team: opts.teamId, seat: opts.userId },
	});
}
