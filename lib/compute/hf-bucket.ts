/**
 * Makes (or finds) the private bucket "Keep a copy in my Hugging Face bucket" saves into, with the
 * person's own token, when the switch is turned on (lib/compute/hf-studio.ts explains the naming).
 *
 * For each candidate name: a bucket this token can see is used as it is (one this site's app made
 * before, or any bucket for a pasted token); one it cannot see is created; a name that is taken by
 * a bucket the token cannot see (409) moves on to the next candidate. Our server runs it for a
 * connection on the account; the tab runs it for one kept in this browser (hf-keep-device.ts).
 */

import { hfKeepBucketCandidates } from "./hf-studio";

const HUB = "https://huggingface.co";

type FetchLike = typeof fetch;

export type EnsureBucketResult =
	| { ok: true; bucket: string; created: boolean }
	| { ok: false; reason: "taken" | "refused" | "unreachable"; message: string };

export async function ensureHfKeepBucket(
	opts: { token: string; namespace: string; name: string; prefer?: string | null },
	fetchImpl: FetchLike = fetch,
): Promise<EnsureBucketResult> {
	const headers = { authorization: `Bearer ${opts.token}` };
	const candidates = hfKeepBucketCandidates(opts.name);
	// The bucket kept from before comes first (switched off and on again).
	const preferred = opts.prefer?.startsWith(`${opts.namespace}/`) ? opts.prefer.slice(opts.namespace.length + 1) : null;
	const names = preferred ? [preferred, ...candidates.filter((n) => n !== preferred)] : candidates;
	for (const name of names) {
		const id = `${opts.namespace}/${name}`;
		const url = `${HUB}/api/buckets/${encodeURIComponent(opts.namespace)}/${encodeURIComponent(name)}`;
		const seen = await fetchImpl(url, { headers, signal: AbortSignal.timeout(20_000) }).catch(() => null);
		if (!seen) return { ok: false, reason: "unreachable", message: "Hugging Face did not answer. Try again in a minute." };
		if (seen.ok) return { ok: true, bucket: id, created: false };
		if (seen.status !== 404) return refused(seen.status);
		const made = await fetchImpl(url, {
			method: "POST",
			headers: { ...headers, "content-type": "application/json" },
			body: JSON.stringify({ private: true }),
			signal: AbortSignal.timeout(20_000),
		}).catch(() => null);
		if (!made) return { ok: false, reason: "unreachable", message: "Hugging Face did not answer. Try again in a minute." };
		if (made.ok) return { ok: true, bucket: id, created: true };
		if (made.status === 409) continue;
		return refused(made.status);
	}
	return {
		ok: false,
		reason: "taken",
		message: `Every name we tried (${names.slice(0, 3).join(", ")}…) is taken in your Hugging Face account by buckets this site cannot use.`,
	};
}

function refused(status: number): EnsureBucketResult {
	return status === 401 || status === 403
		? { ok: false, reason: "refused", message: "Hugging Face did not let this sign-in create a bucket. Sign in again and allow creating repositories." }
		: { ok: false, reason: "unreachable", message: `Hugging Face answered ${status} while making your bucket.` };
}
