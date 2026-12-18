/**
 * The email a thread's author gets when someone replies,
 * and the one-click link that turns
 * these emails off. Server only: the link is signed with the app's secret.
 *
 * Its words are fixed; only the thread's title and the replier's name come
 * from members, and both are escaped. At most one email per thread an hour
 * (the transport's idempotency key), so a busy thread does not flood anyone.
 */

import { signState, verifyState } from "@/lib/ghl/sso";
import { STANDALONE_FONT, STANDALONE_LIGHT as L } from "@/lib/theme/standalone-page";

const UNSUBSCRIBE_KIND = "community-unsubscribe";
/** The link keeps working for a year. */
const UNSUBSCRIBE_TTL_MS = 365 * 24 * 60 * 60 * 1000;

interface UnsubscribePayload {
	k: typeof UNSUBSCRIBE_KIND;
	u: string;
	exp: number;
}

export function unsubscribeToken(userId: string, now = Date.now()): string {
	return signState({ k: UNSUBSCRIBE_KIND, u: userId, exp: now + UNSUBSCRIBE_TTL_MS } satisfies UnsubscribePayload);
}

/** The account a link's token names, or null when it is not a valid, current one. */
export function unsubscribeUser(token: string | null | undefined, now = Date.now()): string | null {
	const data = verifyState<Partial<UnsubscribePayload>>(token);
	if (!data || data.k !== UNSUBSCRIBE_KIND || typeof data.u !== "string" || typeof data.exp !== "number") return null;
	return data.exp > now ? data.u : null;
}

function escapeHtml(value: string): string {
	return value
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

export interface ReplyEmail {
	subject: string;
	text: string;
	html: string;
}

/** Pure: the message telling `threadTitle`'s author that `replier` answered. */
export function buildReplyEmail(opts: { siteName: string; threadTitle: string; replier: string; openUrl: string; unsubscribeUrl: string }): ReplyEmail {
	const title = opts.threadTitle.replace(/[\r\n]+/g, " ").slice(0, 120);
	const subject = `New reply to "${title}"`;
	const lead = `${opts.replier} replied to your thread "${title}" in the ${opts.siteName} community.`;
	const off = "You get this because you started the thread. Turn these emails off:";
	const text = [lead, `Read it: ${opts.openUrl}`, `${off} ${opts.unsubscribeUrl}`].join("\n\n");
	const muted = `color:${L.muted};font-size:13px`;
	const html = [
		`<div style="font-family:${STANDALONE_FONT};font-size:16px;line-height:1.5;color:${L.text};max-width:520px;margin:0 auto;padding:24px">`,
		`<p>${escapeHtml(lead)}</p>`,
		`<p><a href="${escapeHtml(opts.openUrl)}">Read the reply</a></p>`,
		`<p style="${muted}">${escapeHtml(off)} <a href="${escapeHtml(opts.unsubscribeUrl)}" style="color:${L.muted}">unsubscribe</a>.</p>`,
		"</div>",
	].join("");
	return { subject, text, html };
}

/** The transport's key: one reply email per thread and person an hour. */
export function replyEmailKey(threadId: string, userId: string, now = Date.now()): string {
	return `community-reply:${threadId}:${userId}:${Math.floor(now / 3_600_000)}`;
}
