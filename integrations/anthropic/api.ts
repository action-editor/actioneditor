/** What every request to Claude shares: the address, the version, the headers and how an error reads. */
import type { OwnKeyProviderErrorKind, VendorError } from "@/lib/llm/own-keys/provider";

export const LABEL = "Claude";
export const API = "https://api.anthropic.com";
/**
 * The current API version (api/versioning). On it a Messages request that carries `temperature`,
 * `top_p` or `top_k` is answered 400 on every model, so none is sent.
 */
const API_VERSION = "2026-10-21";

/**
 * A request a browser sends is cross-origin, and the API answers one only when it carries this
 * header (manage-claude/authentication, "Requests sent from a browser"). It says the person
 * chose to use their own key from their own browser, which is what a device key is.
 *
 * An organization with zero data retention, or a workspace with its own encryption key, takes no
 * browser request even so: the API answers 401 ("CORS requests are not allowed for this
 * Organization") though the key is good. That reads as a refused key here, with the API's line;
 * the same key works when it is kept on an account.
 */
const BROWSER_HEADER = "anthropic-dangerous-direct-browser-access";

/** Who is calling: our server, or a person's tab with a key kept on their device. */
export type Caller = "server" | "browser";

export function headers(key: string, caller: Caller): Record<string, string> {
	return {
		"x-api-key": key,
		"anthropic-version": API_VERSION,
		"content-type": "application/json",
		...(caller === "browser" ? { [BROWSER_HEADER]: "true" } : {}),
	};
}

/** `{ "type": "error", "error": { "type", "message" } }` */
export function readError(body: unknown): VendorError {
	const error = (body as { error?: { type?: unknown; message?: unknown } } | null)?.error;
	return { message: error?.message, code: error?.type };
}

/**
 * A spend limit that the key's owner set is answered 400, like a faulty request, and without an error code: only the
 * first words of its line say so (api/rate-limits, "Setting your own spend limit"). The other line is an empty balance.
 */
const SPENT = /^(you have reached your specified (workspace )?api usage limits|your credit balance is too low)/i;

export function classify(_status: number, error: VendorError): OwnKeyProviderErrorKind | null {
	return typeof error.message === "string" && SPENT.test(error.message) ? "rate_limited" : null;
}
