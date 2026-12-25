/**
 * The save stamp of the HighLevel workflow job a page is running, for the page's
 * uploads to carry to our server (lib/storage/workflow-save.ts says what the stamp
 * decides).
 *
 * Set around each job's handler (`withJobSave`), beside the job's id and its AI key, on
 * a machine's page only: the box page (app/(embeds)/worker/worker-bridge.ts) and a
 * relay page that is a machine's (mcp-relay-client.ts, `workerInstanceId()`). Such a
 * page does nothing but its jobs, so an upload made while a stamped job runs is that
 * job's. A person's own tab never sets it: there the one stamped job, a file pulled
 * from a link, hands its stamp to its own upload (`uploadToSource({ workflowSave })`),
 * so what the person uploads by hand while it runs stays an ordinary upload.
 *
 * Two stamped jobs can run on one machine page at once (a render beside a voice), and
 * a browser has no way to tell which job an upload deep in the editor belongs to. So
 * jobs that save to different places never overlap: `withJobSave` holds the later one
 * until the page has no job saving elsewhere. Jobs that save to the same place run
 * together, and either one's stamp is right for both.
 *
 * The stamp is carried as it came: only the server can check it, and it refuses one
 * that does not verify. Browser-safe.
 */

import { WORKFLOW_SAVE_ARG } from "@/lib/fleet/workflow-stamp";

const running: { stamp: unknown; place: string }[] = [];
let waiters: (() => void)[] = [];

/** Where a stamp says to save, as one comparable word. The fields are read as they came: the server checks them. */
export function savePlaceOf(stamp: unknown): string {
	if (!stamp || typeof stamp !== "object") return JSON.stringify(stamp ?? null);
	const s = stamp as Record<string, unknown>;
	return [s.target, s.scope, s.id, s.location].map((v) => (typeof v === "string" ? v : "")).join("|");
}

/**
 * Runs one job's handler with its save stamp, when its arguments carry one, on this page's
 * uploads. A job that saves somewhere else than one already running waits for it to end.
 */
export async function withJobSave<T>(args: Record<string, unknown> | null | undefined, run: () => Promise<T>): Promise<T> {
	const stamp = args?.[WORKFLOW_SAVE_ARG];
	if (stamp === undefined) return run();
	const entry = { stamp, place: savePlaceOf(stamp) };
	while (running.some((r) => r.place !== entry.place)) {
		await new Promise<void>((resolve) => waiters.push(resolve));
	}
	running.push(entry);
	try {
		return await run();
	} finally {
		const i = running.indexOf(entry);
		if (i >= 0) running.splice(i, 1);
		const woken = waiters;
		waiters = [];
		for (const wake of woken) wake();
	}
}

/** The stamp this page's uploads carry right now; undefined outside a HighLevel workflow's job. */
export function currentWorkflowSave(): unknown {
	return running.length ? running[running.length - 1].stamp : undefined;
}

export function _resetJobSavesForTests(): void {
	running.length = 0;
	waiters = [];
}
