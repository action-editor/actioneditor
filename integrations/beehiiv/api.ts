import { getBeehiivPublicationId } from "@/lib/site/account-pages";

/**
 * BeeHiiv's API, as this integration uses it. Nothing here touches our
 * database: the provider (provider.ts) reports what came back and core records
 * it in `marketing_subscriptions`.
 */

export const BEEHIIV_API = "https://api.beehiiv.com/v2";

/** BeeHiiv subscription statuses, plus `unknown` for anything new. */
export type BeehiivStatus =
	| "validating"
	| "invalid"
	| "pending"
	| "active"
	| "inactive"
	| "needs_attention"
	| "paused"
	| "unknown";

const KNOWN: ReadonlySet<string> = new Set([
	"validating",
	"invalid",
	"pending",
	"active",
	"inactive",
	"needs_attention",
	"paused",
]);

/** Pure: a raw status string from the API as a {@link BeehiivStatus}. */
export function mapBeehiivStatus(raw: unknown): BeehiivStatus {
	const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
	return KNOWN.has(s) ? (s as BeehiivStatus) : "unknown";
}

/** Pure: statuses under which the person receives (or is about to receive) emails. */
export function beehiivOptedIn(status: BeehiivStatus): boolean {
	return status === "active" || status === "pending" || status === "validating";
}

export interface BeehiivSubscription {
	id: string;
	email: string;
	status: BeehiivStatus;
}

export function beehiivHeaders(apiKey: string): HeadersInit {
	return {
		Authorization: `Bearer ${apiKey}`,
		"Content-Type": "application/json",
		Accept: "application/json",
	};
}

/** The API key, when the site also names its publication (the build, or /admin → Site): null means BeeHiiv is not set up. */
export function beehiivApiKey(): string | null {
	if (!getBeehiivPublicationId()) return null;
	return process.env.BEEHIIV_API_KEY?.trim() || null;
}

function publicationUrl(path: string): string {
	return `${BEEHIIV_API}/publications/${getBeehiivPublicationId()}${path}`;
}

function parseSubscription(json: unknown): BeehiivSubscription | null {
	const data = (json as { data?: Record<string, unknown> } | null)?.data;
	if (!data || typeof data.id !== "string") return null;
	return {
		id: data.id,
		email: typeof data.email === "string" ? data.email : "",
		status: mapBeehiivStatus(data.status),
	};
}

/** The subscription for this email, or null when BeeHiiv has none (404). Throws on any other failure. */
export async function fetchBeehiivSubscriptionByEmail(email: string): Promise<BeehiivSubscription | null> {
	const key = beehiivApiKey();
	const needle = email.trim().toLowerCase();
	if (!key || !needle) return null;
	const res = await fetch(publicationUrl(`/subscriptions/by_email/${encodeURIComponent(needle)}`), {
		headers: beehiivHeaders(key),
	});
	if (res.status === 404) return null;
	if (!res.ok) throw new Error(`beehiiv by_email failed: ${res.status}`);
	return parseSubscription(await res.json());
}

/** Request body for a sign-up subscribe. */
export function newsletterSubscribeBody(email: string, utmSource: string) {
	return {
		email,
		reactivate_existing: true,
		send_welcome_email: true,
		double_opt_override: "off" as const,
		utm_source: utmSource,
		utm_medium: "signup",
	};
}

/** Subscribe (or reactivate) this email. Null when BeeHiiv refused or could not be reached. */
export async function subscribeBeehiivEmail(email: string, utmSource: string): Promise<BeehiivSubscription | null> {
	const key = beehiivApiKey();
	const address = email.trim();
	if (!key || !address) return null;
	const res = await fetch(publicationUrl("/subscriptions"), {
		method: "POST",
		headers: beehiivHeaders(key),
		body: JSON.stringify(newsletterSubscribeBody(address, utmSource)),
	});
	if (!res.ok) {
		console.warn("[beehiiv] subscribe failed", res.status);
		return null;
	}
	return parseSubscription(await res.json());
}

/** Unsubscribe one subscription (BeeHiiv's update endpoint takes `unsubscribe: true`). */
export async function unsubscribeBeehiivSubscription(subscriptionId: string): Promise<void> {
	const key = beehiivApiKey();
	if (!key || !subscriptionId) return;
	const res = await fetch(publicationUrl(`/subscriptions/${subscriptionId}`), {
		method: "PUT",
		headers: beehiivHeaders(key),
		body: JSON.stringify({ unsubscribe: true }),
	});
	if (!res.ok) console.warn("[beehiiv] unsubscribe failed", res.status);
}

/**
 * Pure: BeeHiiv tags for a paid plan. The tag names are what the newsletter's
 * BeeHiiv segments filter on.
 */
export function beehiivTagsForPaid(): { add: string[]; remove: string[] } {
	return { add: ["member"], remove: ["free"] };
}

/** Add and remove tags on one subscription. One DELETE on .../tags with the names in the body; there is no per-tag path. */
export async function setBeehiivTags(
	subscriptionId: string,
	tags: { add: readonly string[]; remove: readonly string[] },
): Promise<void> {
	const key = beehiivApiKey();
	if (!key || !subscriptionId) return;
	const url = publicationUrl(`/subscriptions/${subscriptionId}/tags`);
	if (tags.add.length > 0) {
		const res = await fetch(url, { method: "POST", headers: beehiivHeaders(key), body: JSON.stringify({ tags: tags.add }) });
		if (!res.ok) console.warn("[beehiiv] add tags failed", res.status);
	}
	if (tags.remove.length > 0) {
		const res = await fetch(url, { method: "DELETE", headers: beehiivHeaders(key), body: JSON.stringify({ tags: tags.remove }) });
		if (!res.ok) console.warn("[beehiiv] remove tags failed", res.status);
	}
}

/** Set text fields on one subscription, by the field's name. BeeHiiv drops one the publication does not have and says so in `warnings`. */
export async function setBeehiivFields(subscriptionId: string, fields: ReadonlyArray<{ name: string; value: string }>): Promise<void> {
	const key = beehiivApiKey();
	if (!key || !subscriptionId || fields.length === 0) return;
	const res = await fetch(publicationUrl(`/subscriptions/${subscriptionId}`), {
		method: "PUT",
		headers: beehiivHeaders(key),
		body: JSON.stringify({ custom_fields: fields.map(({ name, value }) => ({ name, value })) }),
	});
	if (!res.ok) return console.warn("[beehiiv] set fields failed", res.status);
	const { warnings } = ((await res.json().catch(() => null)) ?? {}) as { warnings?: unknown[] };
	if (warnings?.length) console.warn("[beehiiv] fields not on the publication:", warnings.length);
}
