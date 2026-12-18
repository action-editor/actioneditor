/**
 * The pipeline (or livestream playlist) last open in the editor's rail, kept
 * in this browser's localStorage: one for the signed-in account, one for a
 * guest.
 *
 * Until 2026-11-30 the account's keys carried the old Whop experience id
 * (`pipeline_active_exp_1TBjBWdmGMbjk4`). A read that finds nothing under the
 * new key moves a value saved under the old one, so nobody loses their place.
 */

export type RailKind = "pipeline" | "livestream";
/** "account" on the signed-in app and the HighLevel editor; "guest" otherwise. */
export type RailScope = "account" | "guest";

const OLD_ACCOUNT_SUFFIX = "exp_1TBjBWdmGMbjk4";

function railKey(kind: RailKind, scope: RailScope): string {
	return `${kind}_active_${scope}`;
}

function storage(): Storage | null {
	try {
		return typeof window === "undefined" ? null : window.localStorage;
	} catch {
		return null;
	}
}

export function readActiveRail(kind: RailKind, scope: RailScope): string | null {
	const ls = storage();
	if (!ls) return null;
	try {
		const key = railKey(kind, scope);
		const value = ls.getItem(key);
		if (value || scope !== "account") return value;
		const oldKey = `${kind}_active_${OLD_ACCOUNT_SUFFIX}`;
		const old = ls.getItem(oldKey);
		if (old) {
			ls.setItem(key, old);
			ls.removeItem(oldKey);
		}
		return old;
	} catch {
		return null;
	}
}

export function writeActiveRail(kind: RailKind, scope: RailScope, id: string | null): void {
	const ls = storage();
	if (!ls) return;
	try {
		const key = railKey(kind, scope);
		if (id) ls.setItem(key, id);
		else ls.removeItem(key);
		ls.removeItem(`${kind}_active_${OLD_ACCOUNT_SUFFIX}`);
	} catch {
		/* localStorage unavailable: non-critical */
	}
}
