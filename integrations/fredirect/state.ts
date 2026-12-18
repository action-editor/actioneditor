/**
 * The `state` the fRedirect connect flow carries from /api/fredirect/connect, through
 * fRedirect's own Connect page (another site), back to /api/fredirect/callback.
 *
 * It is signed with `signState`, the same key as the `ae_session` cookie, and it is handed
 * to a third party, so it must never read as a session: the account rides as `u` (never
 * `userId`), it says what it is (`k`), and it expires (`exp`). Server only.
 */
import { signState, verifyState } from "@/lib/ghl/sso";

export const FREDIRECT_STATE_KIND = "fredirect";

/** Long enough to sign in on fRedirect and approve; a state older than this is refused. */
export const FREDIRECT_STATE_TTL_MS = 15 * 60 * 1000;

type SignedFredirectState = { k: typeof FREDIRECT_STATE_KIND; u: string; n: string; o: string; exp: number };

export type FredirectState = { userId: string; next: string; origin: string };

export function signFredirectState(input: FredirectState, now = Date.now()): string {
	return signState({
		k: FREDIRECT_STATE_KIND,
		u: input.userId,
		n: input.next,
		o: input.origin,
		exp: now + FREDIRECT_STATE_TTL_MS,
	} satisfies SignedFredirectState);
}

/** The state's contents, or null when it does not verify, is another kind, or has expired. */
export function readFredirectState(value: string | null | undefined, now = Date.now()): FredirectState | null {
	const s = verifyState<Partial<Record<keyof SignedFredirectState, unknown>>>(value);
	if (!s || s.k !== FREDIRECT_STATE_KIND) return null;
	if (typeof s.u !== "string" || !s.u || typeof s.o !== "string" || !s.o) return null;
	if (typeof s.exp !== "number" || s.exp <= now || s.exp > now + FREDIRECT_STATE_TTL_MS + 5 * 60 * 1000) return null;
	return { userId: s.u, next: typeof s.n === "string" ? s.n : "", origin: s.o };
}
