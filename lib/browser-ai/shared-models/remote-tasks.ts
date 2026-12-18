/**
 * Other realms' tasks this realm is running on a model it holds, for the work
 * list: the tab doing the work says "Running image generation for another
 * tab" instead of "Nothing running". The host lists each task from the moment
 * its turn comes (the lease, so a load counts) until it settles (host.ts,
 * `around`); the work list reads them (lib/browser-ai/work-share.ts).
 *
 * Pure: no DOM, one registry per JS realm.
 */

import type { RequestMessage } from "./protocol";

export interface RemoteTask {
	/** The request id, unique per asking realm. */
	id: string;
	/** The realm running it (this realm's tab id). */
	holder: string;
	/** The realm that asked. */
	from: string;
	family: string;
	task: string;
	/** The model in words: "image generation". */
	label: string;
	/** The asker's reason ("generate an image"), when it gave one. */
	reason: string | null;
	/** Epoch ms the task's turn came. */
	since: number;
	/** Stop it: the asking realm's call ends "cancelled". */
	cancel: () => void;
}

const running = new Map<string, RemoteTask>();
const listeners = new Set<() => void>();

function changed(): void {
	for (const fn of listeners) {
		try {
			fn();
		} catch {
			/* a listener must not break the task */
		}
	}
}

/** Run `fn` listed as another realm's task on this realm's model, however it ends. */
export async function withRemoteTask<T>(
	req: Pick<RequestMessage, "id" | "family" | "task" | "reason">,
	meta: { holder: string; from: string; label?: string | null; cancel: () => void },
	fn: () => Promise<T>,
): Promise<T> {
	const key = `${meta.holder}|${meta.from}|${req.id}`;
	const entry: RemoteTask = {
		id: req.id,
		holder: meta.holder,
		from: meta.from,
		family: req.family,
		task: req.task,
		label: meta.label || req.family,
		reason: req.reason ?? null,
		since: Date.now(),
		cancel: meta.cancel,
	};
	running.set(key, entry);
	changed();
	try {
		return await fn();
	} finally {
		if (running.get(key) === entry) running.delete(key);
		changed();
	}
}

/** The tasks running now, oldest first. */
export function listRemoteTasks(): RemoteTask[] {
	return [...running.values()];
}

export function subscribeRemoteTasks(fn: () => void): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}

export function _resetRemoteTasksForTests(): void {
	running.clear();
}
