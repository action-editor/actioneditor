/**
 * "Ask our team": who may send a question to
 * the site's team, and when the Director offers it. Pure and browser-safe:
 * the server decides with it (integrations/highlevel-chat) and the editor
 * draws the same answer (packages/actioneditor-editor/tour/AskTeamView.tsx).
 */

/** Who the site owner lets ask (site setting `supportChat`). */
export type SupportChatAudience = "off" | "members" | "paid" | "team";

/** What a person holds, for this rule only. */
export type SupportLevel = "guest" | "free" | "paid" | "team";

export type SupportAccess =
	| { can: true }
	/** `hidden`: show nothing. `sign_up` / `upgrade`: show how to get it. */
	| { can: false; why: "hidden" | "sign_up" | "upgrade"; needs?: "paid" | "team" };

/** Pure: a person's level from their plan's features (lib/plan/grants.ts). */
export function supportLevelFromFeatures(features: readonly string[] | null | undefined): Exclude<SupportLevel, "guest"> {
	const f = features ?? [];
	if (f.includes("team_share")) return "team";
	return f.length > 0 ? "paid" : "free";
}

const RANK: Record<SupportLevel, number> = { guest: 0, free: 1, paid: 2, team: 3 };
const NEEDS: Record<Exclude<SupportChatAudience, "off">, SupportLevel> = { members: "free", paid: "paid", team: "team" };

/** Pure: whether this person may ask, and if not what to show them. */
export function supportAccess(audience: SupportChatAudience, level: SupportLevel, invite: boolean): SupportAccess {
	if (audience === "off") return { can: false, why: "hidden" };
	const needs = NEEDS[audience];
	if (RANK[level] >= RANK[needs]) return { can: true };
	if (!invite) return { can: false, why: "hidden" };
	if (level === "guest") return { can: false, why: "sign_up", ...(needs === "free" ? {} : { needs: needs as "paid" | "team" }) };
	return { can: false, why: "upgrade", needs: needs as "paid" | "team" };
}

/** Longest question accepted. */
export const SUPPORT_QUESTION_MAX = 1000;
/** Longest Director reply sent along as context. */
export const SUPPORT_CONTEXT_REPLY_MAX = 600;

/** Pure: the person asks for a human in words. English only; the Help view is always one press away. */
export function wantsPerson(text: string): boolean {
	return /\b(talk|speak|chat|get)\s+(to|with)\s+(a\s+)?(human|person|real person|someone|somebody|support|agent|team)\b|\b(contact|reach|email)\s+(support|the team|your team|you guys|a human)\b|\b(human|live)\s+(agent|support|help)\b|\bcustomer (support|service)\b/i.test(
		text,
	);
}

/**
 * Pure: the Director's reply admits it could not answer. Phrases in the
 * languages the editor speaks; a miss only means the offer is not drawn under
 * that reply (the header button still opens the Help view).
 */
export function couldNotAnswer(reply: string): boolean {
	const t = reply.toLowerCase();
	return [
		/\bi (?:do not|don't|dont) know\b/,
		/\bi(?:'m| am) not (?:sure|able)\b/,
		/\bi (?:can(?:no|')t|could(?:n't| not)) (?:help|answer|find|tell|do that)\b/,
		/\bno (?:information|details) (?:about|on)\b/,
		/\bnot something i can\b/,
		/\bbeyond what i can\b/,
		// \b does not see accented letters as letters: these use Unicode lookarounds.
		/(?<!\p{L})(?:no sé|no puedo (?:ayudar|responder))(?!\p{L})/u,
		/(?<!\p{L})(?:je ne sais pas|je ne peux pas (?:aider|répondre))(?!\p{L})/u,
		/(?<!\p{L})(?:não sei|não posso (?:ajudar|responder))(?!\p{L})/u,
		/(?<!\p{L})(?:non lo so|non posso (?:aiutare|rispondere))(?!\p{L})/u,
		/わかりません|分かりません|お答えできません/,
		/不知道|无法回答|无法帮助/,
		/मुझे नहीं पता|मैं मदद नहीं कर सकता/,
	].some((re) => re.test(t));
}

/** What the editor's Help view reads (GET /api/highlevel-chat/thread). */
export interface SupportThreadView {
	access: SupportAccess;
	messages: Array<{ id: string; direction: "in" | "out"; body: string; at: string }>;
	unread: number;
	/** Questions left in the current 24 hours; null when the site sets no limit. */
	left: number | null;
}

/** The editor pages a guest opens carry the audience: guests never ask our server. */
export const SUPPORT_CHAT_META = "ae-support-chat";

/** Browser: the audience the page says the site allows, for guests (`off` when the page says nothing). */
export function supportAudienceFromPage(): SupportChatAudience {
	if (typeof document === "undefined") return "off";
	const v = document.querySelector(`meta[name="${SUPPORT_CHAT_META}"]`)?.getAttribute("content");
	return v === "members" || v === "paid" || v === "team" ? v : "off";
}
