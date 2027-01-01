/**
 * One call of an editor tool is one step to take back, whoever calls it: an AI app, a script of an AI in this browser,
 * a plugin or the Director, whose message is one step with all its calls.
 *
 * Such calls follow each other within milliseconds. Two rows added within a tenth of a second counted as one gesture,
 * and one undo took the title away with the star that was added after it. And what a call had set last was recorded
 * only 0.6 seconds later, after the next call's change, so that the undo went back in the wrong order (2026-12-31).
 */
import type { ActionHistory } from "@actioneditor/core";
import type { McpRelayHandler } from "./mcp-relay-client";

/** What changes the open video at once. What takes a while has steps of its own: the person may edit in the meantime. */
export const CHANGED_AT_ONCE = /^editor_(?:set_|edit_|captions_io$|animate_text$|add_(?:text|shape|svg|marker|track)$)/;

/** Some of these can wait for a machine all the same: a clip made longer than its file takes minutes. */
const OPEN_AT_MOST_MS = 5000;

/**
 * Opens a step that every change joins until it is ended. It ends by itself when the call takes long: what the person
 * does while it waits is not part of it. `into`: an earlier step, which this one goes on with.
 */
export function openUndoStep(history: ActionHistory, into?: string): { group: string; end: () => void } {
	// A group that the tool opens itself is part of this one, and names it.
	const group = history.beginGroup(undefined, into);
	let open = true;
	const end = () => {
		if (!open) return;
		open = false;
		clearTimeout(timer);
		history.endGroup();
	};
	const timer = setTimeout(end, OPEN_AT_MOST_MS);
	return { group, end };
}

async function ownUndoStep(tool: string, call: () => Promise<unknown>): Promise<unknown> {
	const atOnce = CHANGED_AT_ONCE.test(tool);
	// The others may run on a page without an editor, which has nothing to take back.
	if (!atOnce && !tool.startsWith("editor_add_")) return call();
	const { commitPendingClipHistory, useProjectStore } = await import("../stores/project-store");
	commitPendingClipHistory();
	const { actionHistory } = useProjectStore.getState();
	actionHistory.startNewStep();
	if (!atOnce) return call();
	const step = openUndoStep(actionHistory);
	try {
		return await call();
	} finally {
		step.end();
	}
}

/** The tools by their names, each call of each of them a step of its own. */
export const ownUndoSteps = (tools: Array<[string, McpRelayHandler]>): Record<string, McpRelayHandler> =>
	Object.fromEntries(tools.map(([tool, run]) => [tool, (...given) => ownUndoStep(tool, () => run(...given))]));
