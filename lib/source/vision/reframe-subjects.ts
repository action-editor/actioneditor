/**
 * Who is talking during one clip, in the shape the reframe engine takes
 * (packages/actioneditor-core/src/ai/reframe-shots.ts SubjectHint), so a
 * generated video is framed on whoever is talking, the way the source
 * previewer's "Follow whoever is talking" is (speaker-shots.ts).
 *
 * It reads what is already saved: the vision index's faces and the who-is-
 * talking pass's turns. Nothing is analysed here; a file without both gives
 * undefined and the engine frames each shot from the faces it finds itself.
 */

import type { SubjectHint } from "@actioneditor/core/ai/reframe-shots";
import { groupStills } from "./box-motion";
import type { DetailBox, VisionDetailRows, VisionOverview } from "./details-shape";
import { buildShots, canFollowTalking, cutAt, speakerCuts, speakerFace, speakerIsThumbnail } from "./speaker-shots";

/** Read this far past each end of the clip, so the voice and the still in force at its first frame are there. */
const EDGE_SEC = 6;

/**
 * The hints for a clip window from a page of index rows. `frame` is the size
 * the face boxes were read at (null: the video's own pixels). Empty when the
 * file does not know who is talking.
 */
export function talkingHints(
	rows: Pick<VisionDetailRows, "faces" | "turns">,
	frame: { width: number; height: number } | null,
	opts: { startSec: number; endSec: number; videoWidth: number; videoHeight: number },
): SubjectHint[] {
	if (!canFollowTalking(rows.turns, rows.faces)) return [];
	const frameWidth = frame?.width && frame.width > 0 ? frame.width : opts.videoWidth;
	const frameHeight = frame?.height && frame.height > 0 ? frame.height : opts.videoHeight;
	if (!(frameWidth > 0) || !(frameHeight > 0)) return [];
	const sx = opts.videoWidth / frameWidth;
	const sy = opts.videoHeight / frameHeight;
	const scaled = (box: DetailBox | null) =>
		box ? { x: box.x * sx, y: box.y * sy, width: box.width * sx, height: box.height * sy } : null;

	const stills = groupStills(rows.faces);
	const cuts = speakerCuts(buildShots(rows.turns ?? []), stills, frameWidth);
	if (!cuts.length) return [];

	const hints: SubjectHint[] = [];
	const first = cutAt(cuts, opts.startSec);
	if (first) hints.push({ time: 0, box: scaled(first.box), ...(first.whole ? { whole: true } : {}) });
	for (const cut of cuts) {
		if (cut.start <= opts.startSec || cut.start >= opts.endSec) continue;
		hints.push({
			time: cut.start - opts.startSec,
			box: scaled(cut.box),
			...(cut.whole ? { whole: true } : {}),
			cut: true,
		});
	}
	// Each still of the index inside the clip says where the talking face is then,
	// so a shot the camera cut to has its own word on who to frame.
	for (const still of stills) {
		if (still.t <= opts.startSec || still.t >= opts.endSec) continue;
		const cut = cutAt(cuts, still.t);
		if (!cut || cut.voice == null) continue;
		const box = speakerFace(still.rows, cut.voice, frameWidth);
		const whole = !box && speakerIsThumbnail(still.rows, cut.voice, frameWidth);
		if (!box && !whole) continue;
		hints.push({ time: still.t - opts.startSec, box: scaled(box), ...(whole ? { whole: true } : {}) });
	}
	return hints.sort((a, b) => a.time - b.time);
}

/**
 * The hints for a clip. Undefined when the file is not indexed, has no
 * who-is-talking pass, or the read fails: the caller then frames from the
 * faces it finds.
 */
export async function fetchTalkingSubjectsForClip(opts: {
	provider?: string;
	fileId?: string;
	startSec: number;
	endSec: number;
	videoWidth: number;
	videoHeight: number;
}): Promise<SubjectHint[] | undefined> {
	if (!opts.provider || !opts.fileId) return undefined;
	const from = Math.max(0, opts.startSec - EDGE_SEC);
	const to = opts.endSec + EDGE_SEC;
	try {
		// A file from This computer: its index is in this browser.
		if (opts.provider === "Local") {
			const { localVisionSource } = await import("@/packages/actioneditor-editor/services/local-vision");
			const source = await localVisionSource(opts.fileId);
			if (!source) return undefined;
			const { buildVisionOverview } = await import("./details-shape");
			const hints = talkingHints(source, buildVisionOverview(source).frame, opts);
			return hints.length ? hints : undefined;
		}
		const base = new URLSearchParams({ provider: opts.provider, fileId: opts.fileId });
		const page = new URLSearchParams(base);
		page.set("from", String(from));
		page.set("to", String(to));
		const [overviewRes, rowsRes] = await Promise.all([
			fetch(`/api/source-vision/details?${base}`, { credentials: "include" }),
			fetch(`/api/source-vision/details?${page}`, { credentials: "include" }),
		]);
		if (!overviewRes.ok || !rowsRes.ok) return undefined;
		const overview = ((await overviewRes.json()) as { overview?: VisionOverview }).overview;
		const rows = ((await rowsRes.json()) as { rows?: VisionDetailRows }).rows;
		if (!rows) return undefined;
		const hints = talkingHints(rows, overview?.frame ?? null, opts);
		return hints.length ? hints : undefined;
	} catch {
		return undefined;
	}
}
