"use client";

import { browserAiText } from "@/lib/i18n/page-text";
import { useCallback, useEffect, useMemo, useState } from "react";
import { getEditorHost } from "@/packages/editor-host";
import { phoneRefusedMessage } from "@/lib/device/phone-local-ai";
import { sortByVisionCluster } from "@/lib/source/vision/sort";
import type { VisionFileStatus } from "@/lib/source/vision/types";
import { visionPasses, visionProgress } from "@/lib/source/vision/passes";
import { LOCAL_PROVIDER } from "../services/local-vision";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";

export type VisionEnqueueFile = {
	provider: string;
	fileId: string;
	url?: string;
	name?: string;
	contentType?: string;
};

export function visionFileParam(
	files: Array<{ provider: string; fileId: string }>,
): string {
	return files.map((f) => `${f.provider}::${f.fileId}`).join(",");
}

/**
 * What a press got. `message` says why nothing started, for the controls to
 * show. `asked` says what the server did with the request ("started" a job,
 * had "nothing" left to run, or answered with the "upgrade" prompt), and
 * `settled` resolves when this tab's own passes over the local files have
 * ended: the previewer's "Make this file fully searchable" reads those two to
 * know when its step is over.
 */
export type VisionAsked = { message?: string; asked?: "started" | "nothing" | "upgrade"; settled?: Promise<void> };

/**
 * Ask for an index, which only a person pressing the control does (a Free
 * account may spend a trial credit on it). A file from This computer is indexed
 * in this tab and the rows stay here (`services/local-vision.ts`); any other
 * file is a server job. `message` says why nothing started; a 402 has none,
 * since components/upgrade-required-listener.tsx opens the prompt for it.
 */
export async function enqueueSourceVision(opts: {
	pipelineId?: string;
	folderId?: string;
	files: VisionEnqueueFile[];
	forceSegment?: boolean;
	captions?: "force";
	reindex?: boolean;
	/** Only find who is talking ("force": again, even when done). Never in a tab, so a local file gets nothing. */
	speakers?: "only" | "force";
}): Promise<VisionAsked> {
	if (!opts.files.length) return {};
	const local = opts.files.filter((f) => f.provider === LOCAL_PROVIDER);
	const cloud = opts.files.filter((f) => f.provider !== LOCAL_PROVIDER);
	// On a phone the vision models load only when its browser can hold them;
	// the control shows why when it cannot.
	const phoneRefused = local.length > 0 && !opts.speakers ? phoneRefusedMessage("vision-index") : null;
	const localOnPhone = phoneRefused !== null;
	let settled: Promise<void> | undefined;
	if (local.length && !opts.speakers && !localOnPhone) {
		settled = import("../services/local-vision")
			.then(async ({ indexLocalSourceVision }) => {
				for (const f of local) await indexLocalSourceVision(f.fileId, { reindex: opts.reindex === true }).catch(() => {});
			})
			.catch(() => {});
	}
	// What the server said, with the tab's own run beside it.
	const asked = async (): Promise<VisionAsked> => {
		if (phoneRefused && !cloud.length) return { message: phoneRefused };
		// A guest has no server job; the sign-up prompt comes from the control, not from here.
		if (!cloud.length || !getEditorHost().compute.cloud) return {};
		try {
			const res = await fetch("/api/source-vision/index", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					pipelineId: opts.pipelineId,
					folderId: opts.folderId,
					files: cloud,
					forceSegment: opts.forceSegment === true,
					...(opts.captions ? { captions: opts.captions } : {}),
					...(opts.reindex ? { reindex: true } : {}),
					...(opts.speakers ? { speakers: opts.speakers } : {}),
				}),
			});
			if (res.status === 402) return { asked: "upgrade" };
			const out = (await res.json().catch(() => ({}))) as { status?: string; reason?: string; error?: string };
			if (!res.ok) return { message: out.error || browserAiText("vision.notStarted") };
			if (out.status === "running") return { asked: "started" };
			if (out.status === "skipped") return { message: browserAiText("vision.nothingStarted"), asked: "nothing" };
			return { message: out.reason || out.error || browserAiText("vision.notStarted") };
		} catch {
			return { message: browserAiText("vision.notStartedConnection") };
		}
	};
	const out = await asked();
	return settled ? { ...out, settled } : out;
}

/**
 * The file "Find who is talking" is offered for, or undefined where it is not:
 * a file of this computer only inside the Claude artifact (from the sound
 * alone, in the tab), a library file only for an account (on a vision box).
 */
export function speakersFileFor(file: VisionEnqueueFile): VisionEnqueueFile | undefined {
	if (file.provider === LOCAL_PROVIDER) return isClaudeArtifact() ? file : undefined;
	return getEditorHost().libraries.account ? file : undefined;
}

export function useSourceVisionStatuses(
	files: Array<{ provider: string; fileId: string }>,
): {
	statuses: VisionFileStatus[];
	byKey: Map<string, VisionFileStatus>;
	needsWorker: boolean;
	refresh: () => void;
} {
	const [cloudStatuses, setCloudStatuses] = useState<VisionFileStatus[]>([]);
	const [localStatuses, setLocalStatuses] = useState<VisionFileStatus[]>([]);
	const [needsWorker, setNeedsWorker] = useState(false);
	const cloudFiles = useMemo(() => files.filter((f) => f.provider !== LOCAL_PROVIDER), [files]);
	const localKey = useMemo(
		() => files.filter((f) => f.provider === LOCAL_PROVIDER).map((f) => f.fileId).join(","),
		[files],
	);
	const key = useMemo(() => visionFileParam(cloudFiles), [cloudFiles]);

	const refresh = useCallback(() => {
		if (!key || !getEditorHost().libraries.account) {
			setCloudStatuses([]);
			setNeedsWorker(false);
			return;
		}
		void fetch(`/api/source-vision/status?files=${encodeURIComponent(key)}`, {
			credentials: "include",
		})
			.then((r) => r.json())
			.then((j) => {
				setCloudStatuses(Array.isArray(j.files) ? j.files : []);
				setNeedsWorker(j.needsWorker === true);
			})
			.catch(() => {
				/* ignore */
			});
	}, [key]);

	// Files on This computer: read the index kept in this browser, and again
	// whenever a local index finishes.
	useEffect(() => {
		if (!localKey) {
			setLocalStatuses([]);
			return;
		}
		const wanted = new Set(localKey.split(","));
		let cancelled = false;
		let unsubscribe: (() => void) | null = null;
		void import("../services/local-vision").then(({ listLocalVisionStatuses, subscribeLocalVision }) => {
			if (cancelled) return;
			const read = () => {
				void listLocalVisionStatuses().then((rows) => {
					if (!cancelled) setLocalStatuses(rows.filter((r) => wanted.has(r.fileId)));
				});
			};
			read();
			unsubscribe = subscribeLocalVision(read);
		});
		return () => {
			cancelled = true;
			unsubscribe?.();
		};
	}, [localKey]);

	const settled = useMemo(() => {
		if (!key) return true;
		const fileCount = key.split(",").filter(Boolean).length;
		return (
			cloudStatuses.length === fileCount &&
			cloudStatuses.every((s) => visionProgress(visionPasses(s)).phase !== "running")
		);
	}, [key, cloudStatuses]);

	useEffect(() => {
		refresh();
		if (!key || settled || !getEditorHost().libraries.account) return;
		const id = window.setInterval(refresh, 8000);
		return () => window.clearInterval(id);
	}, [key, refresh, settled]);

	const statuses = useMemo(() => [...cloudStatuses, ...localStatuses], [cloudStatuses, localStatuses]);
	const byKey = useMemo(
		() =>
			new Map(statuses.map((s) => [`${s.provider}::${s.fileId}`, s])),
		[statuses],
	);
	return { statuses, byKey, needsWorker, refresh };
}

export function clusterSortFiles<T>(
	items: T[],
	keyOf: (item: T) => { provider: string; fileId: string; name?: string } | null,
	statuses: VisionFileStatus[],
): T[] {
	return sortByVisionCluster(items, keyOf, statuses);
}
