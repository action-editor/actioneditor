/**
 * Keep a local transcription claimed while the tab is open. Closing the
 * window releases the job so the cloud machine finishes the saved chunks.
 */

import { adoptPolledJobId, TRANSCRIBE_CLIENT_CEILING_MS } from "../job/poll";
import { BACKGROUND_REQUEST_HEADER } from "../plan/upgrade-offers";

/** What happened when a failed local run was handed to the cloud. */
export type CloudRelease =
	| { released: true }
	| {
			released: false;
			/** Not on the plan, but a free credit could finish it: ask, then release with `useTrial`. */
			trialOffer?: { remaining: number; limit: number };
	  };

export interface LocalTranscribeHandoff {
	jobId: string;
	pulse: (chunksDone: number, chunksTotal: number) => void;
	finish: () => void;
	/** The timestamped model did not load. Let the cloud finish the file. */
	release: () => void;
	/**
	 * The local run failed: hand the file to the cloud if the plan covers it.
	 * When it does not, the job is dropped and, unless `background`, the
	 * upgrade prompt opens. With `offerTrial`, a Free account with credits left
	 * gets `trialOffer` instead and the job waits: release again with
	 * `useTrial` once the user agrees, or `cancel()`. Credits are never spent
	 * without asking.
	 */
	releaseAfterFailure: (opts?: {
		background?: boolean;
		offerTrial?: boolean;
		useTrial?: boolean;
	}) => Promise<CloudRelease>;
	/** The tab is still here and the run stopped. Do not hand it to the cloud. */
	cancel: () => void;
}

export async function beginLocalTranscribeHandoff(input: {
	tool: string;
	args: Record<string, unknown>;
}): Promise<LocalTranscribeHandoff | null> {
	let jobId: string | null = null;
	try {
		const res = await fetch("/api/transcribe-handoff", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: "start", tool: input.tool, args: input.args }),
		});
		if (!res.ok) return null;
		const data = (await res.json()) as { jobId?: string | null };
		jobId = data.jobId ?? null;
	} catch {
		return null;
	}
	if (!jobId) return null;

	let chunksDone = 0;
	let chunksTotal = 0;
	let closed = false;

	const post = (action: string, keepalive = false) => {
		const body = JSON.stringify({
			action,
			jobId,
			chunksDone,
			chunksTotal,
		});
		if (keepalive && typeof navigator !== "undefined" && navigator.sendBeacon) {
			navigator.sendBeacon(
				"/api/transcribe-handoff",
				new Blob([body], { type: "application/json" }),
			);
			return;
		}
		void fetch("/api/transcribe-handoff", {
			method: "POST",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body,
			keepalive,
		}).catch(() => {});
	};

	const onHide = (event: PageTransitionEvent) => {
		if (event.persisted || closed) return;
		closed = true;
		post("release", true);
	};
	window.addEventListener("pagehide", onHide);
	const timer = window.setInterval(() => post("pulse"), 12_000);

	const stop = () => {
		closed = true;
		window.clearInterval(timer);
		window.removeEventListener("pagehide", onHide);
	};

	return {
		jobId,
		pulse: (done, total) => {
			chunksDone = done;
			chunksTotal = total;
			post("pulse");
		},
		finish: () => {
			stop();
			post("finish", true);
		},
		release: () => {
			post("release", true);
			stop();
		},
		releaseAfterFailure: async ({ background = false, offerTrial = false, useTrial = false } = {}) => {
			stop();
			try {
				const res = await fetch("/api/transcribe-handoff", {
					method: "POST",
					credentials: "include",
					headers: {
						"Content-Type": "application/json",
						...(background ? { [BACKGROUND_REQUEST_HEADER]: "1" } : {}),
					},
					body: JSON.stringify({
						action: "release",
						jobId,
						afterFailure: true,
						...(offerTrial ? { offerTrial: true } : {}),
						...(useTrial ? { useTrial: true } : {}),
					}),
				});
				if (res.status === 402) return { released: false };
				const body = (await res.json().catch(() => ({}))) as {
					trialOffer?: { remaining?: unknown; limit?: unknown };
				};
				const remaining = Number(body.trialOffer?.remaining);
				if (body.trialOffer && Number.isInteger(remaining) && remaining > 0) {
					return {
						released: false,
						trialOffer: { remaining, limit: Number(body.trialOffer.limit) || remaining },
					};
				}
				return { released: true };
			} catch {
				return { released: true };
			}
		},
		cancel: () => {
			stop();
			post("drop");
		},
	};
}

/** Release a local failure and wait until the cloud job finishes. */
export async function continueTranscribeOnCloud(input: {
	tool: string;
	args: Record<string, unknown>;
}): Promise<void> {
	const handoff = await beginLocalTranscribeHandoff(input);
	if (!handoff) throw new Error("Cloud transcription is not available");
	if (!(await handoff.releaseAfterFailure()).released) {
		throw new CloudTranscribeError("Cloud transcription needs a paid plan");
	}
	// The server lets a transcription sit quiet for 6h before it calls it stalled,
	// so this waits as long as the row stays live rather than on a shorter clock
	// that would report a running job as failed (and invite a duplicate run).
	const deadline = Date.now() + TRANSCRIBE_CLIENT_CEILING_MS;
	let jobId = handoff.jobId;
	while (Date.now() < deadline) {
		try {
			const res = await fetch(
				`/api/source-transcribe/offload?jobId=${encodeURIComponent(jobId)}`,
				{ credentials: "include" },
			);
			const job = (await res.json().catch(() => ({}))) as {
				jobId?: string;
				status?: string;
				error?: string;
			};
			if (res.status === 404) throw new CloudTranscribeError("Cloud transcription job was not found");
			jobId = adoptPolledJobId(jobId, job);
			if (job.status === "done") return;
			if (job.status === "error") {
				throw new CloudTranscribeError(job.error || "Cloud transcription failed");
			}
		} catch (err) {
			if (err instanceof CloudTranscribeError) throw err;
			// A dropped status check is not a failed job; the next poll retries.
		}
		await new Promise((resolve) => setTimeout(resolve, 3000));
	}
	throw new Error(
		`Cloud transcription is still running (job ${jobId}). Its transcript will be saved when it finishes — no need to start it again.`,
	);
}

class CloudTranscribeError extends Error {}
