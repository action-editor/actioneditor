/** Has a plan page's research made, step by step, by requests of this browser: it stops when the page is closed. */
import { type ClientStep, type ResearchState, needsDirection, stepsFor } from "./client-plan";
import { ResearchRefused, runResearchStep, writeIdeaScripts } from "./client";

/** Without new accounts or posts a plan can still be made. */
const SPARED = ["accounts", "posts", "market"] as const;
type Spared = (typeof SPARED)[number];

export interface ResearchMade {
	/** Accounts whose posts could not be read. */
	notRead: string[];
	/** Steps the plan was made without. */
	skipped: Spared[];
	/** It waits for the person to say what the videos are to be about; nothing was written. */
	choose: boolean;
}

/** Throws when it was not made. `onStep`: which one is being done; `onState`: what is known after one. */
export async function makeResearch(plan: string, from: ResearchState, locale: string, on: { step?: (step: ClientStep, n: number, total: number) => void; state?: (state: ResearchState) => void } = {}): Promise<ResearchMade> {
	const steps = stepsFor(from);
	const made: ResearchMade = { notRead: [], skipped: [], choose: needsDirection(from) };
	if (made.choose) return made;
	for (const [i, step] of steps.entries()) {
		on.step?.(step, i + 1, steps.length);
		try {
			const { failed, ...got } = await runResearchStep(plan, step, locale);
			on.state?.(got);
			made.notRead.push(...failed);
			if (step === "business" && needsDirection(got)) return { ...made, choose: true };
		} catch (err) {
			const spared = SPARED.find((s) => s === step);
			// Without a key that works nothing can be made.
			if (!spared || (err instanceof ResearchRefused && err.key)) throw err;
			made.skipped.push(spared);
		}
	}
	// The scripts of its ideas, ready for who wants to make one. The plan is there without them, so nobody waits.
	void writeIdeaScripts(plan, locale).catch((err) => console.warn("[business] scripts:", err));
	return made;
}
