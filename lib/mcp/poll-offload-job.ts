/**
 * POST an offload route, then poll GET until done / error / timeout.
 */

export type OffloadWaitResult = {
	ok: boolean;
	available: boolean;
	error?: string;
};

export async function postOffloadAndWait(opts: {
	url: string;
	body: Record<string, unknown>;
	pollUrl: (jobId: string) => string;
	timeoutMs?: number;
	intervalMs?: number;
}): Promise<OffloadWaitResult> {
	const timeoutMs = opts.timeoutMs ?? 20 * 60_000;
	const intervalMs = opts.intervalMs ?? 3000;
	const res = await fetch(opts.url, {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(opts.body),
	});
	const dispatch = (await res.json().catch(() => ({}))) as {
		available?: boolean;
		status?: string;
		jobId?: string;
		error?: string;
	};
	if (!res.ok) {
		return {
			ok: false,
			available: dispatch.available !== false,
			error: dispatch.error || `Offload failed (${res.status})`,
		};
	}
	if (dispatch.available === false) {
		return { ok: false, available: false };
	}
	if (dispatch.status === "done") return { ok: true, available: true };
	const jobId = dispatch.jobId;
	if (!jobId) {
		return { ok: false, available: true, error: "Cloud worker didn't start" };
	}
	const started = Date.now();
	while (Date.now() - started < timeoutMs) {
		await new Promise((r) => setTimeout(r, intervalMs));
		const poll = await fetch(opts.pollUrl(jobId), { credentials: "include" });
		const job = (await poll.json().catch(() => ({}))) as {
			status?: string;
			error?: string;
		};
		if (job.status === "done") return { ok: true, available: true };
		if (job.status === "error") {
			return {
				ok: false,
				available: true,
				error: job.error || "Cloud job failed",
			};
		}
	}
	return { ok: false, available: true, error: "Cloud job timed out" };
}
