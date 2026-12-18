/**
 * One mapping from what an adapter throws (`ProviderError`, lib/generators/types.ts) to what a
 * person reads and what a route answers. Used by the browse, import, models and generate routes
 * (lib/generators/provider-http.ts) and by the import itself (lib/generators/import.ts), so the
 * same failure reads the same everywhere.
 *
 * Pure: no Node, no Supabase, no env reads.
 */
import { ProviderError, type ProviderErrorCode, type ProviderSecrets } from "@/lib/generators/types";

/** The HTTP status a route answers for each code. 401 is kept for "no session", so a refused key is 409 like `not_connected`. */
export const PROVIDER_ERROR_STATUS: Record<ProviderErrorCode, number> = {
	bad_key: 409,
	no_credit: 402,
	invalid_request: 400,
	not_found: 404,
	rate_limited: 429,
	unavailable: 503,
	unsupported: 400,
};

/** A vendor's own words with every stored secret taken out, cut to a sentence's length. */
export function withoutSecrets(text: string, secrets?: ProviderSecrets | null): string {
	let out = text;
	for (const value of Object.values(secrets ?? {})) {
		if (typeof value === "string" && value.length >= 6) out = out.split(value).join("…");
	}
	return out.replace(/\s+/g, " ").trim().slice(0, 300);
}

/**
 * The sentence for a failed vendor call. The vendor's own message is used only where it says
 * what to change (`invalid_request`, `unsupported`); the rest are fixed.
 */
export function providerErrorSentence(code: ProviderErrorCode, label: string, vendorMessage?: string, secrets?: ProviderSecrets | null): string {
	const said = vendorMessage ? withoutSecrets(vendorMessage, secrets) : "";
	switch (code) {
		case "bad_key":
			return `${label} refused your key. Connect it again in Settings.`;
		case "no_credit":
			return `Your ${label} account does not have enough credit for this.`;
		case "invalid_request":
			return said || `${label} refused the request.`;
		case "not_found":
			return `${label} could not find that. It may have been deleted there.`;
		case "rate_limited":
			return `${label} is limiting requests right now. Try again in a minute.`;
		case "unavailable":
			return `${label} did not answer. Try again.`;
		case "unsupported":
			return said || `${label} cannot do that.`;
	}
}

export interface MappedProviderError {
	status: number;
	/** A `ProviderErrorCode`, or `provider_error` for anything an adapter should not have thrown. */
	code: ProviderErrorCode | "provider_error";
	message: string;
}

/** Any thrown value as a status, a code and a sentence. Something that is not a `ProviderError` is never quoted. */
export function mapProviderError(err: unknown, label: string, secrets?: ProviderSecrets | null): MappedProviderError {
	if (err instanceof ProviderError) {
		return {
			status: PROVIDER_ERROR_STATUS[err.code] ?? 502,
			code: err.code,
			message: providerErrorSentence(err.code, label, err.message, secrets),
		};
	}
	return { status: 502, code: "provider_error", message: `${label} could not be reached. Try again.` };
}
