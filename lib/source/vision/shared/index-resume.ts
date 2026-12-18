/**
 * A file's index picked up inside the file by a tab, the way a box does it
 * (workers/ai-image-video/src/vision-index.mjs indexResumeFor, stillsLeft;
 * workers/ai-image-video/src/segment-embed.mjs resumeWindowList). The saved state is
 * what lib/source/vision/saved-resume.ts reads back: the shape of a box's
 * `args.resume`. Pure: no DOM, no fetch.
 */

/** `args.resume`, as far as a tab reads it (lib/fleet/vision-replica.ts VisionResume). */
export interface TabIndexResume {
	files?: Array<{ provider: string; fileId: string }>;
	windows?: Record<string, number[]>;
	stills?: Record<string, number>;
	text?: Record<string, number>;
	counts?: Record<string, Record<string, number>>;
}

export interface IndexCounts {
	faces: number;
	appearance: number;
	objects: number;
	text: number;
}

/** How far a file's saved index rows go, sent with each chunk. */
export interface IndexReach {
	/** The last still whose faces, appearance and objects are saved, in seconds. */
	stills: number | null;
	/** The last still whose on-screen text is saved; the read starts again after it. */
	text: number | null;
	counts: IndexCounts;
	/** The file is finished; the job may not be. */
	complete?: boolean;
}

export interface FileIndexResume {
	stills: number | null;
	text: number | null;
	/** An earlier run saved something of this file. */
	active: boolean;
	counts: IndexCounts;
}

const fileKey = (file: { provider?: unknown; fileId?: unknown }) =>
	`${String(file?.provider ?? "").trim()}::${String(file?.fileId ?? "").trim()}`;

/** Where an earlier run got to on this file. */
export function fileIndexResume(resume: TabIndexResume | null | undefined, file: { provider: string; fileId: string }): FileIndexResume {
	const key = fileKey(file);
	const read = (map?: Record<string, number>) => {
		const n = map && typeof map === "object" ? map[key] : null;
		return typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
	};
	const stills = read(resume?.stills);
	const text = read(resume?.text);
	const counts: IndexCounts = { faces: 0, appearance: 0, objects: 0, text: 0 };
	const saved = resume?.counts?.[key];
	if (saved && typeof saved === "object") {
		for (const name of Object.keys(counts) as Array<keyof IndexCounts>) {
			const n = saved[name];
			if (typeof n === "number" && Number.isFinite(n) && n >= 0) counts[name] = n;
		}
	}
	return { stills, text, active: stills !== null || text !== null, counts };
}

/**
 * The stills a run takes, in order. A still the earlier run saved is left
 * out, unless its text was not saved yet (text is saved up to the last span
 * that had ended): that one is read for text only.
 */
export function planIndexStills(times: number[], from: FileIndexResume): Array<{ t: number; textOnly: boolean }> {
	if (!from.active) return times.map((t) => ({ t, textOnly: false }));
	const stills = from.stills ?? -1;
	const text = from.text ?? -1;
	const plan: Array<{ t: number; textOnly: boolean }> = [];
	for (const t of times) {
		if (t > stills) plan.push({ t, textOnly: false });
		else if (t > text) plan.push({ t, textOnly: true });
	}
	return plan;
}

/** The window starts an earlier run saved for this file, to two decimals as windows are cut. */
export function savedWindowStarts(resume: TabIndexResume | null | undefined, file: { provider: string; fileId: string }): Set<number> {
	const list = resume?.windows?.[fileKey(file)];
	if (!Array.isArray(list)) return new Set();
	return new Set(list.filter((n) => typeof n === "number" && Number.isFinite(n)).map((n) => Number(n.toFixed(2))));
}
