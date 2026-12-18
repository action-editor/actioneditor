export async function cancelMcpJob(jobId: string): Promise<void> {
	const res = await fetch(`/api/mcp/jobs/${encodeURIComponent(jobId)}`, {
		method: "DELETE",
		credentials: "include",
	});
	if (res.ok) return;
	const json = (await res.json().catch(() => ({}))) as { error?: string };
	throw new Error(json.error || "Could not cancel");
}
