/** The browser's side of /api/account/onboarding. */
import { type Goal, goalsIn } from "./goals";

const ADDRESS = "/api/account/onboarding";

export interface OnboardingState {
	signedIn: boolean;
	goals: Goal[];
	onboarded: boolean;
}

/** Throws when it cannot be read. */
export async function loadOnboarding(signal?: AbortSignal): Promise<OnboardingState> {
	const res = await fetch(ADDRESS, { credentials: "same-origin", signal });
	if (!res.ok) throw new Error(`onboarding ${res.status}`);
	const data = (await res.json()) as Partial<OnboardingState>;
	return { signedIn: data.signedIn === true, goals: goalsIn(data.goals), onboarded: data.onboarded !== false };
}

/** Throws when it was not saved. */
export async function saveOnboarding(change: { goals?: readonly Goal[]; done?: true }): Promise<void> {
	const res = await fetch(ADDRESS, {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		credentials: "same-origin",
		body: JSON.stringify(change),
	});
	if (!res.ok) throw new Error(`onboarding ${res.status}`);
}
