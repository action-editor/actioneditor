export type GroupSlotForkResult = {
	templateId: string;
	ratioId: string;
	forked: boolean;
	templatesByRatio: Record<string, string>;
};

export async function requestGroupSlotFork(opts: {
	pipelineId: string;
	groupId: string;
	ratioId?: string;
	templateId?: string;
}): Promise<GroupSlotForkResult> {
	const res = await fetch("/api/pipeline-group-fork", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			pipelineId: opts.pipelineId,
			groupId: opts.groupId,
			ratioId: opts.ratioId,
			templateId: opts.templateId,
		}),
	});
	const body = (await res.json().catch(() => ({}))) as {
		error?: string;
		templateId?: string;
		ratioId?: string;
		forked?: boolean;
		templatesByRatio?: Record<string, string>;
	};
	if (!res.ok) {
		throw new Error(body.error || `Could not copy this wrap (${res.status})`);
	}
	const templateId = body.templateId?.trim() ?? opts.templateId?.trim() ?? "";
	if (!templateId) throw new Error("Fork did not return a template id");
	return {
		templateId,
		ratioId: body.ratioId ?? opts.ratioId ?? "",
		forked: body.forked === true,
		templatesByRatio: body.templatesByRatio ?? {},
	};
}
