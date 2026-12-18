/**
 * Pure: what goes into HighLevel with a question, and which of HighLevel's
 * message webhooks are the team answering a thread.
 */

import { SUPPORT_CONTEXT_REPLY_MAX, SUPPORT_QUESTION_MAX } from "@/lib/support-chat/access";

export interface QuestionContext {
	/** "Team", "Paid", "Free". */
	plan: string;
	/** The site's host. */
	site: string;
	/** The editor page's path, without its query. */
	page?: string | null;
	/** What the Director last said, when the person kept it in. */
	directorReply?: string | null;
}

/** Pure: the question as the team reads it in HighLevel. Null when there is no question. */
export function composeQuestion(question: string, ctx: QuestionContext): string | null {
	const q = question.trim().slice(0, SUPPORT_QUESTION_MAX);
	if (!q) return null;
	const lines = [`Plan: ${ctx.plan} · Site: ${ctx.site}`];
	const page = ctx.page?.split(/[?#]/)[0]?.trim();
	if (page) lines.push(`Page: ${page.slice(0, 200)}`);
	const said = ctx.directorReply?.replace(/\s+/g, " ").trim();
	if (said) {
		const cut = said.length > SUPPORT_CONTEXT_REPLY_MAX ? `${said.slice(0, SUPPORT_CONTEXT_REPLY_MAX)}…` : said;
		lines.push(`The AI Director said: "${cut}"`);
	}
	return `${q}\n\n— Sent from the AI Director\n${lines.join("\n")}`;
}

/** A reply typed by the team, read from a HighLevel message webhook. */
export interface TeamReply {
	locationId: string;
	contactId: string;
	conversationId: string | null;
	messageId: string;
	body: string;
	channel: string | null;
	/** Delivered to our conversation provider (so we set its status). */
	viaProvider: boolean;
}

/** Sources HighLevel names for messages no person typed. */
const AUTOMATED_SOURCES = new Set(["workflow", "bulk_actions", "campaign", "trigger", "automation", "ai", "conversation_ai"]);

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

/** Pure: HTML (an email reply) to plain text. */
export function htmlToText(html: string): string {
	return html
		.replace(/<(script|style)[\s\S]*?<\/\1>/gi, "")
		.replace(/<br\s*\/?>/gi, "\n")
		.replace(/<\/(p|div|li|h\d)>/gi, "\n")
		.replace(/<[^>]+>/g, "")
		.replace(/&nbsp;/g, " ")
		.replace(/&amp;/g, "&")
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&#39;/g, "'")
		.replace(/\n{3,}/g, "\n\n")
		.trim();
}

/**
 * Pure: a team reply from a webhook body, or null for anything else.
 *
 * - `ProviderOutboundMessage` (our conversation provider is the channel):
 *   has `conversationProviderId` and the text in `message`.
 * - `OutboundMessage` (any channel, the app's webhook): `type`
 *   "OutboundMessage", text in `body`. Only messages a staff member sent
 *   (`userId` set, no automated `source`): workflow and campaign messages to
 *   the same contact are not answers.
 * - Internal comments are notes for the team, never answers: HighLevel sends
 *   them as `OutboundMessage` with `messageType` "InternalComment" (seen 2026-12-10).
 */
export function readTeamReply(payload: unknown): TeamReply | null {
	if (!payload || typeof payload !== "object") return null;
	const p = payload as Record<string, unknown>;
	if (isInternalComment(p)) return null;
	const locationId = str(p.locationId);
	const contactId = str(p.contactId);
	// An email sent from the HighLevel inbox carries `emailMessageId` and no
	// `messageId` (seen 2026-12-10); SMS, chat and provider messages carry `messageId`.
	const messageId = str(p.messageId) ?? str(p.emailMessageId);
	if (!locationId || !contactId || !messageId) return null;
	const viaProvider = str(p.conversationProviderId) !== null && p.type !== "OutboundMessage" && p.type !== "InboundMessage";
	if (!viaProvider) {
		if (p.type !== "OutboundMessage") return null;
		if (p.direction !== undefined && p.direction !== "outbound") return null;
		if (!str(p.userId)) return null;
		const source = str(p.source)?.toLowerCase();
		if (source && AUTOMATED_SOURCES.has(source)) return null;
	}
	const raw = str(viaProvider ? p.message : p.body) ?? str(p.message) ?? str(p.body);
	if (!raw) return null;
	const body = (/<[a-z][\s\S]*>/i.test(raw) ? htmlToText(raw) : raw).slice(0, 8000);
	if (!body) return null;
	const channel = str(p.messageType) ?? (viaProvider ? str(p.type) : null);
	return { locationId, contactId, conversationId: str(p.conversationId), messageId, body, channel, viaProvider };
}

/** An internal comment: a note between team members, which the person never sees. */
function isInternalComment(p: Record<string, unknown>): boolean {
	const kind = `${str(p.messageType) ?? ""} ${str(p.messageTypeString) ?? ""}`.toLowerCase().replace(/[\s_]/g, "");
	return kind.includes("internalcomment");
}

/** Pure: whether a webhook body is a message event (for the app's one webhook URL to hand on). */
export function isMessageEvent(payload: unknown): boolean {
	if (!payload || typeof payload !== "object") return false;
	const p = payload as Record<string, unknown>;
	return p.type === "OutboundMessage" || p.type === "InboundMessage" || typeof p.conversationProviderId === "string";
}
