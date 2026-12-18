/**
 * rpc-timeout-retry.ts — Call a read-only Postgres function once more when it
 * hits PostgREST's statement timeout (SQLSTATE 57014, 8 s for the API roles).
 *
 * The search functions read tables that do not stay in the database's small
 * cache. A cold first call can run past 8 s while the same call a moment later
 * takes ~0.1 s, because the first one read the pages in (visual search,
 * 2026-11-09). Only for idempotent reads: never wrap a write.
 *
 * The retry is for the vector matchers only. A text matcher that times out
 * means the database is short of disk or memory, and a second try doubles the
 * load at the worst moment (2026-11-12): those go through `rpcWithTimeoutHold`,
 * which does not try again and leaves that function alone for 30 s, so the
 * search answers without that pass instead of piling on.
 */

import type { SupabaseClient } from "@supabase/supabase-js";

type RpcError = { code?: string; message?: string } | null | undefined;

export function isStatementTimeout(error: RpcError): boolean {
	if (!error) return false;
	if (error.code === "57014") return true;
	return /statement timeout/i.test(error.message ?? "");
}

export async function rpcWithTimeoutRetry<T = unknown>(
	supabase: Pick<SupabaseClient, "rpc">,
	fn: string,
	args: Record<string, unknown>,
	opts: { retries?: number } = {},
): Promise<{ data: T | null; error: { code?: string; message: string } | null }> {
	const retries = Math.max(0, opts.retries ?? 1);
	let attempt = 0;
	for (;;) {
		const { data, error } = (await supabase.rpc(fn, args)) as {
			data: T | null;
			error: { code?: string; message: string } | null;
		};
		if (!error || !isStatementTimeout(error) || attempt >= retries) return { data, error };
		attempt += 1;
		console.warn(`[rpc] ${fn} hit the statement timeout; trying again (${attempt}/${retries})`);
	}
}

/** How long a function that timed out is left alone. */
export const TIMEOUT_HOLD_MS = 30_000;

/** The code on the error a held call answers with: it was not sent. */
export const HELD_CODE = "held_after_timeout";

const heldUntil = new Map<string, number>();

export function isHeld(error: RpcError): boolean {
	return error?.code === HELD_CODE;
}

/** For tests: forget every hold. */
export function clearTimeoutHolds(): void {
	heldUntil.clear();
}

/**
 * One try, no retry. After a statement timeout the function is not called
 * again for `holdMs` (per server instance): callers get an error with
 * `HELD_CODE` at once and report the pass as not searched.
 */
export async function rpcWithTimeoutHold<T = unknown>(
	supabase: Pick<SupabaseClient, "rpc">,
	fn: string,
	args: Record<string, unknown>,
	opts: { holdMs?: number; now?: () => number } = {},
): Promise<{ data: T | null; error: { code?: string; message: string } | null }> {
	const now = opts.now ?? Date.now;
	const until = heldUntil.get(fn) ?? 0;
	if (until > now()) {
		return { data: null, error: { code: HELD_CODE, message: `${fn} was skipped after a recent timeout` } };
	}
	const { data, error } = (await supabase.rpc(fn, args)) as {
		data: T | null;
		error: { code?: string; message: string } | null;
	};
	if (isStatementTimeout(error)) {
		heldUntil.set(fn, now() + (opts.holdMs ?? TIMEOUT_HOLD_MS));
		console.warn(`[rpc] ${fn} hit the statement timeout; left alone for ${(opts.holdMs ?? TIMEOUT_HOLD_MS) / 1000} s`);
	} else if (until) {
		heldUntil.delete(fn);
	}
	return { data, error };
}
