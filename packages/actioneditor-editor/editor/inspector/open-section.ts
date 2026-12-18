/**
 * Send the user to one Inspector section, opening it on the way.
 *
 * Sections own their collapsed state, so pointing at one from outside the panel
 * needs a signal rather than a prop: the caller is a timeline button that knows
 * the section by id and nothing else about it.
 */

import { useUIStore } from "../../stores/ui-store";

export const OPEN_INSPECTOR_SECTION_EVENT = "openreel:open-inspector-section";

/**
 * The last request, for a section that mounts only after the event went out:
 * the phone's Inspector panel, say, which opens on the selection's nonce a
 * render or two later.
 */
let pendingRequest: { sectionId: string; at: number } | null = null;
const PENDING_MS = 2000;

/** True, once, when `sectionId` was asked for in the last two seconds. */
export function takePendingInspectorSection(sectionId: string): boolean {
	if (pendingRequest?.sectionId !== sectionId) return false;
	const fresh = Date.now() - pendingRequest.at < PENDING_MS;
	pendingRequest = null;
	return fresh;
}

export function openInspectorSection(sectionId: string): void {
	pendingRequest = { sectionId, at: Date.now() };
	// Also opens the drawer (narrow window) or panel (phone) the Inspector lives in there.
	useUIStore.getState().focusInspector();
	// A hidden panel's sections are not mounted, so they cannot be listening yet
	// when the panel is only now being shown.
	requestAnimationFrame(() => {
		window.dispatchEvent(
			new CustomEvent(OPEN_INSPECTOR_SECTION_EVENT, { detail: { sectionId } }),
		);
	});
}
