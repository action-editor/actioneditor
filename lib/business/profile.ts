/** A person's business: what they do, how far it reaches and where. Browser-safe; docs in docs/business-profiles.md. */

export const REACHES = ["local", "national", "international"] as const;
export type Reach = (typeof REACHES)[number];

export const MAX_INDUSTRIES = 8;
export const MAX_PLACES = 20;

export interface Option {
	id: string;
	label: string;
}

export interface BusinessProfile {
	website: string;
	industries: string[];
	reach: Reach | null;
	/** Ids from the places table. Labels travel beside them. */
	places: Option[];
	filledBy: "claude" | "person" | null;
}

export interface BusinessState {
	profile: BusinessProfile;
	industries: Option[];
	/** Claude can be asked about this person's business now. */
	canLookUp: boolean;
	/** There is a website or a social account for Claude to read. */
	hasPages: boolean;
	/** Claude can be asked for an industry's top accounts, where nobody has yet. */
	canFindAccounts: boolean;
}

export interface IndustryAccount {
	id: string;
	platform: string;
	handle: string;
	profileUrl: string;
	name: string;
	about: string;
	/** The page it was found on. */
	sourceUrl: string;
	/** The city or other place it is in, when known. */
	area: string;
	/** What it does well in its videos or posts, and the day of the newest one seen (YYYY-MM-DD); empty when the search did not show it. */
	style: string;
	lastPostOn: string;
	/** The views its posts usually get, as of when they were last read; null when they were not, or show none. */
	usualViews: number | null;
	/** The site's owner named it as one to learn from first (picked-accounts.ts). */
	picked?: true;
}

/** Everywhere: the area an international search is kept under. */
export const WORLD = "world";

export function isReach(value: unknown): value is Reach {
	return (REACHES as readonly unknown[]).includes(value);
}

/** Lower case, no accents or punctuation, single spaces: how names are compared and searched. */
export function searchKey(text: string): string {
	return text
		.normalize("NFD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, " ")
		.trim();
}

export const slugOf = (text: string): string => searchKey(text.replaceAll("&", " and ")).replaceAll(" ", "-");

/**
 * A website as typed ("example.com") to the address that is kept, or null when it is not a public
 * one. The query and fragment go: they can hold something private.
 */
export function readWebsite(text: string): string | null {
	return publicAddress(text, 200)?.address ?? null;
}

/** What says which page an address is of, where a site keeps that in the query: a place on a map, a video, an episode. */
const WHICH = ["cid", "place_id", "id", "v", "list", "i"];
/** Another public page of a business, such as its reviews, as typed: null when it is not one, as a search is not. Of the query only what says which page it is stays. */
export function readPage(text: string): string | null {
	const page = publicAddress(text, 600);
	const which = WHICH.flatMap((name) => {
		const value = page?.query.get(name);
		return value && /^[\w.:-]{1,120}$/.test(value) ? [`${name}=${value}`] : [];
	});
	if (!page || (!which.length && /\/search\/?$/i.test(page.address))) return null;
	return `${page.address}${which.length ? `?${which.join("&")}` : ""}`;
}

function publicAddress(text: string, max: number): { address: string; query: URLSearchParams } | null {
	const typed = text.trim();
	if (!typed || typed.length > 2 * max) return null;
	let url: URL;
	try {
		url = new URL(/^[a-z][a-z0-9+.-]*:/i.test(typed) ? typed : `https://${typed}`);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	if (url.username || url.password || url.port) return null;
	const host = url.hostname.replace(/\.$/, "");
	// A name with a real ending: no IP address, no machine on a private network.
	if (!/^([a-z0-9-]+\.)+([a-z]{2,}|xn--[a-z0-9-]+)$/.test(host) || /\.(local|internal|localhost|test|example|invalid|lan|home|corp)$/.test(host)) return null;
	const address = `${url.protocol}//${host}${url.pathname === "/" ? "" : url.pathname}`;
	return address.length <= max ? { address, query: url.searchParams } : null;
}

/** The areas a person's top accounts can be searched in: each place, its country, and the world. */
export function areasOf(places: readonly Option[]): Option[] {
	const out = new Map<string, string>();
	for (const p of places) out.set(p.id, p.label);
	for (const p of places) {
		const country = p.id.split("/")[0];
		if (!out.has(country)) out.set(country, p.label.split(", ").slice(p.id.split("/").length - 1).join(", "));
	}
	return [...[...out].map(([id, label]) => ({ id, label })), { id: WORLD, label: "" }];
}

/** The area a person's accounts are looked for in first. */
export const mainArea = (profile: Pick<BusinessProfile, "reach" | "places">): string => (profile.reach === "international" ? WORLD : areasOf(profile.places)[0].id);
