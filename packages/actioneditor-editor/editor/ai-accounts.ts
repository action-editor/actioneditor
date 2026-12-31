/**
 * Pure helpers for the Settings "AI accounts" cards (AiAccountsPanel.tsx): reading what
 * /api/user/provider-credentials answers, turning the typed fields into the body it takes, and
 * the few pieces of text that are worked out and not translated.
 *
 * No React and no server imports: test/ai-accounts-panel.test.ts runs these in Node.
 */
import type { ProviderBrowseKind, ProviderCredentialField, ProviderDescriptor } from "@/integrations/define";
import type { ProviderConnectionInfo } from "@/lib/credentials/provider-credentials";

/** One entry of `GET /api/user/provider-credentials`. */
export interface AiAccountProvider {
	id: string;
	label: string;
	summary: string;
	descriptor: ProviderDescriptor;
	connection: ProviderConnectionInfo | null;
}

export const PROVIDER_CREDENTIALS_PATH = "/api/user/provider-credentials";

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string {
	return typeof value === "string" ? value : "";
}

function readConnection(value: unknown, provider: string): ProviderConnectionInfo | null {
	if (!isRecord(value)) return null;
	const account = isRecord(value.account) ? value.account : null;
	const balance = account && isRecord(account.balance) && typeof account.balance.amount === "number" ? account.balance : null;
	const spent =
		account && isRecord(account.spent) && typeof account.spent.amount === "number" && typeof account.spent.days === "number" ? account.spent : null;
	return {
		provider: text(value.provider) || provider,
		connection: text(value.connection),
		isDefault: value.isDefault === true,
		hint: text(value.hint),
		account: account
			? {
					...(text(account.accountId) ? { accountId: text(account.accountId) } : {}),
					...(text(account.label) ? { label: text(account.label) } : {}),
					...(balance ? { balance: { amount: balance.amount as number, unit: text(balance.unit) } } : {}),
					...(spent ? { spent: { amount: spent.amount as number, unit: text(spent.unit), days: spent.days as number } } : {}),
				}
			: null,
		status: value.status === "needs_reconnect" ? "needs_reconnect" : "ok",
		lastError: text(value.lastError) || null,
		lastVerifiedAt: text(value.lastVerifiedAt) || null,
		createdAt: text(value.createdAt),
		name: text(value.name) || null,
		inUse: value.inUse !== false,
		...(typeof value.sharedBy === "string" ? { sharedBy: value.sharedBy } : {}),
	};
}

/**
 * The providers in a response body, in the server's order. An entry the card could not draw (no
 * id, no descriptor) is dropped, and a missing list inside a descriptor reads as empty, so a
 * half-filled manifest shows a plain card and never a blank panel.
 */
export function readProviderList(body: unknown): AiAccountProvider[] {
	if (!isRecord(body) || !Array.isArray(body.providers)) return [];
	const out: AiAccountProvider[] = [];
	for (const entry of body.providers) {
		if (!isRecord(entry) || !text(entry.id) || !isRecord(entry.descriptor)) continue;
		const d = entry.descriptor;
		const fields = (Array.isArray(d.credentialFields) ? d.credentialFields : []).filter(
			(f): f is ProviderCredentialField => isRecord(f) && Boolean(text(f.key)),
		);
		const browse = (Array.isArray(d.browse) ? d.browse : []).filter((b): b is ProviderBrowseKind => isRecord(b) && Boolean(text(b.kind)));
		out.push({
			id: text(entry.id),
			label: text(entry.label) || text(entry.id),
			summary: text(entry.summary),
			descriptor: {
				...(d as unknown as ProviderDescriptor),
				capabilities: (Array.isArray(d.capabilities) ? d.capabilities : []).filter((c) => typeof c === "string") as ProviderDescriptor["capabilities"],
				credentialFields: fields,
				browse,
				keysUrl: text(d.keysUrl),
			},
			connection: readConnection(entry.connection, text(entry.id)),
		});
	}
	return out;
}

/** The connection in a PUT answer, or null when the body carries none. */
export function readConnectionAnswer(body: unknown, provider: string): ProviderConnectionInfo | null {
	return isRecord(body) ? readConnection(body.connection, provider) : null;
}

/** The server's own sentence from an error body (`{ error, code? }`), or null. */
export function apiErrorMessage(body: unknown): string | null {
	if (!isRecord(body)) return null;
	const message = text(body.error).trim();
	return message || null;
}

/**
 * What the form sends: every field trimmed (a pasted key often carries a space or a newline),
 * and the fields still empty, in the card's order.
 */
export function secretsFromForm(
	fields: readonly Pick<ProviderCredentialField, "key">[],
	values: Readonly<Record<string, string | undefined>>,
): { secrets: Record<string, string>; missing: string[] } {
	const secrets: Record<string, string> = {};
	const missing: string[] = [];
	for (const field of fields) {
		const value = (values[field.key] ?? "").trim();
		if (value) secrets[field.key] = value;
		else missing.push(field.key);
	}
	return { secrets, missing };
}

/**
 * A manifest id as one segment of a message key, or null when it cannot be one ("a.b" would be
 * read as a path). "image.generate" style capabilities go through `capabilityMessageKey`.
 */
export function messageKeySegment(id: string): string | null {
	return /^[A-Za-z0-9_-]+$/.test(id) ? id : null;
}

/** "image.generate" → "imageGenerate": a capability as a message key. Null when it is not that shape. */
export function capabilityMessageKey(capability: string): string | null {
	const parts = capability.split(".");
	if (parts.some((p) => !/^[A-Za-z0-9]+$/.test(p))) return null;
	return parts.map((p, i) => (i === 0 ? p : p.charAt(0).toUpperCase() + p.slice(1))).join("");
}

/** The end of the key as the card shows it: "…a91f", whether or not the server sent the dots. */
export function keyHintText(hint: string): string {
	const tail = hint.replace(/^[.…•*\s]+/, "").trim();
	return tail ? `…${tail}` : "";
}

/**
 * A balance as the vendor words it. A three-letter currency code is written as money in the
 * reader's language ("$12.50"); anything else is the number and the vendor's own unit
 * ("1,200 credits"), which the caller may translate by unit first.
 */
export function formatBalance(balance: { amount: number; unit: string } | undefined | null, locale: string): { number: string; unit: string | null } | null {
	if (!balance || !Number.isFinite(balance.amount)) return null;
	const unit = balance.unit.trim();
	if (/^[A-Z]{3}$/.test(unit)) {
		try {
			return { number: new Intl.NumberFormat(locale, { style: "currency", currency: unit }).format(balance.amount), unit: null };
		} catch {
			// Not a currency this runtime knows: fall through to the plain number and unit.
		}
	}
	let number: string;
	try {
		number = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 }).format(balance.amount);
	} catch {
		number = String(balance.amount);
	}
	return { number, unit: unit || null };
}

/** Whether a link from a manifest may be opened: https only, so a bad manifest cannot hand the page a script URL. */
export function safeExternalUrl(url: string | undefined | null): string | null {
	if (!url) return null;
	try {
		const parsed = new URL(url.trim());
		return parsed.protocol === "https:" ? parsed.toString() : null;
	} catch {
		return null;
	}
}
