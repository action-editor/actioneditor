/** Has a plan page's research made, step by step, by requests of this browser: it stops when the page is closed. */
import { ADD_STEPS, type ClientStep, type ResearchState, needsDirection, stepsFor } from "./client-plan";
import { ResearchRefused, runResearchStep, writeIdeaScripts } from "./client";

/** Without new accounts, posts or campaigns, or a look at which kinds work, a plan can still be made. */
const SPARED = ["accounts", "search", "posts", "market", "study", "campaigns"] as const;
/** Nothing is paid for between these and the plan's own question, which says so if the key is what failed. */
const LAST: readonly ClientStep[] = ["study", "campaigns"];
type Spared = (typeof SPARED)[number];

export interface ResearchMade {
	/** Accounts whose posts could not be read. */
	notRead: string[];
	/** Steps the plan was made without. */
	skipped: Spared[];
	/** It waits for the person to say what the videos are to be about; nothing was written. */
	choose: boolean;
	/** The scripts of its ideas, still being written when the plan is there. False: they were not. */
	scripts: Promise<boolean>;
}

/** Throws when it was not made. `apify`: false to read no posts with it. `step`: which one is being done; `state`: what is known after one. */
export async function makeResearch(plan: string, from: ResearchState, locale: string, { apify = true, ...on }: { apify?: boolean; step?: (step: ClientStep, n: number, total: number) => void; state?: (state: ResearchState) => void } = {}): Promise<ResearchMade> {
	const steps = stepsFor(from, apify);
	const made: ResearchMade = { notRead: [], skipped: [], choose: needsDirection(from), scripts: Promise.resolve(false) };
	if (made.choose) return made;
	for (const [i, step] of steps.entries()) {
		on.step?.(step, i + 1, steps.length);
		try {
			const { failed, ...got } = await runResearchStep(plan, step, locale, apify);
			on.state?.(got);
			made.notRead.push(...failed);
			if (step === "business" && needsDirection(got)) return { ...made, choose: true };
		} catch (err) {
			const spared = SPARED.find((s) => s === step);
			// Without a key that works nothing can be made.
			if (!spared || (err instanceof ResearchRefused && err.key && !LAST.includes(step))) throw err;
			made.skipped.push(spared);
		}
	}
	// Ready for who wants to make one. The plan is there without them, so nobody waits.
	const scripts = writeIdeaScripts(plan, locale).then(
		() => true,
		(err) => {
			console.warn("[business] scripts:", err);
			return false;
		},
	);
	return { ...made, scripts };
}

/** Adds the ways to use the app, with recordings and campaigns, to a plan that is there; the rest of it stays. False: the campaigns were not looked through. Throws when nothing was added. */
export async function addToPlan(plan: string, from: ResearchState, locale: string, on: { step?: (step: ClientStep, n: number, total: number) => void; state?: (state: ResearchState) => void } = {}): Promise<boolean> {
	const steps = ADD_STEPS.filter((step) => step !== "campaigns" || from.campaigns);
	let looked = true;
	for (const [i, step] of steps.entries()) {
		on.step?.(step, i + 1, steps.length);
		try {
			on.state?.(await runResearchStep(plan, step, locale));
		} catch (err) {
			if (step !== "campaigns" || (err instanceof ResearchRefused && err.key)) throw err;
			looked = false;
		}
	}
	return looked;
}
