/**
 * Asking for the master password when work needs a key kept on this device and the
 * vault is locked (`./device.ts`).
 *
 * The work that needs the key is not UI code, so it cannot open a dialog. It calls
 * `askToUnlock` and waits. The question is drawn by DeviceKeyUnlock
 * (packages/actioneditor-editor/components/browser-ai), which BrowserAiBoot mounts once per
 * page. That dialog takes the password, opens the vault itself, and answers here with yes or
 * no. The password never passes through this module, and nothing here can open the vault.
 *
 * Only work a person just started may ask (the caller decides: `acquireLlm` asks exactly
 * where it would ask about a download). Background and idle work never calls this. With no
 * dialog mounted, on a worker box's page, in the AI window and in a hidden editor session
 * nobody can answer, so nothing is asked and the answer is no.
 *
 * One question is on screen at a time and everything waiting shares its answer. A no is
 * remembered for a few seconds, so the retries of one request do not ask again; a new click
 * (`forgetUnlockDeclines`) always asks.
 *
 * Browser-safe, and it never touches the vault.
 */

import { personCanAnswerHere } from "./page";

/** The question on screen. */
export interface UnlockAsk {
	readonly id: number;
	/** "Claude", "OpenAI", "Gemini": whose key the work needs, when the caller knows. */
	readonly provider: string | null;
}

/** How long a no stands before anything asks again (the retries of one request). */
export const UNLOCK_DECLINE_QUIET_MS = 5_000;

interface PendingAsk {
	ask: UnlockAsk;
	waiting: Set<(unlocked: boolean) => void>;
}

let pending: PendingAsk | null = null;
let declinedAt = 0;
let nextAskId = 1;
let nextAskerId = 1;
/** Mounted dialogs, oldest first; the first one draws the question. */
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

export function subscribeUnlockAsks(fn: () => void): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

/** A dialog that can draw the question is mounted. Its `unregister` answers no to a question left open. */
export function registerUnlockAsker(): { id: number; unregister: () => void } {
	const id = nextAskerId++;
	askers.push(id);
	emit();
	return {
		id,
		unregister: () => {
			const at = askers.indexOf(id);
			if (at !== -1) askers.splice(at, 1);
			if (askers.length === 0 && pending) settle(false);
			emit();
		},
	};
}

/** The question for the dialog `askerId` to draw: only the first mounted dialog draws it. */
export function unlockAskFor(askerId: number): UnlockAsk | null {
	return askers[0] === askerId ? (pending?.ask ?? null) : null;
}

function settle(unlocked: boolean): void {
	const p = pending;
	if (!p) return;
	pending = null;
	if (!unlocked) declinedAt = Date.now();
	const waiting = [...p.waiting];
	p.waiting.clear();
	for (const fn of waiting) fn(unlocked);
	emit();
}

/** The dialog's answer to question `id`: true once it has opened the vault, false when it was closed or the keys were reset. */
export function answerUnlockAsk(id: number, unlocked: boolean): void {
	if (pending?.ask.id === id) settle(unlocked);
}

/**
 * Whether a question can be put to a person on this page at all: a dialog is mounted, and the
 * page is one a person looks at (not a worker box's page, the AI window or a hidden session).
 */
export function canAskToUnlock(): boolean {
	return askers.length > 0 && personCanAnswerHere();
}

/** A new click: ask again even right after a no. */
export function forgetUnlockDeclines(): void {
	declinedAt = 0;
}

/**
 * Put the question and wait for the answer. True when the dialog opened the vault. False when
 * nobody can be asked here, the person closed the question, a no was given moments ago, or
 * `signal` aborted while waiting (the question stays up for anything else still waiting).
 */
export function askToUnlock(opts: { provider?: string | null; signal?: AbortSignal } = {}): Promise<boolean> {
	if (!canAskToUnlock() || opts.signal?.aborted) return Promise.resolve(false);
	if (!pending) {
		if (declinedAt && Date.now() - declinedAt < UNLOCK_DECLINE_QUIET_MS) return Promise.resolve(false);
		pending = { ask: { id: nextAskId++, provider: opts.provider ?? null }, waiting: new Set() };
		queueMicrotask(emit);
	}
	const p = pending;
	return new Promise<boolean>((resolve) => {
		const done = (unlocked: boolean) => {
			opts.signal?.removeEventListener("abort", onAbort);
			resolve(unlocked);
		};
		const onAbort = () => {
			p.waiting.delete(done);
			resolve(false);
		};
		p.waiting.add(done);
		opts.signal?.addEventListener("abort", onAbort, { once: true });
	});
}

export function _resetUnlockAsksForTests(): void {
	pending = null;
	declinedAt = 0;
	askers.length = 0;
	listeners.clear();
}
