/**
 * A person's own AI keys, from the tab: what the account has connected, which kinds of
 * work use a key, and one question answered through it. The key itself never reaches the
 * tab; `/api/llm/own-key/complete` calls the provider on the server.
 *
 * Browser-safe: fetch only. A guest has no account, so nothing is fetched for them.
 */

import type { SaveAs } from "@/lib/keys/key-names";
import { getEditorHost } from "@/packages/editor-host";
import {
	emptyOwnKeyUses,
	normalizeOwnKeyUses,
	type OwnKeyChoice,
	type OwnKeyModel,
	type OwnKeyProviderId,
	type OwnKeyRequest,
	type OwnKeysState,
	type OwnKeyUse,
	type OwnKeyUses,
} from "./uses";

const EMPTY: OwnKeysState = { configured: false, providers: [], uses: emptyOwnKeyUses() };

let state: OwnKeysState | null = null;
let loading: Promise<OwnKeysState> | null = null;
const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

function accept(raw: unknown): OwnKeysState {
	const body = raw && typeof raw === "object" ? (raw as Partial<OwnKeysState>) : {};
	return {
		configured: body.configured === true,
		providers: Array.isArray(body.providers) ? body.providers : [],
		uses: normalizeOwnKeyUses(body.uses),
	};
}

/** Called when the state changes (a key saved or removed, a use changed, the first load). */
export function subscribeOwnKeys(listener: () => void): () => void {
	listeners.add(listener);
	return () => listeners.delete(listener);
}

/** What is known now, without waiting. Null until the first load has finished. */
export function ownKeysStateSync(): OwnKeysState | null {
	return state;
}

/** The account's keys and uses. Loaded once per page; `force` reads again. */
export function loadOwnKeys(force = false): Promise<OwnKeysState> {
	if (typeof window === "undefined" || !getEditorHost().libraries.account) return Promise.resolve(EMPTY);
	if (state && !force) return Promise.resolve(state);
	if (loading && !force) return loading;
	const request = fetch("/api/user/ai-keys", { credentials: "same-origin", cache: "no-store" })
		.then(async (res) => (res.ok ? accept(await res.json()) : EMPTY))
		.catch(() => EMPTY)
		.then((next) => {
			if (loading === request) loading = null;
			state = next;
			emit();
			return next;
		});
	loading = request;
	return request;
}

/** Put a state the server just returned in place (after a save), and tell listeners. */
export function setOwnKeysState(next: unknown): OwnKeysState {
	state = accept(next);
	emit();
	return state;
}

/** The choice for one kind of work, or null when no key is used. Loads once if needed. */
export async function ownKeyChoice(use: OwnKeyUse): Promise<OwnKeyChoice | null> {
	return (await loadOwnKeys()).uses[use];
}

/** The same, from what is already loaded. Null before the first load. */
export function ownKeyChoiceSync(use: OwnKeyUse): OwnKeyChoice | null {
	return state?.uses[use] ?? null;
}

/** A failed answer through a person's key. `code` says why when the server knows. */
export class OwnKeyError extends Error {
	readonly code: string;
	readonly status: number;
	constructor(message: string, code: string, status: number) {
		super(message);
		this.name = "OwnKeyError";
		this.code = code;
		this.status = status;
	}
}

/**
 * One answer through the account's key for this kind of work. Throws `OwnKeyError`
 * (code "no_key" when the use has none, "key_refused" when the provider rejected the key)
 * and `Error("Stopped")` when the signal aborts.
 */
export async function completeViaOwnKey(
	use: OwnKeyUse,
	request: OwnKeyRequest,
	signal?: AbortSignal,
): Promise<string> {
	let res: Response;
	try {
		res = await fetch("/api/llm/own-key/complete", {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ use, ...request }),
			signal,
		});
	} catch (err) {
		if (signal?.aborted) throw new Error("Stopped");
		throw err;
	}
	const body = (await res.json().catch(() => null)) as { text?: unknown; error?: unknown; code?: unknown } | null;
	if (!res.ok) {
		const message = typeof body?.error === "string" ? body.error : "Your AI key could not answer.";
		const code = typeof body?.code === "string" ? body.code : "failed";
		// The stored state is stale when the server says the use has no working key.
		if (code === "no_key" || code === "key_refused") void loadOwnKeys(true);
		throw new OwnKeyError(message, code, res.status);
	}
	return typeof body?.text === "string" ? body.text : "";
}

/** The models the connected key can use at one provider, read from the provider now. */
export async function listOwnKeyModels(provider: OwnKeyProviderId): Promise<OwnKeyModel[]> {
	const res = await fetch(`/api/user/ai-keys/models?provider=${encodeURIComponent(provider)}`, {
		credentials: "same-origin",
		cache: "no-store",
	});
	const body = (await res.json().catch(() => null)) as { models?: unknown; error?: unknown } | null;
	if (!res.ok) throw new Error(typeof body?.error === "string" ? body.error : "Could not read the models.");
	return Array.isArray(body?.models) ? (body.models as OwnKeyModel[]) : [];
}

/** Keep a key after the server has checked it with the provider (`as`: which one it replaces, or the name it is added with). Returns the new state. */
export async function saveOwnKey(provider: OwnKeyProviderId, key: string, as: SaveAs = {}): Promise<OwnKeysState> {
	return write("PUT", { provider, key, ...as });
}

/** Remove a key (left out: the one in use). With a provider's last one, uses that pointed at it go back to the default. */
export async function removeOwnKey(provider: OwnKeyProviderId, connection?: string): Promise<OwnKeysState> {
	return write("DELETE", { provider, connection });
}

/** Change which kinds of work use a key. Uses left out are unchanged; null clears one. */
export async function saveOwnKeyUses(uses: Partial<OwnKeyUses>): Promise<OwnKeysState> {
	return write("PATCH", { uses });
}

async function write(method: "PUT" | "DELETE" | "PATCH", payload: unknown): Promise<OwnKeysState> {
	const res = await fetch("/api/user/ai-keys", {
		method,
		credentials: "same-origin",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(payload),
	});
	const body = (await res.json().catch(() => null)) as { error?: unknown; state?: unknown } | null;
	if (!res.ok) throw new Error(typeof body?.error === "string" ? body.error : "That did not save.");
	return setOwnKeysState(body?.state);
}
