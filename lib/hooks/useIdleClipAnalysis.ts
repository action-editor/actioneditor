/**
 * useIdleClipAnalysis — React hook to mount the idle clip analysis runner.
 *
 * Usage:
 *   const { status, currentItem, processedCount, modelProgress } =
 *     useIdleClipAnalysis({ projectId, enabled: true });
 */

import { useEffect, useRef, useState, useCallback } from "react";
import {
	IdleClipAnalysisRunner,
	type AnalysisRunnerState,
} from "../clip/idle-analysis-runner";

interface UseIdleClipAnalysisOptions {
	projectId: string;
	enabled?: boolean;
	idleTimeoutSec?: number;
}

interface UseIdleClipAnalysisReturn {
	status: AnalysisRunnerState["status"];
	currentItem: AnalysisRunnerState["currentItem"];
	processedCount: number;
	errorCount: number;
	modelProgress: number;
	modelProgressMessage: string;
	lastError: string | null;
	pause: () => void;
	resume: () => void;
	stop: () => void;
	queueItems: (itemIds: string[]) => Promise<{ queued: number }>;
}

export function useIdleClipAnalysis(
	options: UseIdleClipAnalysisOptions,
): UseIdleClipAnalysisReturn {
	const { projectId, enabled = true, idleTimeoutSec } = options;
	const runnerRef = useRef<IdleClipAnalysisRunner | null>(null);

	const [state, setState] = useState<AnalysisRunnerState>({
		status: "stopped",
		currentItem: null,
		processedCount: 0,
		errorCount: 0,
		modelProgress: 0,
		modelProgressMessage: "",
		lastError: null,
	});

	useEffect(() => {
		if (!projectId || !enabled) {
			runnerRef.current?.stop();
			runnerRef.current = null;
			return;
		}

		const runner = new IdleClipAnalysisRunner({
			projectId,
			idleTimeoutSec,
		});
		runnerRef.current = runner;

		const unsubscribe = runner.subscribe((newState: AnalysisRunnerState) => {
			setState(newState);
		});

		runner.start();

		return () => {
			unsubscribe();
			runner.stop();
			runnerRef.current = null;
		};
	}, [projectId, enabled, idleTimeoutSec]);

	const pause = useCallback(() => { runnerRef.current?.pause(); }, []);
	const resume = useCallback(() => { runnerRef.current?.resume(); }, []);
	const stop = useCallback(() => { runnerRef.current?.stop(); }, []);

	const queueItems = useCallback(
		async (itemIds: string[]): Promise<{ queued: number }> => {
			try {
				const res = await fetch(
					"/api/library/media/clip-analysis",
					{
						method: "POST",
						credentials: "same-origin",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ itemIds }),
					},
				);
				if (!res.ok) return { queued: 0 };
				const data = await res.json();
				return { queued: data.queued ?? 0 };
			} catch {
				return { queued: 0 };
			}
		},
		[projectId],
	);

	return {
		status: state.status,
		currentItem: state.currentItem,
		processedCount: state.processedCount,
		errorCount: state.errorCount,
		modelProgress: state.modelProgress,
		modelProgressMessage: state.modelProgressMessage,
		lastError: state.lastError,
		pause,
		resume,
		stop,
		queueItems,
	};
}
