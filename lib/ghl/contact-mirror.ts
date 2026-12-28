import type { SupabaseClient } from "@supabase/supabase-js";
import { sharedGhlLocationId } from "@/lib/ghl/shared-location";
import { getSharedGhlToken } from "@/lib/ghl";
import { isPlaceholderAuthEmail } from "@/lib/auth/app-user";

/**
 * Every account that signs in is mirrored as a contact on the
 * app's shared HighLevel location, tagged with how it arrived and what it
 * holds (`app-signup`, `plan:STARTER`, `newsletter:on`). HighLevel is a CRM
 * here, never an identity provider. Which tags, and when, is the HighLevel
 * marketing provider's (integrations/highlevel); this file is the API. Nothing in this file throws, and callers
 * run it under `waitUntil`, so a HighLevel outage never blocks a sign-in.
 */

const GHL_API_BASE = process.env.GHL_API_BASE || "https://services.leadconnectorhq.com";
/** The HighLevel contacts API version these calls send. */
const CONTACTS_API_VERSION = "2021-07-28";

async function contactsFetch(path: string, init: RequestInit): Promise<Response> {
	const token = await getSharedGhlToken();
	return fetch(`${GHL_API_BASE}${path}`, {
		...init,
		headers: {
			Accept: "application/json",
			"Content-Type": "application/json",
			Version: CONTACTS_API_VERSION,
			Authorization: `Bearer ${token}`,
			...(init.headers ?? {}),
		},
	});
}

/** Pure: split a display name the way HighLevel's contact fields want it. */
export function splitContactName(name: string | null | undefined): {
	firstName?: string;
	lastName?: string;
} {
	const trimmed = (name ?? "").trim().replace(/^@/, "");
	if (!trimmed) return {};
	const [first, ...rest] = trimmed.split(/\s+/);
	return rest.length ? { firstName: first, lastName: rest.join(" ") } : { firstName: first };
}

/**
 * Create or update the contact for this email on the shared location and
 * return its id, or null when HighLevel could not be reached.
 */
export async function upsertSharedLocationContact(opts: {
	email: string;
	name?: string | null;
	tags?: readonly string[];
	source?: string;
}): Promise<string | null> {
	const email = opts.email.trim().toLowerCase();
	if (!email || isPlaceholderAuthEmail(email)) return null;
	// A site with no shared location keeps no contact list there.
	const locationId = sharedGhlLocationId();
	if (!locationId) return null;
	try {
		const res = await contactsFetch("/contacts/upsert", {
			method: "POST",
			body: JSON.stringify({
				locationId,
				email,
				...splitContactName(opts.name),
				tags: [...(opts.tags ?? [])],
				source: opts.source ?? "app signup",
			}),
		});
		if (!res.ok) {
			console.warn("[ghl-contact-mirror] upsert failed", res.status);
			return null;
		}
		const json = (await res.json().catch(() => null)) as { contact?: { id?: string } } | null;
		return json?.contact?.id ?? null;
	} catch (err) {
		console.warn("[ghl-contact-mirror] upsert skipped", err);
		return null;
	}
}

export async function storeGhlContactId(
	supabase: SupabaseClient,
	userId: string,
	contactId: string | null,
): Promise<void> {
	if (!userId || !contactId) return;
	const { error } = await supabase
		.from("users")
		.update({ ghl_contact_id: contactId })
		.eq("id", userId);
	if (error) console.warn("[ghl-contact-mirror] users write failed:", error.message);
}

/** Upsert the contact for this account and remember its id. Never throws. */
export async function mirrorUserToSharedLocation(
	supabase: SupabaseClient,
	user: { id: string; email: string; name?: string | null },
	tags: readonly string[],
): Promise<string | null> {
	const contactId = await upsertSharedLocationContact({ email: user.email, name: user.name, tags });
	await storeGhlContactId(supabase, user.id, contactId);
	return contactId;
}

/** Add tags to an existing contact (plan bought, newsletter toggled). Never throws. */
export async function addGhlContactTags(
	contactId: string | null | undefined,
	tags: readonly string[],
): Promise<void> {
	if (!contactId || tags.length === 0) return;
	try {
		const res = await contactsFetch(`/contacts/${encodeURIComponent(contactId)}/tags`, {
			method: "POST",
			body: JSON.stringify({ tags: [...tags] }),
		});
		if (!res.ok) console.warn("[ghl-contact-mirror] add tags failed", res.status);
	} catch (err) {
		console.warn("[ghl-contact-mirror] add tags skipped", err);
	}
}

/** Remove a tag from an existing contact. Never throws. */
export async function removeGhlContactTag(
	contactId: string | null | undefined,
	tag: string,
): Promise<void> {
	if (!contactId || !tag) return;
	try {
		const res = await contactsFetch(
			`/contacts/${encodeURIComponent(contactId)}/tags`,
			{ method: "DELETE", body: JSON.stringify({ tags: [tag] }) },
		);
		if (!res.ok && res.status !== 404) console.warn("[ghl-contact-mirror] remove tag failed", res.status);
	} catch (err) {
		console.warn("[ghl-contact-mirror] remove tag skipped", err);
	}
}

/**
 * Set text fields on an existing contact, by the field's key; an empty value clears it. HighLevel
 * skips a key the location has no field for (docs/marketing-fields.md). Never throws.
 */
export async function setGhlContactFields(
	contactId: string | null | undefined,
	fields: ReadonlyArray<{ key: string; value: string }>,
): Promise<void> {
	if (!contactId || fields.length === 0) return;
	try {
		const res = await contactsFetch(`/contacts/${encodeURIComponent(contactId)}`, {
			method: "PUT",
			body: JSON.stringify({ customFields: fields.map(({ key, value }) => ({ key, fieldValue: value })) }),
		});
		if (!res.ok) console.warn("[ghl-contact-mirror] set fields failed", res.status);
	} catch (err) {
		console.warn("[ghl-contact-mirror] set fields skipped", err);
	}
}
