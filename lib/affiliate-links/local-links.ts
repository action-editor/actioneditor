/**
 * Affiliate links a guest keeps in this browser. A guest has no account, so
 * the Monetization dialog's Affiliate tab saves their links here instead of
 * through /api/affiliate-links. This module holds the rules: the same checks
 * and messages a save gets from the routes (with the same cleaners from
 * lib/affiliate-links/link-fields.ts), the row a save makes, and the body that
 * copies one to an account after sign-up. Pure and browser-safe; the rows are
 * read and written by packages/actioneditor-editor/services/local-affiliate-links.ts.
 */

import {
	type AffiliateLinkRecord,
	cleanAffiliateCommission,
	cleanAffiliateDescription,
	cleanAffiliateName,
	cleanAffiliatePages,
	cleanAffiliateUrl,
	cleanOptionalAffiliateUrl,
} from "@/lib/affiliate-links/link-fields";

/** Prefix of an affiliate link kept in this browser. */
export const LOCAL_AFFILIATE_PREFIX = "laff_";

/** Fired in this tab after a link kept in this browser is added, changed, deleted or copied to an account. */
export const LOCAL_AFFILIATE_LINKS_CHANGED_EVENT = "ec:local-affiliate-links-changed";

export function isLocalAffiliateId(id: string | null | undefined): boolean {
	return typeof id === "string" && id.startsWith(LOCAL_AFFILIATE_PREFIX);
}

export interface LocalAffiliateLinkRow extends AffiliateLinkRecord {
	createdAt: number;
	updatedAt: number;
	/** The account link this was copied to after sign-up. The copy here stays. */
	savedToAccountId?: string | null;
}

/** What the Affiliate tab's form saves: the fields of a POST to /api/affiliate-links. */
export interface AffiliateLinkInput {
	name: string;
	url: string;
	loginUrl?: string | null;
	description?: string | null;
	commissionKind?: string | null;
	commissionValue?: string | number | null;
	signupUrl?: string | null;
	tier2CommissionKind?: string | null;
	tier2CommissionValue?: string | number | null;
	pages?: Array<{ id?: string | null; label: string; url: string }>;
}

function randomPart(): string {
	return typeof crypto !== "undefined" && "randomUUID" in crypto
		? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
		: `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function newLocalAffiliateId(): string {
	return `${LOCAL_AFFILIATE_PREFIX}${randomPart()}`;
}

/** A landing page id shaped like the account's, so an edit keeps it (cleanAffiliatePages keeps uuid ids only). */
export function newLocalAffiliatePageId(): string {
	if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
	const hex = Array.from({ length: 32 }, () => Math.floor(Math.random() * 16).toString(16)).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * The row a save makes, or the error the routes give for the same input, in
 * their words. `previous` is the row being edited: it keeps its id, when it
 * was made, and whether it was copied to an account.
 */
export function localAffiliateRow(
	input: AffiliateLinkInput,
	previous: LocalAffiliateLinkRow | null,
	opts: { id?: string; now?: number; pageId?: () => string } = {},
): { ok: true; row: LocalAffiliateLinkRow } | { ok: false; error: string } {
	const name = cleanAffiliateName(input.name);
	if (!name) return { ok: false, error: "Name is required" };
	const url = cleanAffiliateUrl(input.url);
	if (!url) return { ok: false, error: "URL must start with http:// or https://" };
	const login = cleanOptionalAffiliateUrl(input.loginUrl);
	if (!login.ok) return { ok: false, error: "Login page must be empty or start with http:// or https://" };
	const signup = cleanOptionalAffiliateUrl(input.signupUrl);
	if (!signup.ok) return { ok: false, error: "Sign-up link must be empty or start with http:// or https://" };
	const commission = cleanAffiliateCommission(input.commissionKind, input.commissionValue);
	if (!commission.ok) return { ok: false, error: commission.error };
	const tier2 = cleanAffiliateCommission(input.tier2CommissionKind, input.tier2CommissionValue);
	if (!tier2.ok) return { ok: false, error: tier2.error };
	const pages = cleanAffiliatePages(input.pages, url);
	if (!pages.ok) return { ok: false, error: pages.error };

	const now = opts.now ?? Date.now();
	const pageId = opts.pageId ?? newLocalAffiliatePageId;
	const createdAt = previous?.createdAt ?? now;
	const landing = pages.pages.map((page) => ({ id: page.id ?? pageId(), label: page.label, url: page.url }));
	return {
		ok: true,
		row: {
			id: previous?.id ?? opts.id ?? newLocalAffiliateId(),
			name,
			// Like the routes: the first landing page is the link.
			url: landing[0]?.url ?? url,
			login_url: login.url,
			signup_url: signup.url,
			description: cleanAffiliateDescription(input.description ?? ""),
			commission_kind: commission.kind,
			commission_value: commission.value,
			tier2_commission_kind: tier2.kind,
			tier2_commission_value: tier2.value,
			pages: landing,
			created_at: new Date(createdAt).toISOString(),
			updated_at: new Date(now).toISOString(),
			createdAt,
			updatedAt: now,
			savedToAccountId: previous?.savedToAccountId ?? null,
		},
	};
}

/** Links not copied to an account yet, oldest first: what the account is offered after sign-up. */
export function pendingAccountCopies(rows: readonly LocalAffiliateLinkRow[]): LocalAffiliateLinkRow[] {
	return rows.filter((row) => !row.savedToAccountId).sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * The POST body that makes this link in an account.
 * Page ids are left out: the account makes its own, and a route given ids it
 * has never seen would update nothing instead of adding the pages.
 */
export function accountAffiliateBody(row: LocalAffiliateLinkRow): Record<string, unknown> {
	return {
		name: row.name,
		url: row.url,
		loginUrl: row.login_url ?? "",
		description: row.description ?? "",
		commissionKind: row.commission_kind,
		commissionValue: row.commission_value,
		signupUrl: row.signup_url ?? "",
		tier2CommissionKind: row.tier2_commission_kind,
		tier2CommissionValue: row.tier2_commission_value,
		pages: row.pages.map((page) => ({ label: page.label, url: page.url })),
	};
}
