/** Has a plan page's research made, step by step, by requests of this browser: it stops when the page is closed. */
import { type ClientStep, type ResearchState, needsDirection, stepsFor } from "./client-plan";
import { ResearchRefused, runResearchStep, writeIdeaScripts } from "./client";

/** Without new accounts, posts or campaigns, or a look at which kinds work or what people ask, a plan can still be made. */
const SPARED = ["accounts", "search", "posts", "market", "study", "campaigns", "questions"] as const;
/** A key that fails at one of these stops nothing: the plan's own question comes next and says so, or the plan is there. */
const LATE: readonly ClientStep[] = ["study", "campaigns", "questions"];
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

/** Ready for who wants to make one. The plan is there without them, so nobody waits. */
const scriptsOf = (plan: string, locale: string): Promise<boolean> =>
	writeIdeaScripts(plan, locale).then(
		() => true,
		(err) => {
			console.warn("[business] scripts:", err);
			return false;
		},
	);

/** Throws when it was not made. `apify`: false to read no posts with it. `step`: which one is being done; `state`: what is known after one; `made`: the plan is there, and what is left goes with it. */
export async function makeResearch(plan: string, from: ResearchState, locale: string, { apify = true, ...on }: { apify?: boolean; step?: (step: ClientStep, n: number, total: number) => void; state?: (state: ResearchState) => void; made?: () => void } = {}): Promise<ResearchMade> {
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
			if (step === "plan") {
				made.scripts = scriptsOf(plan, locale);
				on.made?.();
			}
			// Those of the ideas this added, and of any still without: after the first, so none is written twice.
			if (step === "questions") made.scripts = made.scripts.then(() => scriptsOf(plan, locale));
		} catch (err) {
			const spared = SPARED.find((s) => s === step);
			// Without a key that works nothing can be made.
			if (!spared || (err instanceof ResearchRefused && err.key && !LATE.includes(step))) throw err;
			made.skipped.push(spared);
		}
	}
	return made;
}

/** Adds what a plan that is there can be given (`from.adds`); the rest of it stays. Answers the steps that did not work, and, where it was given ideas, whether their scripts are written; throws when nothing was added. */
export async function addToPlan(plan: string, from: ResearchState, locale: string, on: { step?: (step: ClientStep, n: number, total: number) => void; state?: (state: ResearchState) => void } = {}): Promise<Pick<ResearchMade, "skipped"> & Partial<Pick<ResearchMade, "scripts">>> {
	const { adds } = from;
	// The ways are picked from the campaigns there are.
	const steps: ClientStep[] = from.campaigns && adds.includes("ways") ? ["campaigns", ...adds] : [...adds];
	const skipped: Spared[] = [];
	let scripts: Promise<boolean> | undefined;
	let added = false;
	for (const [i, step] of steps.entries()) {
		on.step?.(step, i + 1, steps.length);
		try {
			const got = await runResearchStep(plan, step, locale);
			on.state?.(got);
			added ||= step !== "campaigns";
			if (step === "questions") scripts = scriptsOf(plan, locale);
		} catch (err) {
			const spared = SPARED.find((s) => s === step);
			if (!spared || (!added && (step !== "campaigns" || (err instanceof ResearchRefused && err.key)))) throw err;
			skipped.push(spared);
		}
	}
	return { skipped, ...(scripts ? { scripts } : {}) };
}
