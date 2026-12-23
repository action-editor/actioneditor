/**
 * lib/source/fully-searchable.ts — "Make this file fully searchable": the
 * previewer's one button that runs, for one file, what its five single buttons
 * run (Transcribe, Index this video, Find who is talking, Write them now, Make
 * searchable by meaning), in that order, leaving out what is already done.
 *
 * This file only decides and keeps score. The work of each step is the single
 * button's own function, handed in (`SearchableStepFns`); nothing here knows
 * where a step runs. A press starts it and nothing else does.
 *
 * Pure: safe in browser bundles and in node tests.
 */

/** The steps, in the order they run. */
export const FULLY_SEARCHABLE_STEPS = ["transcribe", "index", "speakers", "summaries", "meaning"] as const;

export type SearchableStepId = (typeof FULLY_SEARCHABLE_STEPS)[number];

/**
 * Where one step stands for the file, as its own button would show it.
 * - todo: the button is there and a press would do something.
 * - running: a run of it is already going (started elsewhere); the sequence waits for that one.
 * - done: nothing left to do.
 * - hidden: this file, or this person, is not offered the button.
 * - noSpeech: who is talking was looked for and the video has no speech.
 * - noCards: the file has no cards for the step to work on.
 */
export type SearchableStepStatus = "todo" | "running" | "done" | "hidden" | "noSpeech" | "noCards";

export type SearchableState = Record<SearchableStepId, SearchableStepStatus>;

export type SearchableSkipReason = "alreadyDone" | "notOffered" | "noSpeech" | "noTranscript" | "noCards";

export type SearchableDecision =
	| {
			id: SearchableStepId;
			action: "run" | "wait";
			/** Planned ahead of the transcript: decided again once it is in, since the cards come from it. */
			pending?: true;
	  }
	| { id: SearchableStepId; action: "skip"; reason: SearchableSkipReason };

/** How a step that ran ended. `reason` is a code the screen has words for; `detail` is the step's own message. */
export type SearchableOutcome =
	| { status: "done"; reason?: string; detail?: string }
	| { status: "partial"; reason?: string; detail?: string }
	| { status: "failed"; reason?: string; detail?: string }
	/** The person said no (a download, a free credit), or a sign-up or upgrade prompt answered for them. */
	| { status: "declined"; reason?: string; detail?: string }
	/** Stop was pressed. `stillRunning`: the step's job is on another machine and carries on there. */
	| { status: "stopped"; stillRunning?: boolean; reason?: string; detail?: string };

export type SearchableResult =
	| ({ id: SearchableStepId } & SearchableOutcome)
	| { id: SearchableStepId; status: "skipped"; reason: SearchableSkipReason }
	/** Stop was pressed before this step's turn. */
	| { id: SearchableStepId; status: "notReached" };

/** True when this run has no transcript to give the cards: its Transcribe step ran and did not finish, or was not offered. */
function transcriptMissed(earlier: readonly SearchableResult[]): boolean {
	const t = earlier.find((r) => r.id === "transcribe");
	if (!t) return false;
	if (t.status === "skipped") return t.reason !== "alreadyDone";
	return t.status !== "done";
}

/**
 * What to do with one step, from where it stands and how the steps before it
 * went. Steps 4 and 5 work on cards, and the spoken cards are cut from the
 * transcript: with no cards they are skipped, and the reason names the
 * transcript when this run could not get one. Nothing else depends on an
 * earlier step, so a step that fails does not stop the ones after it.
 */
export function decideSearchableStep(
	id: SearchableStepId,
	status: SearchableStepStatus,
	earlier: readonly SearchableResult[] = [],
): SearchableDecision {
	if (status === "done") return { id, action: "skip", reason: "alreadyDone" };
	if (status === "hidden") return { id, action: "skip", reason: "notOffered" };
	if (status === "noSpeech") return { id, action: "skip", reason: "noSpeech" };
	if (status === "noCards") return { id, action: "skip", reason: transcriptMissed(earlier) ? "noTranscript" : "noCards" };
	return { id, action: status === "running" ? "wait" : "run" };
}

/**
 * The ordered steps for a file as it stands now, each with what a press would
 * do. The run decides each step again when its turn comes (a transcript makes
 * cards, an index starts who is talking), so this is the forecast: a cards
 * step with no cards yet is kept, marked `pending`, while a transcript is on
 * its way.
 */
export function planFullySearchable(state: SearchableState): SearchableDecision[] {
	const out: SearchableDecision[] = [];
	const assumed: SearchableResult[] = [];
	for (const id of FULLY_SEARCHABLE_STEPS) {
		let decision = decideSearchableStep(id, state[id], assumed);
		const first = out[0];
		const transcriptComing = first?.id === "transcribe" && first.action !== "skip";
		if ((id === "summaries" || id === "meaning") && state[id] === "noCards" && transcriptComing) {
			decision = { id, action: "run", pending: true };
		}
		out.push(decision);
		assumed.push(decision.action === "skip" ? { id, status: "skipped", reason: decision.reason } : { id, status: "done" });
	}
	return out;
}

/** True when a press would start or wait for at least one step. */
export function planHasWork(plan: readonly SearchableDecision[]): boolean {
	return plan.some((d) => d.action !== "skip");
}

/** One step: read where it stands, and do what its button does. */
export interface SearchableStepFns {
	check: () => Promise<SearchableStepStatus> | SearchableStepStatus;
	/** `action` "wait": a run of it is already going; follow that one. Stops when `signal` aborts. */
	run: (signal: AbortSignal, action: "run" | "wait") => Promise<SearchableOutcome>;
}

export interface SearchableProgress {
	id: SearchableStepId;
	/** 1-based place among all the steps. */
	step: number;
	total: number;
	action: "check" | "run" | "wait";
}

/**
 * Run the sequence once. Each step is checked when its turn comes, skipped
 * when there is nothing for it to do, and otherwise run to its end before the
 * next one starts. A step that fails, or is refused, is recorded and the
 * sequence goes on. Stop (`signal`) ends it after the running step stops; the
 * steps not yet reached are recorded as such. Never throws.
 */
export async function runFullySearchable(
	steps: Record<SearchableStepId, SearchableStepFns>,
	opts: { signal?: AbortSignal; onProgress?: (p: SearchableProgress) => void; onResult?: (results: SearchableResult[]) => void } = {},
): Promise<SearchableResult[]> {
	const signal = opts.signal ?? new AbortController().signal;
	const results: SearchableResult[] = [];
	const total = FULLY_SEARCHABLE_STEPS.length;
	const push = (result: SearchableResult) => {
		results.push(result);
		opts.onResult?.([...results]);
	};
	for (let i = 0; i < total; i++) {
		const id = FULLY_SEARCHABLE_STEPS[i];
		if (signal.aborted) {
			push({ id, status: "notReached" });
			continue;
		}
		opts.onProgress?.({ id, step: i + 1, total, action: "check" });
		let status: SearchableStepStatus;
		try {
			status = await steps[id].check();
		} catch (err) {
			push({ id, status: "failed", reason: "checkFailed", detail: messageOf(err) });
			continue;
		}
		if (signal.aborted) {
			push({ id, status: "notReached" });
			continue;
		}
		const decision = decideSearchableStep(id, status, results);
		if (decision.action === "skip") {
			push({ id, status: "skipped", reason: decision.reason });
			continue;
		}
		opts.onProgress?.({ id, step: i + 1, total, action: decision.action });
		try {
			const outcome = await steps[id].run(signal, decision.action);
			// A step that came back as Stop was pressed was stopped, whatever it says of itself, unless it had finished.
			push(signal.aborted && outcome.status !== "done" && outcome.status !== "stopped" ? { id, status: "stopped" } : { id, ...outcome });
		} catch (err) {
			push(signal.aborted ? { id, status: "stopped" } : { id, status: "failed", detail: messageOf(err) });
		}
	}
	return results;
}

function messageOf(err: unknown): string | undefined {
	const text = err instanceof Error ? err.message : typeof err === "string" ? err : "";
	return text.trim() ? text.trim() : undefined;
}

export interface SearchableSummary {
	/**
	 * - all: everything that could run for this file is now done.
	 * - already: nothing ran, because nothing was left to do.
	 * - nothing: no step is offered for this file here.
	 * - some: at least one step failed, was refused, or was skipped for want of a transcript or cards.
	 * - stopped: Stop was pressed.
	 */
	headline: "all" | "already" | "nothing" | "some" | "stopped";
	/** Steps this run finished. */
	done: SearchableStepId[];
	/** Steps left out because they were done before the press. */
	already: SearchableStepId[];
	/** Steps left out for another reason, with it. */
	skipped: Array<{ id: SearchableStepId; reason: SearchableSkipReason }>;
	/** Steps that failed, finished only in part, or were refused. */
	unfinished: SearchableStepId[];
	/** Steps stopped, or not reached after a stop. */
	stopped: SearchableStepId[];
}

/** What one run did, for the line the person reads at the end. */
export function summarizeFullySearchable(results: readonly SearchableResult[]): SearchableSummary {
	const done: SearchableStepId[] = [];
	const already: SearchableStepId[] = [];
	const skipped: SearchableSummary["skipped"] = [];
	const unfinished: SearchableStepId[] = [];
	const stopped: SearchableStepId[] = [];
	for (const r of results) {
		if (r.status === "done") done.push(r.id);
		else if (r.status === "skipped") {
			if (r.reason === "alreadyDone") already.push(r.id);
			else skipped.push({ id: r.id, reason: r.reason });
		} else if (r.status === "stopped" || r.status === "notReached") stopped.push(r.id);
		else unfinished.push(r.id);
	}
	// Left out for want of something this run could not supply; "no speech" and "not offered" are settled answers.
	const wanting = skipped.some((s) => s.reason === "noTranscript" || s.reason === "noCards");
	const headline: SearchableSummary["headline"] = stopped.length
		? "stopped"
		: unfinished.length || wanting
			? "some"
			: done.length
				? "all"
				: already.length
					? "already"
					: "nothing";
	return { headline, done, already, skipped, unfinished, stopped };
}
