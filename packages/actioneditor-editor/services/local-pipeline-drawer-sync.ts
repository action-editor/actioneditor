/**
 * A pipeline kept in this browser has its settings in two places while its
 * drawer is open: the stored row (local-pipelines.ts) and the drawer's own
 * state, which the drawer saves back a moment after each edit. The drawer was
 * the row's only writer, so it never read it again.
 *
 * A tool in this page now writes the row too (a guest's pipeline tools,
 * lib/ai-director/guest-pipeline-tools.ts). It calls these around its write so
 * the two copies stay in step:
 *
 * - before it reads the row, the drawer saves what it holds unsaved, so the
 *   tool builds on the person's latest edit;
 * - after it wrote the row, the drawer reads it again, so the change shows,
 *   Generate runs with it, and the drawer's next save does not put the old
 *   settings back over it.
 *
 * A tool that deletes the pipeline tells the drawer to close
 * (afterLocalPipelineDelete), as the drawer's own delete button does: left
 * open, it would show a pipeline whose edits are saved nowhere.
 *
 * With no drawer open on that pipeline all three do nothing. Nothing here
 * talks to a server.
 */

export interface OpenPipelineDrawer {
	pipelineId: string;
	/** Save what the drawer holds unsaved, now. */
	saveNow: () => Promise<void>;
	/** Read the stored row again and show it. */
	reread: () => Promise<void>;
	/** Close: the pipeline is gone. */
	close: () => void;
}

let open: OpenPipelineDrawer | null = null;

/** The drawer of a pipeline kept in this browser says it is open. Returns how to say it closed. */
export function registerOpenPipelineDrawer(drawer: OpenPipelineDrawer): () => void {
	open = drawer;
	return () => {
		if (open === drawer) open = null;
	};
}

/** Before a tool reads a local pipeline's row to change it. */
export async function beforeLocalPipelineWrite(pipelineId: string): Promise<void> {
	const drawer = open;
	if (drawer?.pipelineId !== pipelineId) return;
	await drawer.saveNow().catch((err) => console.warn("[local-pipeline-sync] the drawer's save failed:", err));
}

/** After a tool wrote a local pipeline's row (or before a run that reads the drawer's copy). */
export async function afterLocalPipelineWrite(pipelineId: string): Promise<void> {
	const drawer = open;
	if (drawer?.pipelineId !== pipelineId) return;
	await drawer.reread().catch((err) => console.warn("[local-pipeline-sync] the drawer's re-read failed:", err));
}

/** After a tool deleted a local pipeline: its drawer closes. */
export function afterLocalPipelineDelete(pipelineId: string): void {
	const drawer = open;
	if (drawer?.pipelineId !== pipelineId) return;
	try {
		drawer.close();
	} catch (err) {
		console.warn("[local-pipeline-sync] the drawer did not close:", err);
	}
}

/** Whether a drawer is open on this pipeline (tests). */
export function pipelineDrawerOpenOn(pipelineId: string): boolean {
	return open?.pipelineId === pipelineId;
}
