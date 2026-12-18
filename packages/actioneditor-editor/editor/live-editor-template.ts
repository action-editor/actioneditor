/**
 * The template currently open in this editor tab after an in-place switch.
 * `getEditorTemplateId` / the aspect-ratio bar read this so they do not keep
 * the URL from the first page load.
 */

type Listener = () => void;

let liveTemplateId: string | null = null;
const listeners = new Set<Listener>();

export function getLiveEditorTemplateId(): string | null {
	return liveTemplateId;
}

export function setLiveEditorTemplateId(id: string | null): void {
	const next = id?.trim() || null;
	if (liveTemplateId === next) return;
	liveTemplateId = next;
	for (const fn of listeners) fn();
}

export function subscribeLiveEditorTemplateId(fn: Listener): () => void {
	listeners.add(fn);
	return () => {
		listeners.delete(fn);
	};
}
