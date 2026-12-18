export type PipelineDrawerTab = "sources" | "generate" | "publish";

function storageKey(pipelineId: string): string {
	return `pipeline_drawer_tab_${pipelineId}`;
}

export function readPersistedDrawerTab(
	pipelineId: string,
): PipelineDrawerTab | null {
	try {
		const raw = sessionStorage.getItem(storageKey(pipelineId));
		if (raw === "sources" || raw === "generate" || raw === "publish") {
			return raw;
		}
	} catch {
		/* private mode */
	}
	return null;
}

export function persistDrawerTab(
	pipelineId: string,
	tab: PipelineDrawerTab,
): void {
	try {
		sessionStorage.setItem(storageKey(pipelineId), tab);
	} catch {
		/* private mode */
	}
}
