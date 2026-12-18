/**
 * fetch for our server-side Supabase clients, with a deadline.
 *
 * When Supabase is mid-outage a PostgREST or Auth call can hang rather than
 * fail, and a Vercel function then holds the request open for its whole
 * 300-second budget: presence, worker heartbeat and cron routes timed out
 * that way 130 times. REST and Auth calls now give up after
 * {@link SUPABASE_REST_TIMEOUT_MS}; Storage calls keep no deadline, because
 * media uploads are legitimately slow. A caller's own abort signal still
 * applies.
 */

export const SUPABASE_REST_TIMEOUT_MS = 90_000;

type FetchLike = (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;

/** Pure: the deadline for one Supabase URL, or null for none. */
export function supabaseDeadlineFor(url: string, restTimeoutMs = SUPABASE_REST_TIMEOUT_MS): number | null {
	if (url.includes("/storage/v1/")) return null;
	return restTimeoutMs;
}

function urlOf(input: RequestInfo | URL): string {
	if (typeof input === "string") return input;
	if (input instanceof URL) return input.href;
	return input.url;
}

/** A fetch that aborts REST and Auth calls at the deadline. Pure given its inputs. */
export function fetchWithSupabaseDeadline(
	opts: { baseFetch?: FetchLike; restTimeoutMs?: number } = {},
): FetchLike {
	const base = opts.baseFetch ?? ((input, init) => fetch(input, init));
	return (input, init) => {
		const ms = supabaseDeadlineFor(urlOf(input), opts.restTimeoutMs);
		if (ms === null) return base(input, init);
		const deadline = AbortSignal.timeout(ms);
		const signal = init?.signal ? AbortSignal.any([init.signal, deadline]) : deadline;
		return base(input, { ...init, signal });
	};
}

export const supabaseFetch = fetchWithSupabaseDeadline();

/**
 * Pure: one line for a thrown Supabase error. A PostgREST error is an Error,
 * but a failed fetch (Supabase unreachable) arrives as a plain object with
 * `message`, `code`, `details` and `hint`, which `String(err)` prints as
 * "[object Object]"; this reads the fields instead.
 */
export function supabaseErrorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	if (err && typeof err === "object") {
		const e = err as { message?: unknown; code?: unknown; details?: unknown; hint?: unknown };
		const parts = [e.message, e.code, e.details, e.hint]
			.filter((v): v is string => typeof v === "string" && v.length > 0)
			.map((v) => v.slice(0, 300));
		if (parts.length > 0) return parts.join(" | ");
	}
	return String(err);
}
