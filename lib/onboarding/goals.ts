/**
 * What a person can say they want from the app (`users.goals`), asked before the first tour and
 * changed in Settings, and what a plan at /plan/<name> is for (`plan_research.goals`). Browser-safe.
 *
 * To add one: its id here and its words in lib/i18n/messages/<language>/onboarding.json (`goals`).
 * An id is stored on accounts and is the tag marketing lists filter on (`goal:<id>`): never rename one.
 */
export const GOALS = ["grow-following", "sell-products", "sell-services", "get-leads", "monetize-social"] as const;

export type Goal = (typeof GOALS)[number];

/** The goals in a stored or sent list, each once and in the order above; anything else is dropped. */
export function goalsIn(value: unknown): Goal[] {
	return Array.isArray(value) ? GOALS.filter((g) => value.includes(g)) : [];
}

/** The tag a marketing list keeps for a goal. */
export function goalTag(goal: Goal): string {
	return `goal:${goal}`;
}
