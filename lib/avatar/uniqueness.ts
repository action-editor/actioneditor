import type { PipelineAvatarUniqueness } from "./types";

export type AvatarPostLedgerRow = {
	clipUrl: string;
	socialConnectionId: string;
	usedClipIds?: string[];
};

export type UniquenessDecision = { ok: true } | { ok: false; reason: string };

function normUrl(url: string): string {
	return url.trim();
}

/**
 * Pipeline uniqueness policy against an avatar-global post ledger.
 * Strictest: never reuse this output URL on any account.
 * Strict: never reuse this output URL on the same account.
 * Generative: allow a new output URL even if source clips were posted before.
 * Off: no check.
 */
export function evaluateAvatarUniqueness(opts: {
	uniqueness: PipelineAvatarUniqueness;
	outputUrl: string;
	destinationConnectionId: string;
	ledger: AvatarPostLedgerRow[];
}): UniquenessDecision {
	if (opts.uniqueness === "off") return { ok: true };

	const output = normUrl(opts.outputUrl);
	if (!output) return { ok: false, reason: "Missing output URL" };
	const dest = opts.destinationConnectionId.trim();
	const rows = opts.ledger ?? [];

	const sameUrl = rows.filter((r) => normUrl(r.clipUrl) === output);

	if (opts.uniqueness === "strictest") {
		if (sameUrl.length > 0) {
			return { ok: false, reason: "Strictest: this clip was already posted" };
		}
		return { ok: true };
	}

	if (opts.uniqueness === "strict") {
		if (sameUrl.some((r) => r.socialConnectionId === dest)) {
			return { ok: false, reason: "Strict: this clip was already posted to this account" };
		}
		return { ok: true };
	}

	// generative — unique finals only
	if (sameUrl.length > 0) {
		return { ok: false, reason: "Generative: this final video was already posted" };
	}
	return { ok: true };
}
