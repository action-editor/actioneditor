export type AffiliateCommissionKind = "percent" | "amount";

export type AffiliateLandingPage = {
	id: string;
	label: string;
	url: string;
};

export type AffiliateLinkRecord = {
	id: string;
	name: string;
	url: string;
	login_url: string | null;
	signup_url: string | null;
	description: string | null;
	commission_kind: AffiliateCommissionKind;
	commission_value: number | null;
	tier2_commission_kind: AffiliateCommissionKind;
	tier2_commission_value: number | null;
	pages: AffiliateLandingPage[];
	created_at?: string;
	updated_at?: string;
};

export const AFFILIATE_LINK_COLUMNS =
	"id, name, url, login_url, signup_url, description, commission_kind, commission_value, tier2_commission_kind, tier2_commission_value, created_at, updated_at";

export function cleanAffiliateName(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const name = raw.trim();
	if (!name || name.length > 80) return null;
	return name;
}

export function cleanAffiliateUrl(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const url = raw.trim();
	if (!url || url.length > 2048) return null;
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		return url;
	} catch {
		return null;
	}
}

/** Empty is allowed. A non-empty value must be an http(s) URL. */
export function cleanOptionalAffiliateUrl(raw: unknown): { ok: true; url: string | null } | { ok: false } {
	if (raw == null) return { ok: true, url: null };
	if (typeof raw !== "string") return { ok: false };
	const url = raw.trim();
	if (!url) return { ok: true, url: null };
	const cleaned = cleanAffiliateUrl(url);
	if (!cleaned) return { ok: false };
	return { ok: true, url: cleaned };
}

export function cleanAffiliateDescription(raw: unknown): string | null {
	if (typeof raw !== "string") return null;
	const text = raw.trim();
	if (!text) return null;
	return text.slice(0, 2000);
}

export function cleanAffiliateCommission(
	kindRaw: unknown,
	valueRaw: unknown,
): { ok: true; kind: AffiliateCommissionKind; value: number | null } | { ok: false; error: string } {
	const kind: AffiliateCommissionKind = kindRaw === "amount" ? "amount" : "percent";
	if (valueRaw == null || valueRaw === "") return { ok: true, kind, value: null };
	const value = typeof valueRaw === "number" ? valueRaw : Number(String(valueRaw).trim());
	if (!Number.isFinite(value) || value < 0) {
		return { ok: false, error: "Commission must be zero or more" };
	}
	if (kind === "percent" && value > 100) {
		return { ok: false, error: "Percentage commission cannot be more than 100" };
	}
	return { ok: true, kind, value: Math.round(value * 100) / 100 };
}

export function cleanAffiliatePages(
	raw: unknown,
	fallbackUrl: string,
): { ok: true; pages: Array<{ id: string | null; label: string; url: string }> } | { ok: false; error: string } {
	const rows = Array.isArray(raw) ? raw : [];
	const pages: Array<{ id: string | null; label: string; url: string }> = [];
	for (const row of rows) {
		if (!row || typeof row !== "object") continue;
		const record = row as Record<string, unknown>;
		const url = cleanAffiliateUrl(record.url);
		if (!url) {
			if (typeof record.url === "string" && record.url.trim()) {
				return { ok: false, error: "Each landing page needs an http:// or https:// link" };
			}
			continue;
		}
		const labelRaw = typeof record.label === "string" ? record.label.trim() : "";
		const id = typeof record.id === "string" && /^[0-9a-f-]{36}$/i.test(record.id) ? record.id : null;
		pages.push({
			id,
			label: (labelRaw || (pages.length === 0 ? "Affiliate link" : `Landing page ${pages.length + 1}`)).slice(0, 80),
			url,
		});
	}
	if (pages.length === 0) {
		pages.push({ id: null, label: "Affiliate link", url: fallbackUrl });
	}
	return { ok: true, pages };
}

export function presentAffiliateLink(
	row: Record<string, unknown>,
	pages: AffiliateLandingPage[] = [],
): AffiliateLinkRecord {
	const commission = cleanAffiliateCommission(row.commission_kind, row.commission_value);
	const tier2 = cleanAffiliateCommission(row.tier2_commission_kind, row.tier2_commission_value);
	const login = cleanOptionalAffiliateUrl(row.login_url);
	const signup = cleanOptionalAffiliateUrl(row.signup_url);
	const url = String(row.url ?? "");
	const landing = pages.length > 0 ? pages : url ? [{ id: "", label: "Affiliate link", url }] : [];
	return {
		id: String(row.id ?? ""),
		name: String(row.name ?? ""),
		url,
		login_url: login.ok ? login.url : null,
		signup_url: signup.ok ? signup.url : null,
		description: cleanAffiliateDescription(
			typeof row.description === "string" ? row.description : "",
		),
		commission_kind: commission.ok ? commission.kind : "percent",
		commission_value: commission.ok ? commission.value : null,
		tier2_commission_kind: tier2.ok ? tier2.kind : "percent",
		tier2_commission_value: tier2.ok ? tier2.value : null,
		pages: landing,
		created_at: typeof row.created_at === "string" ? row.created_at : undefined,
		updated_at: typeof row.updated_at === "string" ? row.updated_at : undefined,
	};
}

export function formatAffiliateCommission(
	kind: AffiliateCommissionKind,
	value: number | null,
): string | null {
	if (value == null) return null;
	if (kind === "amount") {
		const shown = Number.isInteger(value) ? String(value) : value.toFixed(2);
		return `$${shown}`;
	}
	const shown = Number.isInteger(value) ? String(value) : String(value);
	return `${shown}%`;
}
