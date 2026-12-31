/**
 * "Ask our team": a person's question goes to
 * the site's HighLevel Conversations inbox, the team's replies come back by
 * webhook into `support_messages`, and the Director's Help view polls them.
 * Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import { isPlaceholderAuthEmail } from "@/lib/auth/app-user";
import { sendEmail } from "@/lib/email/send";
import { getEntitlements } from "@/lib/plan/entitlements-read";
import { appOrigin } from "@/lib/site/app-origin";
import { siteName } from "@/lib/site/name";
import { sharedGhlLocationId, siteSettings } from "@/lib/site/settings";
import {
	type SupportAccess,
	type SupportLevel,
	type SupportThreadView,
	supportAccess,
	supportLevelFromFeatures,
} from "@/lib/support-chat/access";
import { getServiceSupabase } from "@/lib/supabase/service";
import { addInboundMessage, conversationFor, HighLevelChatError, locationToken, markDelivered, upsertContact } from "./api";
import { composeQuestion, type TeamReply } from "./events";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A reply that comes while the person's editor has not polled for this long is also emailed. */
export const AWAY_AFTER_MS = 2 * 60 * 1000;

const PLAN_LABEL: Record<SupportLevel, string> = { guest: "Guest", free: "Free", paid: "Paid", team: "Team" };

export { HighLevelChatError };

/** The location questions go to: the site setting, else the shared location. */
export function chatLocationId(): string | null {
	return siteSettings().supportChatLocationId ?? sharedGhlLocationId();
}

/** What this account may do, from the site's setting and its plan. */
export async function accessFor(userId: string, supabase: SupabaseClient = getServiceSupabase()): Promise<{ access: SupportAccess; level: SupportLevel }> {
	const s = siteSettings();
	if (s.supportChat === "off" || !chatLocationId()) return { access: { can: false, why: "hidden" }, level: "free" };
	let level: SupportLevel = "free";
	try {
		level = supportLevelFromFeatures((await getEntitlements(userId, supabase)).features);
	} catch (err) {
		// An outage reads as Free: never blocks members, only paid-only sites.
		console.warn("[highlevel-chat] entitlements read failed:", err instanceof Error ? err.message : err);
	}
	return { access: supportAccess(s.supportChat, level, s.supportChatInvite), level };
}

async function sentToday(supabase: SupabaseClient, userId: string): Promise<number> {
	const { count } = await supabase
		.from("support_messages")
		.select("id", { count: "exact", head: true })
		.eq("user_id", userId)
		.eq("direction", "in")
		.gte("created_at", new Date(Date.now() - DAY_MS).toISOString());
	return count ?? 0;
}

/** The person's thread for the Help view; `seen` records the poll, `read` marks replies shown. */
export async function readThread(userId: string, opts: { read?: boolean } = {}): Promise<SupportThreadView> {
	const supabase = getServiceSupabase();
	const { access } = await accessFor(userId, supabase);
	const [{ data: thread }, { data: rows }, used] = await Promise.all([
		supabase.from("support_threads").select("last_read_at").eq("user_id", userId).maybeSingle(),
		supabase
			.from("support_messages")
			.select("id, direction, body, created_at")
			.eq("user_id", userId)
			.order("created_at", { ascending: false })
			.limit(100),
		access.can ? sentToday(supabase, userId) : Promise.resolve(0),
	]);
	const messages = ((rows ?? []) as Array<{ id: string; direction: "in" | "out"; body: string; created_at: string }>)
		.reverse()
		.map((m) => ({ id: m.id, direction: m.direction, body: m.body, at: m.created_at }));
	const readAt = (thread as { last_read_at?: string | null } | null)?.last_read_at ?? null;
	const unread = opts.read ? 0 : messages.filter((m) => m.direction === "out" && (!readAt || m.at > readAt)).length;
	if (thread) {
		const now = new Date().toISOString();
		await supabase
			.from("support_threads")
			.update({ last_seen_at: now, ...(opts.read ? { last_read_at: now } : {}) })
			.eq("user_id", userId);
	}
	const limit = siteSettings().supportChatDailyLimit;
	return { access, messages, unread, left: limit > 0 ? Math.max(0, limit - used) : null };
}

export class AskRefused extends Error {
	constructor(
		message: string,
		readonly status: number,
		readonly access?: SupportAccess,
	) {
		super(message);
	}
}

/** Send a question to the team. Returns the stored message's id. */
export async function askTeam(
	userId: string,
	input: { question: string; page?: string | null; directorReply?: string | null; site: string },
): Promise<{ id: string }> {
	const supabase = getServiceSupabase();
	const { access, level } = await accessFor(userId, supabase);
	if (!access.can) throw new AskRefused("Asking the team is not open to this account.", 403, access);
	const settings = siteSettings();
	const limit = settings.supportChatDailyLimit;
	if (limit > 0 && (await sentToday(supabase, userId)) >= limit) {
		throw new AskRefused(`You can send ${limit} questions a day. Try again tomorrow.`, 429);
	}
	const body = composeQuestion(input.question, {
		plan: PLAN_LABEL[level],
		site: input.site,
		page: input.page,
		directorReply: input.directorReply,
	});
	if (!body) throw new AskRefused("Type a question first.", 400);

	const locationId = chatLocationId();
	if (!locationId) throw new AskRefused("This site has no HighLevel location for questions.", 503);
	const { data: user } = await supabase.from("users").select("email, name, ghl_contact_id").eq("id", userId).maybeSingle();
	const email = (user as { email?: string | null } | null)?.email?.trim().toLowerCase() ?? "";
	if (!email || isPlaceholderAuthEmail(email)) throw new AskRefused("Add an email address to your account first, so the team can answer.", 400);

	const token = await locationToken(locationId);
	const { data: thread } = await supabase
		.from("support_threads")
		.select("location_id, contact_id, conversation_id")
		.eq("user_id", userId)
		.maybeSingle();
	const t = thread as { location_id: string; contact_id: string; conversation_id: string | null } | null;
	let contactId = t?.location_id === locationId ? t.contact_id : null;
	if (!contactId) {
		const mirrored = (user as { ghl_contact_id?: string | null } | null)?.ghl_contact_id ?? null;
		contactId =
			mirrored && locationId === sharedGhlLocationId()
				? mirrored
				: await upsertContact(token, locationId, { email, name: (user as { name?: string | null } | null)?.name });
	}
	const conversationId =
		(t?.location_id === locationId && t.contact_id === contactId && t.conversation_id) || (await conversationFor(token, locationId, contactId));
	const now = new Date().toISOString();
	await supabase.from("support_threads").upsert(
		{ user_id: userId, location_id: locationId, contact_id: contactId, conversation_id: conversationId, last_seen_at: now, updated_at: now },
		{ onConflict: "user_id" },
	);

	const { data: row, error } = await supabase
		.from("support_messages")
		.insert({ user_id: userId, direction: "in", body: input.question.trim() })
		.select("id")
		.single();
	if (error || !row) throw new AskRefused(`Could not save the question: ${error?.message ?? "no row"}`, 500);
	const id = (row as { id: string }).id;
	try {
		const sent = await addInboundMessage(token, { conversationId, message: body, providerId: settings.supportChatProviderId, altId: id });
		await supabase.from("support_messages").update({ ghl_message_id: sent.messageId, channel: sent.channel }).eq("id", id);
	} catch (err) {
		// Not in HighLevel: take it back, so the count and the thread stay true.
		await supabase.from("support_messages").delete().eq("id", id);
		throw err;
	}
	return { id };
}

/** Store a team reply from a webhook. Returns what was done, for the log. */
export async function recordTeamReply(reply: TeamReply): Promise<"stored" | "duplicate" | "no_thread"> {
	const supabase = getServiceSupabase();
	const { data: thread } = await supabase
		.from("support_threads")
		.select("user_id, conversation_id, last_seen_at")
		.eq("location_id", reply.locationId)
		.eq("contact_id", reply.contactId)
		.limit(1)
		.maybeSingle();
	const t = thread as { user_id: string; conversation_id: string | null; last_seen_at: string | null } | null;
	if (!t) return "no_thread";
	if (t.conversation_id && reply.conversationId && reply.conversationId !== t.conversation_id) return "no_thread";

	const { data: row, error } = await supabase
		.from("support_messages")
		.insert({ user_id: t.user_id, direction: "out", body: reply.body, channel: reply.channel, ghl_message_id: reply.messageId })
		.select("id")
		.single();
	if (error) {
		if (error.code === "23505") return "duplicate";
		throw new Error(`support_messages insert failed: ${error.message}`);
	}
	if (reply.viaProvider) {
		await locationToken(reply.locationId)
			.then((token) => markDelivered(token, reply.messageId))
			.catch(() => undefined);
	}
	const away = !t.last_seen_at || Date.now() - Date.parse(t.last_seen_at) > AWAY_AFTER_MS;
	// SMS and email replies reach the person through HighLevel itself.
	const reachedThem = /sms|email/i.test(reply.channel ?? "");
	if (away && !reachedThem && siteSettings().supportChatEmailAway) await emailReply(supabase, t.user_id, (row as { id: string }).id, reply.body);
	return "stored";
}

async function emailReply(supabase: SupabaseClient, userId: string, messageId: string, body: string): Promise<void> {
	try {
		const { data: user } = await supabase.from("users").select("email").eq("id", userId).maybeSingle();
		const to = (user as { email?: string | null } | null)?.email?.trim();
		if (!to || isPlaceholderAuthEmail(to)) return;
		const site = siteName();
		const origin = appOrigin({ forOthers: true });
		const link = origin ? `${origin}/app` : null;
		const escaped = body.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/\n/g, "<br>");
		const sent = await sendEmail({
			to,
			subject: `${site}: our team answered your question`,
			text: `${body}\n\n${link ? `Reply in the AI Director's Help view: ${link}` : "Reply in the AI Director's Help view."}`,
			html: `<p>${escaped}</p>${link ? `<p><a href="${link}">Reply in the AI Director</a></p>` : ""}`,
			idempotencyKey: `support-reply/${messageId}`,
			tags: { kind: "support-reply" },
		});
		if (sent) await supabase.from("support_messages").update({ emailed_at: new Date().toISOString() }).eq("id", messageId);
	} catch (err) {
		console.warn("[highlevel-chat] reply email failed:", err instanceof Error ? err.message : err);
	}
}
