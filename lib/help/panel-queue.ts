/**
 * The help panel and the Available job queue share the bottom-right corner.
 * Opening help collapses the queue. Closing help puts the queue back only if
 * it was expanded before help opened.
 */

export const HELP_PANEL_EVENT = "ec-help-panel";
export const HELP_PANEL_CLOSE_EVENT = "ec-help-panel-close";

export type HelpPanelDetail = { open: boolean };

export function dispatchHelpPanel(open: boolean): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(new CustomEvent<HelpPanelDetail>(HELP_PANEL_EVENT, { detail: { open } }));
}

/** Ask the help panel to close so the Available queue can take the corner. */
export function requestCloseHelp(): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(new CustomEvent(HELP_PANEL_CLOSE_EVENT));
}

export function queueOpenForHelp(
	helpOpen: boolean,
	queueOpen: boolean,
	savedBeforeHelp: boolean | null,
): { open: boolean; savedBeforeHelp: boolean | null } {
	if (helpOpen) {
		if (savedBeforeHelp !== null) return { open: false, savedBeforeHelp };
		return { open: false, savedBeforeHelp: queueOpen };
	}
	if (savedBeforeHelp === null) return { open: queueOpen, savedBeforeHelp: null };
	return { open: savedBeforeHelp, savedBeforeHelp: null };
}

export const HELP_PANEL_ASK_EVENT = "ec-help-panel-ask";

/** Open the help panel with a request written in its box. The person reads it and sends it. */
export function writeInHelp(text: string): void {
	if (typeof window === "undefined") return;
	window.dispatchEvent(new CustomEvent<string>(HELP_PANEL_ASK_EVENT, { detail: text }));
}
