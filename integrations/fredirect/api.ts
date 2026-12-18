/**
 * The fRedirect API calls this app makes (fRedirect's /api/v1, keyed per account), with only the
 * fields the app reads. `fredirect` names which of the person's fRedirects (an address); omitted,
 * the default one. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { fredirectRequest, listFredirectConnections } from "./client";

export type FredirectTraffic = { clicks: number; conversions: number; amount: number };

export type FredirectLink = {
	id: string;
	domainId: string;
	hostname: string;
	slug: string;
	publicUrl: string;
	destinationUrl: string;
	title: string | null;
	enabled: boolean;
	expiresAt: string | null;
	qrImageUrl: string;
	traffic: FredirectTraffic;
};

export type FredirectDomain = { id: string; hostname: string; kind: string; status: string };

export type FredirectStats = {
	clicks: number;
	uniques: number;
	conversions: number;
	subscribers: number;
	amount: number;
	byDay: Array<{ date: string; clicks: number; conversions: number; subscribers: number }>;
};

/** The fields fRedirect's POST /api/v1/links takes; the MCP tool passes its other fields through. */
export type NewFredirectLink = {
	domainId: string;
	destinationUrl: string;
	slug?: string;
	title?: string;
	[field: string]: unknown;
};

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const str = (v: unknown) => (typeof v === "string" ? v : "");
const strOrNull = (v: unknown) => (typeof v === "string" && v ? v : null);

export function toFredirectLink(raw: unknown): FredirectLink {
	const r = (raw ?? {}) as Record<string, unknown>;
	const t = (r.traffic ?? {}) as Record<string, unknown>;
	return {
		id: str(r.id),
		domainId: str(r.domainId),
		hostname: str(r.hostname),
		slug: str(r.slug),
		publicUrl: str(r.publicUrl),
		destinationUrl: str(r.destinationUrl),
		title: strOrNull(r.title),
		enabled: r.enabled !== false,
		expiresAt: strOrNull(r.expiresAt),
		qrImageUrl: str(r.qrImageUrl),
		traffic: { clicks: num(t.clicks), conversions: num(t.conversions), amount: num(t.amount) },
	};
}

export async function listFredirectLinks(supabase: SupabaseClient, userId: string, fredirect?: string): Promise<FredirectLink[]> {
	const json = await fredirectRequest<{ links?: unknown[] }>(supabase, userId, "/api/v1/links", { fredirect });
	return (json.links ?? []).map(toFredirectLink);
}

export async function getFredirectLink(supabase: SupabaseClient, userId: string, id: string, fredirect?: string): Promise<FredirectLink> {
	const json = await fredirectRequest<{ link?: unknown }>(supabase, userId, `/api/v1/links/${encodeURIComponent(id)}`, { fredirect });
	return toFredirectLink(json.link);
}

export async function createFredirectLink(supabase: SupabaseClient, userId: string, input: NewFredirectLink, fredirect?: string): Promise<FredirectLink> {
	const json = await fredirectRequest<{ link?: unknown }>(supabase, userId, "/api/v1/links", {
		fredirect,
		method: "POST",
		body: Object.fromEntries(Object.entries(input).filter(([, v]) => v !== undefined && v !== "")),
	});
	return toFredirectLink(json.link);
}

export async function listFredirectDomains(supabase: SupabaseClient, userId: string, fredirect?: string): Promise<FredirectDomain[]> {
	const json = await fredirectRequest<{ domains?: unknown[] }>(supabase, userId, "/api/v1/domains", { fredirect });
	return (json.domains ?? []).map((raw) => {
		const r = (raw ?? {}) as Record<string, unknown>;
		return { id: str(r.id), hostname: str(r.hostname), kind: str(r.kind), status: str(r.status) };
	});
}

export async function fredirectLinkStats(
	supabase: SupabaseClient,
	userId: string,
	id: string,
	range: { from?: string; to?: string } = {},
	fredirect?: string,
): Promise<FredirectStats> {
	const json = await fredirectRequest<Record<string, unknown>>(supabase, userId, `/api/v1/links/${encodeURIComponent(id)}/stats`, {
		fredirect,
		search: { from: range.from, to: range.to },
	});
	const byDay = Array.isArray(json.byDay) ? json.byDay : [];
	return {
		clicks: num(json.clicks),
		uniques: num(json.uniques),
		conversions: num(json.conversions),
		subscribers: num(json.subscribers),
		amount: num(json.amount),
		byDay: byDay.map((d) => {
			const r = (d ?? {}) as Record<string, unknown>;
			return { date: str(r.date), clicks: num(r.clicks), conversions: num(r.conversions), subscribers: num(r.subscribers) };
		}),
	};
}

/** One of the person's fRedirects and its domains, or why they could not be read. */
export type FredirectDomainsAt = { fredirect: string; isDefault: boolean; domains: FredirectDomain[]; error?: string };

/** The domains of every fRedirect the person connected (working connections only), the default first. */
export async function listAllFredirectDomains(supabase: SupabaseClient, userId: string): Promise<FredirectDomainsAt[]> {
	const rows = (await listFredirectConnections(supabase, userId)).filter((r) => r.ok);
	rows.sort((a, b) => Number(b.isDefault) - Number(a.isDefault));
	return Promise.all(
		rows.map(async (r) => {
			try {
				return { fredirect: r.origin, isDefault: r.isDefault, domains: await listFredirectDomains(supabase, userId, r.origin) };
			} catch (e) {
				return { fredirect: r.origin, isDefault: r.isDefault, domains: [], error: e instanceof Error ? e.message : "Could not reach it" };
			}
		}),
	);
}

/**
 * Which of the person's fRedirects holds the domain `domainId`, when they have several and the
 * default does not; undefined means the default.
 */
export async function fredirectForDomain(supabase: SupabaseClient, userId: string, domainId: string): Promise<string | undefined> {
	const rows = (await listFredirectConnections(supabase, userId)).filter((r) => r.ok);
	if (rows.length < 2) return undefined;
	for (const at of await listAllFredirectDomains(supabase, userId)) {
		if (at.domains.some((d) => d.id === domainId)) return at.isDefault ? undefined : at.fredirect;
	}
	return undefined;
}
