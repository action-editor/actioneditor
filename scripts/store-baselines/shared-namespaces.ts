/**
 * The old shared namespaces: what the search store held before every account
 * got namespaces of its own (lib/source/store/account.ts). The app no longer
 * reads or writes them, and they are still billed for what they keep.
 *
 * `sharedNamespacesOf` picks them out of an organization's namespaces: the
 * live names with no account in front, nothing else. `markProduction` writes
 * the one-row namespace that says "production's organization"
 * (./org-guard.ts PRODUCTION_MARKER), which the guard told until now by the
 * rows these namespaces hold. `deleteNamespace` removes one, whole.
 *
 * Requests go straight to the store with the key: these names belong to no
 * account, so the app's own request function refuses them. Never prints or
 * keeps the key.
 */

import { LIVE_NAMESPACES, PRODUCTION_MARKER } from "./org-guard";

type Env = Record<string, string | undefined>;
type Fetch = (url: string, init: RequestInit) => Promise<Response>;
type Io = { env?: Env; fetch?: Fetch };

const TIMEOUT_MS = 30_000;

/** The old shared namespaces among these names, in the live names' order. An account's own (`a<24 hex>-...`) is never one. */
export function sharedNamespacesOf(names: readonly string[]): string[] {
	return LIVE_NAMESPACES.filter((n) => names.includes(n));
}

async function send(name: string, method: "POST" | "DELETE", body: unknown, io: Io): Promise<{ status: number; text: string }> {
	if (!/^[a-z0-9][a-z0-9-]{2,63}$/.test(name)) throw new Error(`not a namespace name: ${JSON.stringify(name).slice(0, 80)}`);
	const env = io.env ?? process.env;
	const key = (env.TURBOPUFFER_API_KEY ?? "").trim();
	if (!key) throw new Error("TURBOPUFFER_API_KEY is not set");
	const base = `https://${(env.TURBOPUFFER_REGION ?? "aws-us-east-1").trim()}.turbopuffer.com/v2/namespaces/${name}`;
	const res = await (io.fetch ?? fetch)(base, {
		method,
		headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(TIMEOUT_MS),
	});
	return { status: res.status, text: (await res.text()).slice(0, 300) };
}

/** Write the marker that says this organization is production's. Throws when the store refuses. */
export async function markProduction(io: Io = {}, now: () => number = Date.now): Promise<void> {
	const out = await send(PRODUCTION_MARKER, "POST", { upsert_rows: [{ id: "organization", is: "production", marked_at: new Date(now()).toISOString() }] }, io);
	if (out.status < 200 || out.status >= 300) throw new Error(`the production marker was not written (${out.status}: ${out.text})`);
}

/** Delete one old shared namespace, whole. Refuses any other name. Answers false when it was not there. */
export async function deleteNamespace(name: string, io: Io = {}): Promise<boolean> {
	if (!(LIVE_NAMESPACES as readonly string[]).includes(name)) throw new Error(`${name} is not one of the old shared namespaces`);
	const out = await send(name, "DELETE", undefined, io);
	if (out.status === 404) return false;
	if (out.status < 200 || out.status >= 300) throw new Error(`${name} was not deleted (${out.status}: ${out.text})`);
	return true;
}
