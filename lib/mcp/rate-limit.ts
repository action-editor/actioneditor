/**
 * lib/mcp/rate-limit.ts — Per-key, per-template request budget.
 *
 * The limit used to be 120 requests/minute for the whole API key, which was the
 * right shape when a key meant one agent. Now one key can drive several editor
 * sessions at once, and a shared bucket makes them starve each other: three
 * agents on three templates each get a third of the budget, and the slowest one
 * is throttled because of work that had nothing to do with it.
 *
 * So the budget is per *scope*, where a scope is the thing being edited — the
 * session, else the template, else the calling agent. A per-key ceiling still
 * caps total abuse, because scopes are caller-supplied and otherwise unbounded.
 *
 * Best-effort and in-memory, as before: buckets live on one warm serverless
 * instance, so this shapes bursts rather than enforcing a global quota.
 */

/** Requests per window, per scope. */
export const RATE_LIMIT = 120;
export const RATE_WINDOW_MS = 60_000;
/**
 * Most scopes one key may spend budget on at once. A key driving more templates
 * than this shares the ceiling — it does not get unlimited throughput by opening
 * more sessions.
 */
export const MAX_RATE_SCOPES = 8;

const buckets = new Map<string, number[]>();

function hits(bucket: string, now: number): number[] {
	const fresh = (buckets.get(bucket) ?? []).filter(
		(t) => now - t < RATE_WINDOW_MS,
	);
	buckets.set(bucket, fresh);
	return fresh;
}

/**
 * The thing a call spends budget against: its session, else its template, else
 * the agent that sent it. Falling back to the agent (rather than to one shared
 * key bucket) is what keeps a server-runtime call from eating an editor
 * session's budget.
 */
export function rateLimitScope(
	args: Record<string, unknown> | null | undefined,
	clientId: string,
): string {
	const sessionId = args?.sessionId;
	if (typeof sessionId === "string" && sessionId.trim()) return `s:${sessionId}`;
	const templateId = args?.templateId;
	if (typeof templateId === "string" && templateId.trim())
		return `t:${templateId}`;
	return `c:${clientId}`;
}

/**
 * Record a request and report whether it should be refused. Consumes budget from
 * the scope bucket and from the key-wide ceiling.
 */
export function rateLimited(keyId: string, scope: string): boolean {
	const now = Date.now();
	const scopeHits = hits(`${keyId}|${scope}`, now);
	if (scopeHits.length >= RATE_LIMIT) return true;
	const keyHits = hits(`${keyId}|*`, now);
	if (keyHits.length >= RATE_LIMIT * MAX_RATE_SCOPES) return true;
	scopeHits.push(now);
	keyHits.push(now);
	return false;
}

/** Test helper: forget every bucket. */
export function resetRateLimits(): void {
	buckets.clear();
}
