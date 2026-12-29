/** The browser's side of /api/account/onboarding. */
import { type Goal, goalsIn } from "./goals";

const ADDRESS = "/api/account/onboarding";

export interface OnboardingState {
	signedIn: boolean;
	goals: Goal[];
	onboarded: boolean;
	/** This site has a newsletter and the person has not said yes to it. */
	askNewsletter: boolean;
}

/** Throws when it cannot be read. */
export async function loadOnboarding(signal?: AbortSignal): Promise<OnboardingState> {
	const res = await fetch(ADDRESS, { credentials: "same-origin", signal });
	if (!res.ok) throw new Error(`onboarding ${res.status}`);
	const data = (await res.json()) as Partial<OnboardingState>;
	return { signedIn: data.signedIn === true, goals: goalsIn(data.goals), onboarded: data.onboarded !== false, askNewsletter: data.askNewsletter === true };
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

/** The newsletter yes. Throws when it was not saved. */
export async function joinNewsletter(): Promise<void> {
	const res = await fetch("/api/account/newsletter", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		credentials: "same-origin",
		body: JSON.stringify({ optIn: true, source: "onboarding" }),
	});
	if (!res.ok) throw new Error(`newsletter ${res.status}`);
}

/** Keeps a service's key on the account once the service accepts it. Throws what the server said. */
export async function saveAccountServiceKey(provider: string, key: string): Promise<void> {
	const res = await fetch("/api/keys/service", {
		method: "PUT",
		headers: { "Content-Type": "application/json" },
		credentials: "same-origin",
		body: JSON.stringify({ provider, key }),
	});
	if (res.ok) return;
	const said = ((await res.json().catch(() => null)) as { error?: unknown } | null)?.error;
	throw new Error(typeof said === "string" ? said : "");
}

/** The pipeline made for them from what they answered; null when there is nothing to make one from. Throws when it was not made. */
export async function makeFirstPipeline(): Promise<{ pipelineId: string; name: string; plan: string } | null> {
	const res = await fetch(`${ADDRESS}/pipeline`, { method: "POST", credentials: "same-origin" });
	if (!res.ok) throw new Error(`onboarding pipeline ${res.status}`);
	const { pipeline } = (await res.json()) as { pipeline?: { pipelineId: string; name: string; plan: string } | null };
	return pipeline ?? null;
}
