/**
 * D4's question: the person's own runners in a "Where work runs"
 * row are set up but none can take the job now, and the row has no standing choice yet. Wait for them,
 * or use this site's backend? The answer becomes the row's choice (`<row>WhenDown`), changeable in
 * Settings → AI Models → Where work runs, so it is asked once per row.
 *
 * Routing is not UI code: it calls `askWhenDown` and waits. RunnersDownAsk
 * (packages/actioneditor-editor/components/browser-ai) draws the question; BrowserAiBoot mounts it once
 * per page. With no dialog mounted, on a worker box's page, in the AI window or a hidden editor
 * session, nobody can answer: the answer is null and the caller does not spend the site's credits.
 *
 * One question per row at a time; everything waiting on that row shares its answer. Browser-safe.
 */

import { personCanAnswerHere } from "../llm/own-keys/page";
import type { GenerationKind, WhenDown, WorkRunner } from "./work-routes";

export interface WhenDownAsk {
	readonly id: number;
	readonly kind: GenerationKind;
	/** The person's runners that are set up but cannot take the job now, in the row's order. */
	readonly down: ReadonlyArray<Exclude<WorkRunner, "site">>;
}

interface Pending {
	ask: WhenDownAsk;
	waiting: Set<(answer: WhenDown | null) => void>;
}

const queue: Pending[] = [];
let nextId = 1;
let nextAskerId = 1;
const askers: number[] = [];
const listeners = new Set<() => void>();

function emit(): void {
	for (const fn of [...listeners]) {
		try {
			fn();
		} catch {
			/* a listener's problem */
		}
	}
}

export function subscribeWhenDownAsks(fn: () => void): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

/** A dialog that can draw the question is mounted. Unregistering the last one answers null to what is open. */
export function registerWhenDownAsker(): { id: number; unregister: () => void } {
	const id = nextAskerId++;
	askers.push(id);
	emit();
	return {
		id,
		unregister: () => {
			const at = askers.indexOf(id);
			if (at !== -1) askers.splice(at, 1);
			if (askers.length === 0) while (queue.length > 0) settle(queue[0].ask.id, null);
			emit();
		},
	};
}

/** The question for dialog `askerId` to draw: the oldest one, and only to the first mounted dialog. */
export function whenDownAskFor(askerId: number): WhenDownAsk | null {
	return askers[0] === askerId ? (queue[0]?.ask ?? null) : null;
}

function settle(id: number, answer: WhenDown | null): void {
	const at = queue.findIndex((p) => p.ask.id === id);
	if (at === -1) return;
	const [p] = queue.splice(at, 1);
	for (const fn of [...p.waiting]) fn(answer);
	emit();
}

/** The dialog's answer to question `id`: the choice, or null when the person closed it without one. */
export function answerWhenDownAsk(id: number, answer: WhenDown | null): void {
	settle(id, answer);
}

/** Whether a person can be asked on this page at all. */
export function canAskWhenDown(): boolean {
	return askers.length > 0 && personCanAnswerHere();
}

/**
 * Put the question for row `kind` and wait. The choice, or null when nobody can be asked here, the
 * person closed the question, or `signal` aborted (the question stays up for anything else waiting).
 */
export function askWhenDown(
	kind: GenerationKind,
	down: ReadonlyArray<Exclude<WorkRunner, "site">>,
	opts: { signal?: AbortSignal } = {},
): Promise<WhenDown | null> {
	if (!canAskWhenDown() || opts.signal?.aborted) return Promise.resolve(null);
	let p = queue.find((q) => q.ask.kind === kind);
	if (!p) {
		p = { ask: { id: nextId++, kind, down: [...down] }, waiting: new Set() };
		queue.push(p);
		queueMicrotask(emit);
	}
	const pending = p;
	return new Promise<WhenDown | null>((resolve) => {
		const done = (answer: WhenDown | null) => {
			opts.signal?.removeEventListener("abort", onAbort);
			resolve(answer);
		};
		const onAbort = () => {
			pending.waiting.delete(done);
			resolve(null);
		};
		pending.waiting.add(done);
		opts.signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function _resetWhenDownAsksForTests(): void {
	queue.length = 0;
	askers.length = 0;
	listeners.clear();
}
