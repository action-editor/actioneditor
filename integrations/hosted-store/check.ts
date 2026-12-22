/**
 * The setup page's Test for the hosted search store: ask the hosting site's
 * gateway for this install's status. Reads only; the answer never holds the
 * key. Server only.
 */

import { HOSTED_STORE_KEY_ENV, resumeHostedStore, storeEndpoint } from "@/lib/source/store/endpoint";

type Env = Record<string, string | undefined>;
type Check = { ok: boolean; detail: string; code?: string; values?: Record<string, string | number> };

export async function checkHostedStoreSetup(opts: { env?: Env; fetch?: typeof fetch } = {}): Promise<Check> {
	const env = opts.env ?? process.env;
	if (!(env[HOSTED_STORE_KEY_ENV] ?? "").trim()) return { ok: false, code: "hostedStoreNotSet", detail: "No hosted store key is set." };
	if ((env.TURBOPUFFER_API_KEY ?? "").trim()) {
		return { ok: true, code: "hostedStoreUnused", detail: "A turbopuffer key of your own is set, so the hosted store is not used." };
	}
	// The owner is looking now: a store left alone for its balance is asked again.
	resumeHostedStore();
	const at = storeEndpoint(env);
	if (!at || at.kind !== "hosted") return { ok: false, code: "hostedStoreBadAddress", detail: "The hosting site's address is not an https address." };
	let res: Response;
	try {
		res = await (opts.fetch ?? fetch)(`${at.base}/status`, { headers: { Authorization: `Bearer ${at.key}` }, signal: AbortSignal.timeout(15_000) });
	} catch {
		return { ok: false, code: "hostedStoreUnreachable", detail: "The hosting site did not answer." };
	}
	if (res.status === 404) return { ok: false, code: "hostedStoreOff", detail: "That site does not host a search store." };
	if (res.status === 401) return { ok: false, code: "hostedStoreRefused", detail: "The hosting site did not accept this key." };
	if (!res.ok) return { ok: false, code: "hostedStoreUnreachable", detail: `The hosting site answered ${res.status}.` };
	const body = (await res.json().catch(() => ({}))) as { balanceMicros?: unknown; kept?: { hours?: unknown }; canWrite?: unknown; canSearch?: unknown };
	const balance = ((Number(body.balanceMicros) || 0) / 1_000_000).toFixed(2);
	const hours = Number(Number(body.kept?.hours) || 0).toFixed(1);
	if (body.canWrite === false || body.canSearch === false) {
		return { ok: false, code: "hostedStoreEmpty", values: { balance, hours }, detail: `The key is accepted, but the balance ($${balance}) is used up: ${hours} hours are kept. Add to it on the hosting site.` };
	}
	return { ok: true, code: "hostedStoreAccepted", values: { balance, hours }, detail: `The key is accepted. Balance $${balance}; ${hours} hours kept.` };
}
