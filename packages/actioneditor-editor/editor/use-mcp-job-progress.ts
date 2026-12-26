"use client";

import { useEffect, useRef, useState } from "react";
import {
	estimateJobProgress,
	estimateSceneProgress,
	jobProgressCaption,
	jobProgressLabel,
	jobProgressStage,
	jobStageCopy,
	type McpJobSnapshot,
} from "@/lib/mcp/job-progress";
import { adoptPolledJobId, jobIsOver } from "@/lib/job/poll";

export type { McpJobSnapshot };
export {
	estimateJobProgress,
	estimateSceneProgress,
	jobProgressCaption,
	jobProgressLabel,
	jobProgressStage,
};

export function useMcpJobProgress(
	jobId: string | null,
	opts?: { typicalMs?: number },
): {
	job: McpJobSnapshot | null;
	percent: number;
	/** Engine detail, e.g. "Wan sampling 12/20". Good for a tooltip. */
	label: string;
	/** Plain-language stage, e.g. "Creating your video". */
	stage: string | null;
	/** `42% (Creating your video)` */
	caption: string;
} {
	const [job, setJob] = useState<McpJobSnapshot | null>(null);
	const typicalMs = opts?.typicalMs ?? 5 * 60_000;
	const floorRef = useRef({ jobId: null as string | null, percent: 0 });

	useEffect(() => {
		if (!jobId) {
			setJob(null);
			floorRef.current = { jobId: null, percent: 0 };
			return;
		}
		if (floorRef.current.jobId !== jobId) {
			floorRef.current = { jobId, percent: 0 };
		}
		let cancelled = false;
		let t: ReturnType<typeof setInterval> | null = null;
		let pollId = jobId;
		const pull = async () => {
			try {
				const res = await fetch(`/api/mcp/jobs/${encodeURIComponent(pollId)}`, {
					credentials: "include",
				});
				if (!res.ok || cancelled) return;
				const json = (await res.json()) as McpJobSnapshot;
				if (cancelled) return;
				// The server may follow a retry and name the job it is reporting.
				pollId = adoptPolledJobId(pollId, json);
				const over = jobIsOver(json);
				// About to run once more: shown as waiting, not as a failure that takes itself back.
				setJob(json.failed && !over ? { ...json, status: "pending", failed: false, error: null } : json);
				if (over) {
					if (t) {
						clearInterval(t);
						t = null;
					}
				}
			} catch {
				/* next tick */
			}
		};
		void pull();
		t = setInterval(() => void pull(), 2500);
		return () => {
			cancelled = true;
			if (t) clearInterval(t);
		};
	}, [jobId]);

	if (jobId && floorRef.current.jobId !== jobId) {
		floorRef.current = { jobId, percent: 0 };
	}
	const raw = job ? Math.round(estimateJobProgress(job, typicalMs, floorRef.current.percent)) : 0;
	if (job && raw > floorRef.current.percent) {
		floorRef.current.percent = raw;
	}
	const percent = job ? raw : 0;
	const label = jobProgressLabel(job);
	// Before the first poll lands there is no snapshot, but the job is real and
	// sitting in the queue — say so rather than showing a bare "0%".
	const stage = job ? jobProgressStage(job) : jobId ? jobStageCopy("queued") : null;
	const caption = jobProgressCaption(percent, stage);

	return { job, percent, label, stage, caption };
}
