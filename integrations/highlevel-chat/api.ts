/**
 * HighLevel's Conversations API, for "Ask our team".
 * Server only. Every call uses the location's own token from this site's
 * HighLevel app (lib/ghl), which needs the conversations permissions
 * (app/api/ghl/auth/start/route.ts): a location installed before they were
 * asked for must reinstall the app.
 */

import { getValidLocationToken, sanitizeLocationId } from "@/lib/ghl";
import { splitContactName } from "@/lib/ghl/contact-mirror";
import { getServiceSupabase } from "@/lib/supabase/service";

const GHL_API_BASE = process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
/** Conversations endpoints are documented on this version. */
const CONVERSATIONS_VERSION = "2021-04-15";
const CONTACTS_VERSION = "2021-07-28";

export class HighLevelChatError extends Error {
	constructor(
		message: string,
		readonly status = 502,
	) {
		super(message);
	}
}

/** The location's token, or a clear error when the app is not on it. */
export async function locationToken(locationId: string): Promise<string> {
	const { data: loc } = await getServiceSupabase()
		.from("ghl_locations")
		.select("id")
		.eq("location_id", sanitizeLocationId(locationId))
		.eq("is_active", true)
		.limit(1)
		.maybeSingle();
	if (!loc) throw new HighLevelChatError(`HighLevel location ${locationId} is not connected to this site's app.`, 503);
	return getValidLocationToken((loc as { id: string }).id);
}

async function call<T>(token: string, path: string, init: RequestInit & { version?: string } = {}): Promise<T> {
	const res = await fetch(`${GHL_API_BASE}${path}`, {
		...init,
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Version: init.version ?? CONVERSATIONS_VERSION,
			Authorization: `Bearer ${token}`,
		},
		signal: init.signal ?? AbortSignal.timeout(15_000),
	});
	const text = await res.text();
	if (!res.ok) {
		const hint = res.status === 401 || res.status === 403 ? " (reinstall the HighLevel app with the conversations permissions)" : "";
		throw new HighLevelChatError(`HighLevel ${init.method ?? "GET"} ${path.split("?")[0]} answered ${res.status}${hint}: ${text.slice(0, 300)}`);
	}
	return (text ? JSON.parse(text) : {}) as T;
}

/** The contact for this email on the location, made when missing. */
export async function upsertContact(token: string, locationId: string, person: { email: string; name?: string | null }): Promise<string> {
	const json = await call<{ contact?: { id?: string } }>(token, "/contacts/upsert", {
		method: "POST",
		version: CONTACTS_VERSION,
		body: JSON.stringify({ locationId, email: person.email, ...splitContactName(person.name), source: "AI Director" }),
	});
	const id = json.contact?.id;
	if (!id) throw new HighLevelChatError("HighLevel made no contact.");
	return id;
}

/** The contact's conversation on the location, opened when it has none. */
export async function conversationFor(token: string, locationId: string, contactId: string): Promise<string> {
	const q = new URLSearchParams({ locationId, contactId, limit: "1" });
	const found = await call<{ conversations?: Array<{ id?: string }> }>(token, `/conversations/search?${q}`);
	const existing = found.conversations?.[0]?.id;
	if (existing) return existing;
	const made = await call<{ conversation?: { id?: string }; id?: string }>(token, "/conversations/", {
		method: "POST",
		body: JSON.stringify({ locationId, contactId }),
	});
	const id = made.conversation?.id ?? made.id;
	if (!id) throw new HighLevelChatError("HighLevel opened no conversation.");
	return id;
}

/**
 * Add the person's question to the conversation as an inbound message: with
 * the site's conversation provider when it has one ("Custom"), else as live chat.
 */
export async function addInboundMessage(
	token: string,
	opts: { conversationId: string; message: string; providerId: string | null; altId: string },
): Promise<{ messageId: string | null; channel: string }> {
	const channel = opts.providerId ? "Custom" : "Live_Chat";
	const json = await call<{ messageId?: string; id?: string }>(token, "/conversations/messages/inbound", {
		method: "POST",
		body: JSON.stringify({
			type: channel,
			conversationId: opts.conversationId,
			message: opts.message,
			altId: opts.altId,
			...(opts.providerId ? { conversationProviderId: opts.providerId } : {}),
		}),
	});
	return { messageId: json.messageId ?? json.id ?? null, channel };
}

/** Tell HighLevel a message sent to our provider reached the person. Best effort. */
export async function markDelivered(token: string, messageId: string): Promise<void> {
	await call(token, `/conversations/messages/${encodeURIComponent(messageId)}/status`, {
		method: "PUT",
		body: JSON.stringify({ status: "delivered" }),
	}).catch((err) => console.warn("[highlevel-chat] status not set:", err instanceof Error ? err.message : err));
}
