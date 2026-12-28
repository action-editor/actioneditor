"use client";

import { type ComponentType, useCallback, useEffect, useRef, useState } from "react";
import { noteLoadFailure, setMcpPipelineSwitchHandler } from "@/packages/actioneditor-editor/services/mcp-relay-client";
import type { WorkerPlannerMountProps } from "./worker-planner-mount";

/**
 * The planner of a machine's main page (worker-planner-mount.tsx), and which pipeline it holds: the
 * one of the page's address at first, or none, then the one whose run the relay is about to take
 * (mcp-relay-client.ts opensPipelineHere). It changes where the page stands, so a transcription the
 * page is in the middle of goes on afterwards.
 */

/** A pipeline that has not opened after this long is given up, and its job left for later. */
const OPEN_MS = 60_000;

interface Shown {
	id: string;
	/** Counts the openings: the same pipeline asked for again after a failure is read again. */
	n: number;
}

export function WorkerPlannerHost({ pipelineId }: { pipelineId: string | null }) {
	const [shown, setShown] = useState<Shown | null>(pipelineId ? { id: pipelineId, n: 0 } : null);
	const [Planner, setPlanner] = useState<ComponentType<WorkerPlannerMountProps> | null>(null);
	/** What became of the pipeline shown. */
	const state = useRef<{ id: string | null; opened: boolean | null }>({ id: pipelineId, opened: null });
	const asked = useRef<{ id: string; answer: (opened: boolean) => void } | null>(null);

	const settle = useCallback((id: string, opened: boolean) => {
		if (state.current.id === id) state.current.opened = opened;
		if (asked.current?.id !== id) return;
		asked.current.answer(opened);
		asked.current = null;
	}, []);

	// Loaded with the first pipeline: a page opened for none carries none of it.
	const wanted = shown !== null;
	useEffect(() => {
		if (!wanted || Planner) return;
		let left = false;
		import("./worker-planner-mount")
			.then((m) => {
				if (!left) setPlanner(() => m.WorkerPlannerMount);
			})
			.catch((e: unknown) => {
				noteLoadFailure(e);
				if (state.current.id) settle(state.current.id, false);
			});
		return () => {
			left = true;
		};
	}, [wanted, Planner, settle, shown]);

	useEffect(() => {
		setMcpPipelineSwitchHandler(
			(id) =>
				new Promise<boolean>((resolve) => {
					asked.current?.answer(false);
					const timer = setTimeout(() => settle(id, false), OPEN_MS);
					asked.current = {
						id,
						answer: (opened) => {
							clearTimeout(timer);
							resolve(opened);
						},
					};
					const now = state.current;
					if (now.id === id && now.opened === true) settle(id, true);
					// Being read already: its end answers.
					else if (now.id === id && now.opened === null) return;
					else {
						state.current = { id, opened: null };
						setShown((was) => ({ id, n: (was?.n ?? 0) + 1 }));
					}
				}),
		);
		return () => {
			setMcpPipelineSwitchHandler(null);
			asked.current?.answer(false);
			asked.current = null;
		};
	}, [settle]);

	if (!shown || !Planner) return null;
	return <Planner key={`${shown.id}:${shown.n}`} pipelineId={shown.id} onSettled={(opened) => settle(shown.id, opened)} />;
}

export default WorkerPlannerHost;
