/**
 * One spoken summary of the timeline edits an assistant made:
 * the Director, Claude or a plugin
 * editing through this tab's tool runner (services/mcp-relay-client.ts).
 * Each edit is not read out as it lands, which would talk over the person;
 * the steps of jobs that finish close together are collected, and one line
 * is said once they rest: "An assistant made 3 changes to the timeline: Add
 * clip, Move clip and Trim clip".
 */
import { useProjectStore } from "../../stores/project-store";
import { announceEdit } from "./announce";
import { historyStepName, stepsSince, summaryText } from "./undo-label";

/** How long after the last job the summary is said. */
const SETTLE_MS = 1500;

let names: string[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;

/**
 * Call as a tool job starts; call what it returns when the job ends, done or
 * failed (a failed job may still have changed something).
 */
export function watchRemoteEdits(): () => void {
	const since = Date.now();
	return () => {
		// Only a page that shows a timeline says anything.
		if (typeof document === "undefined" || !document.querySelector("[data-timeline-tracks]")) return;
		const steps = stepsSince(useProjectStore.getState().getHistoryTimeline(), since);
		if (steps.length === 0) return;
		names.push(...steps.map(historyStepName));
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = null;
			const text = summaryText(names);
			names = [];
			if (text) announceEdit(text);
		}, SETTLE_MS);
	};
}
