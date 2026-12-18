/**
 * Calls to Upload-Post with a person's own API key. The key is theirs:
 * this install holds none of its own, and
 * a key never leaves the server.
 *
 * Server only.
 */

import type { FetchLike } from "@/lib/posting/types";
import { UPLOAD_POST_API_BASE } from "./map";

/** Long enough for Upload-Post to accept a post by address; a run that passes it is "unknown", never sent again. */
const TIMEOUT_MS = 45_000;

export interface UploadPostReply {
	status: number;
	body: unknown;
}

export function uploadPostBase(env: Record<string, string | undefined> = process.env): string {
	return (env.UPLOAD_POST_API_BASE?.trim() || UPLOAD_POST_API_BASE).replace(/\/+$/, "");
}

export async function uploadPostCall(
	apiKey: string,
	path: string,
	init: {
		method?: string;
		json?: unknown;
		fields?: Array<[string, string]>;
		idempotencyKey?: string;
		query?: Record<string, string>;
	} = {},
	fetchImpl: FetchLike = fetch,
): Promise<UploadPostReply> {
	const url = new URL(`${uploadPostBase()}${path}`);
	for (const [k, v] of Object.entries(init.query ?? {})) url.searchParams.set(k, v);
	const headers: Record<string, string> = { Authorization: `Apikey ${apiKey}` };
	let body: BodyInit | undefined;
	if (init.fields) {
		const form = new FormData();
		for (const [k, v] of init.fields) form.append(k, v);
		body = form;
	} else if (init.json !== undefined) {
		headers["Content-Type"] = "application/json";
		body = JSON.stringify(init.json);
	}
	if (init.idempotencyKey) headers["Idempotency-Key"] = init.idempotencyKey;
	const res = await fetchImpl(url, {
		method: init.method ?? (body ? "POST" : "GET"),
		headers,
		body,
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	return { status: res.status, body: await res.json().catch(() => null) };
}

export function isTimeout(err: unknown): boolean {
	const name = (err as { name?: string } | null)?.name;
	return name === "AbortError" || name === "TimeoutError";
}

/** The API key in what core stored for a connection. */
export function storedApiKey(stored: unknown): string | null {
	const key = (stored as { apiKey?: unknown } | null)?.apiKey;
	return typeof key === "string" && key.trim() ? key.trim() : null;
}
