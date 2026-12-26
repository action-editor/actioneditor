/**
 * "Set up my Space": copies our public worker Space (EDITOR_SPACE_TO_DUPLICATE) into the person's
 * own Hugging Face account with their Hugging Face sign-in, with the Action Editor key it links
 * with already set as its AE_API_KEY secret, and this site's address as AE_APP_URL. Replaces the
 * manual Duplicate → paste a key → paste the address steps of Settings → Your own cloud machine.
 *
 * Our server runs it for a sign-in kept on the account (app/api/user/own-cloud, action "create");
 * the tab runs it for one kept in this browser (OwnCloudPanel), so that token never reaches us.
 * Needs the contribute-repos scope (creating a repository; HF_SPACE_SCOPE in hf-oauth.ts).
 *
 * Pure apart from the fetch it is given; tested in test/hf-worker-space.test.ts.
 */

import { EDITOR_SPACE_TO_DUPLICATE } from "@/lib/node-link/browser-spaces";

const HUB = "https://huggingface.co";

/** The template's id (owner/name), from its address. */
export const WORKER_SPACE_TEMPLATE_ID = EDITOR_SPACE_TO_DUPLICATE.replace(/^https:\/\/huggingface\.co\/spaces\//, "");

/** The new Space's name; a taken name moves on to name-2, name-3, … */
export const WORKER_SPACE_NAME = "action-editor-worker";
const MAX_TRIES = 5;

type FetchLike = typeof fetch;

export type WorkerSpaceResult =
	| { ok: true; spaceId: string; spaceUrl: string }
	| { ok: false; reason: "needs_pro" | "needs_scope" | "taken" | "refused" | "unreachable"; message: string };

export interface HfAccount {
	name: string;
	isPro: boolean;
}

const UNREACHABLE = { ok: false, reason: "unreachable", message: "Hugging Face did not answer. Try again in a minute." } as const;

/** The token's account and whether it has PRO (Hugging Face runs Docker Spaces only on paid accounts). */
export async function hfAccountOf(token: string, fetchImpl: FetchLike = fetch): Promise<HfAccount | null> {
	const res = await fetchImpl(`${HUB}/api/whoami-v2`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(20_000) }).catch(() => null);
	if (!res?.ok) return null;
	const body = (await res.json().catch(() => null)) as { name?: unknown; isPro?: unknown } | null;
	return typeof body?.name === "string" && body.name ? { name: body.name, isPro: body.isPro === true } : null;
}

/** The Space's own address, as Hugging Face names it: owner-name.hf.space, lower case, dots and underscores as dashes. */
export function workerSpaceUrl(spaceId: string): string {
	return `https://${spaceId.replace(/[/_.]/g, "-").toLowerCase()}.hf.space`;
}

/** The candidate names, in order. */
export function workerSpaceNames(): string[] {
	return Array.from({ length: MAX_TRIES }, (_, i) => (i === 0 ? WORKER_SPACE_NAME : `${WORKER_SPACE_NAME}-${i + 1}`));
}

/**
 * Duplicates the template into `account`'s namespace. `apiKey` is the Action Editor key the Space
 * links with (made for it just before); `appUrl` the site it links to.
 */
export async function createWorkerSpace(
	opts: { token: string; account: HfAccount; apiKey: string; appUrl: string },
	fetchImpl: FetchLike = fetch,
): Promise<WorkerSpaceResult> {
	if (!opts.account.isPro) {
		return {
			ok: false,
			reason: "needs_pro",
			message: "Hugging Face runs this kind of Space only on paid accounts. Get Hugging Face PRO ($9 a month), then press Set up again.",
		};
	}
	for (const name of workerSpaceNames()) {
		const spaceId = `${opts.account.name}/${name}`;
		const res = await fetchImpl(`${HUB}/api/spaces/${WORKER_SPACE_TEMPLATE_ID}/duplicate`, {
			method: "POST",
			headers: { authorization: `Bearer ${opts.token}`, "content-type": "application/json" },
			body: JSON.stringify({
				repository: spaceId,
				hardware: "cpu-basic",
				secrets: [{ key: "AE_API_KEY", value: opts.apiKey, description: "Your Action Editor API key (made by Set up my Space)" }],
				variables: [{ key: "AE_APP_URL", value: opts.appUrl }],
			}),
			signal: AbortSignal.timeout(60_000),
		}).catch(() => null);
		if (!res) return UNREACHABLE;
		if (res.ok) return { ok: true, spaceId, spaceUrl: workerSpaceUrl(spaceId) };
		if (res.status === 409) continue;
		const said = await res
			.json()
			.then((b: { error?: unknown }) => (typeof b?.error === "string" ? b.error : ""))
			.catch(() => "");
		if (res.status === 401 || res.status === 403) {
			return {
				ok: false,
				reason: "needs_scope",
				message: "This Hugging Face sign-in may not create a Space. Press Set up again and allow creating repositories.",
			};
		}
		return { ok: false, reason: "refused", message: `Hugging Face refused to make the Space${said ? `: ${said}` : ` (${res.status})`}.` };
	}
	return {
		ok: false,
		reason: "taken",
		message: `Your Hugging Face account already has Spaces named ${WORKER_SPACE_NAME} through ${WORKER_SPACE_NAME}-${MAX_TRIES}. Delete one you no longer use, then press Set up again.`,
	};
}

/** How a Space answered being woken (wakeSleepingSpace). */
export type SpaceWake = "restarted" | "awake" | "paused" | "not_found" | "refused" | "unreachable";

/**
 * The Space id (owner/name) whose address is `spaceAddress` (https://owner-name.hf.space), among
 * the Spaces of the token's account and its organisations. The address alone cannot be read back
 * into an id: dashes, dots and underscores all become dashes in it.
 */
export async function spaceIdForAddress(token: string, spaceAddress: string, fetchImpl: FetchLike = fetch): Promise<string | null | "unreachable"> {
	let origin: string;
	try {
		origin = new URL(spaceAddress).origin.toLowerCase();
	} catch {
		return null;
	}
	const auth = { authorization: `Bearer ${token}` };
	const who = await fetchImpl(`${HUB}/api/whoami-v2`, { headers: auth, signal: AbortSignal.timeout(20_000) }).catch(() => null);
	if (!who) return "unreachable";
	if (!who.ok) return null;
	const body = (await who.json().catch(() => null)) as { name?: unknown; orgs?: Array<{ name?: unknown }> } | null;
	const owners = [body?.name, ...(body?.orgs ?? []).map((o) => o?.name)].filter((n): n is string => typeof n === "string" && n !== "");
	const host = new URL(origin).hostname;
	for (const owner of owners) {
		if (!host.startsWith(`${owner.replace(/[_.]/g, "-").toLowerCase()}-`)) continue;
		const res = await fetchImpl(`${HUB}/api/spaces?author=${encodeURIComponent(owner)}&limit=1000`, { headers: auth, signal: AbortSignal.timeout(20_000) }).catch(() => null);
		if (!res) return "unreachable";
		if (!res.ok) continue;
		const spaces = (await res.json().catch(() => [])) as Array<{ id?: unknown }>;
		const found = spaces.find((s) => typeof s?.id === "string" && workerSpaceUrl(s.id) === origin);
		if (found) return found.id as string;
	}
	return null;
}

/**
 * Wakes the person's own Space with their Hugging Face sign-in. A visit wakes a public Space, but a
 * private one answers a visitor with no sign-in 404 and stays asleep. So: its state from the Hub,
 * and a restart when it sleeps. A Space its owner paused is left paused.
 */
export async function wakeSleepingSpace(
	token: string,
	spaceAddress: string,
	fetchImpl: FetchLike = fetch,
	/** Hugging Face's own answer when it refuses ("403: …"), so the refusal can say why. */
	onRefused?: (answer: string) => void,
): Promise<SpaceWake> {
	const id = await spaceIdForAddress(token, spaceAddress, fetchImpl);
	if (id === "unreachable") return "unreachable";
	if (!id) return "not_found";
	const auth = { authorization: `Bearer ${token}` };
	const runtime = await fetchImpl(`${HUB}/api/spaces/${id}/runtime`, { headers: auth, signal: AbortSignal.timeout(20_000) }).catch(() => null);
	if (!runtime) return "unreachable";
	if (!runtime.ok) {
		if (runtime.status !== 401 && runtime.status !== 403) return "not_found";
		onRefused?.(await hubAnswer(runtime));
		return "refused";
	}
	const stage = String(((await runtime.json().catch(() => null)) as { stage?: unknown } | null)?.stage ?? "").toUpperCase();
	if (stage === "PAUSED") return "paused";
	if (stage !== "SLEEPING") return "awake";
	const restart = await fetchImpl(`${HUB}/api/spaces/${id}/restart`, { method: "POST", headers: auth, signal: AbortSignal.timeout(30_000) }).catch(() => null);
	if (!restart) return "unreachable";
	if (restart.ok) return "restarted";
	onRefused?.(await hubAnswer(restart));
	return "refused";
}

/** How long a pass to a private Space lasts ({@link spacePass}). */
export const SPACE_PASS_SECONDS = 15 * 60;

/**
 * A short-lived pass to the person's own Space, or null when their sign-in cannot see it. Hugging
 * Face answers a call to a private Space 404 unless the call says who asks, and the machine's own
 * key already takes the Authorization header. The pass goes beside it as the cookie Hugging Face's
 * own pages use (own-cloud-hosts.ts ownCloudHeaders), so the sign-in itself never goes to the Space.
 */
export async function spacePass(token: string, spaceAddress: string, fetchImpl: FetchLike = fetch): Promise<string | null> {
	const id = await spaceIdForAddress(token, spaceAddress, fetchImpl);
	if (!id || id === "unreachable") return null;
	const res = await fetchImpl(`${HUB}/api/spaces/${id}/jwt?expires_in=${SPACE_PASS_SECONDS}`, {
		headers: { authorization: `Bearer ${token}` },
		signal: AbortSignal.timeout(20_000),
	}).catch(() => null);
	if (!res?.ok) return null;
	const body = (await res.json().catch(() => null)) as { token?: unknown } | null;
	return typeof body?.token === "string" && /^[\w.-]+$/.test(body.token) ? body.token : null;
}

/** A refusal from the Hub in a few words: its status and its own error text ("403: …"). */
async function hubAnswer(res: Response): Promise<string> {
	const text = (await res.text().catch(() => "")).trim();
	let said = text;
	try {
		const body = JSON.parse(text) as { error?: unknown; message?: unknown };
		said = String(body.error ?? body.message ?? text);
	} catch {
		// Not JSON: the text as it came.
	}
	said = said.replace(/\s+/g, " ").slice(0, 200);
	return said ? `${res.status}: ${said}` : String(res.status);
}
