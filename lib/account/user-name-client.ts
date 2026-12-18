/**
 * user-name-client.ts — a tiny client-side store for the signed-in account's
 * display name.
 *
 * The name is only known on the server (via `requireExperienceContext`), but a
 * few client-only surfaces (e.g. the "AI Director and Help" panel) want to greet
 * the user by name. A server component sets it once on mount via
 * `<SetUserName />`; any client component can read it with
 * {@link useUserName}. This works regardless of which panel instance renders
 * (the tour/help panel can be mounted from more than one provider).
 */

import { useSyncExternalStore } from "react";

let userName: string | null = null;
let userEmail: string | null = null;
const listeners = new Set<() => void>();

export function setUserName(name: string | null | undefined): void {
	const next = name?.trim() || null;
	if (next === userName) return;
	userName = next;
	for (const l of listeners) l();
}

export function getUserName(): string | null {
	return userName;
}

function subscribe(cb: () => void): () => void {
	listeners.add(cb);
	return () => listeners.delete(cb);
}

/** The signed-in account's email, for the account menu. */
export function setUserEmail(email: string | null | undefined): void {
	const next = email?.trim() || null;
	if (next === userEmail) return;
	userEmail = next;
	for (const l of listeners) l();
}

function getUserEmail(): string | null {
	return userEmail;
}

/** Subscribe to the signed-in account's email (null until known, or for an account without one). */
export function useUserEmail(): string | null {
	return useSyncExternalStore(subscribe, getUserEmail, () => null);
}

/** Subscribe to the signed-in account's display name (null until known). */
export function useUserName(): string | null {
	return useSyncExternalStore(subscribe, getUserName, () => null);
}
