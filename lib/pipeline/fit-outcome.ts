/**
 * What POST /api/pipeline-queue/reorder did with the posts it was asked to
 * place. The route answers 200 with `ok: false` when some were refused, so the
 * HTTP status alone does not say they were placed. A post counts as placed
 * only when it has a time and no error: one with no time left, or with no
 * account that can post, comes back without either.
 */
export interface FitOutcome {
	placed: number;
	total: number;
	/** The first refusal's own words, when one gave any. */
	reason: string | null;
}

export function fitOutcome(body: unknown): FitOutcome {
	const raw = (body as { results?: unknown } | null)?.results;
	const results = (Array.isArray(raw) ? raw : []) as Array<{
		scheduledFor?: string | null;
		error?: string;
	}>;
	return {
		placed: results.filter((r) => r.scheduledFor && !r.error).length,
		total: results.length,
		reason: results.find((r) => r.error)?.error ?? null,
	};
}
