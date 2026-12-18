/**
 * "Run on" for Transcribe, when the person picks one of their own machines:
 * their desktop app on this or another computer, or their Hugging Face Space
 * (linked in Settings → My GPU, lib/node-link/browser-spaces.ts).
 *
 * The pick is kept in this browser, because the links are.
 * Auto, This browser and Cloud stay the account's
 * `transcribeInBrowser` setting; picking one of those clears this pick. A
 * machine that is no longer linked here, or cannot hear speech, is no pick.
 */

import { type LinkedSpace, linkedSpaces, SPACES_CHANGED } from "@/lib/node-link/browser-spaces";
import { peerCan } from "@/lib/node-link/router";

const PICK_KEY = "ae.transcribe.machine";
const PICK_CHANGED = "ae:transcribe-machine";

/** The linked machines that can transcribe, as far as their last hello said. */
export function transcribeMachines(): LinkedSpace[] {
	if (typeof window === "undefined") return [];
	return linkedSpaces().filter((space) => peerCan(space, "captions"));
}

/** The machine the person picked for Transcribe, or null (the account's setting decides). */
export function pickedTranscribeMachine(): LinkedSpace | null {
	if (typeof window === "undefined") return null;
	let id: string | null = null;
	try {
		id = localStorage.getItem(PICK_KEY);
	} catch {
		return null;
	}
	return id ? (transcribeMachines().find((space) => space.nodeId === id) ?? null) : null;
}

export function pickTranscribeMachine(nodeId: string | null): void {
	if (typeof window === "undefined") return;
	if (nodeId) localStorage.setItem(PICK_KEY, nodeId);
	else localStorage.removeItem(PICK_KEY);
	window.dispatchEvent(new Event(PICK_CHANGED));
}

/** Told when the pick or the linked machines change, in this tab or another. */
export function subscribeTranscribeMachines(fn: () => void): () => void {
	if (typeof window === "undefined") return () => {};
	const events = [PICK_CHANGED, SPACES_CHANGED, "storage"];
	for (const name of events) window.addEventListener(name, fn);
	return () => {
		for (const name of events) window.removeEventListener(name, fn);
	};
}
