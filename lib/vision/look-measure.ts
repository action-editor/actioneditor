/**
 * Pure look measurement: pose class, relative build, color words, CLIP margin,
 * and which earlier photo a new edit should start from.
 */

export const LOOK_POSE_CLASSES = ["standing", "sitting", "lying", "crouching"] as const;
export type LookPoseClass = (typeof LOOK_POSE_CLASSES)[number];

export type LookPoint = { x: number; y: number; visibility?: number };

/** MediaPipe Pose Landmarker indices used for class and width. */
export const LOOK_LANDMARK = {
	leftEye: 2,
	rightEye: 5,
	leftEar: 7,
	rightEar: 8,
	leftShoulder: 11,
	rightShoulder: 12,
	leftHip: 23,
	rightHip: 24,
	leftKnee: 25,
	rightKnee: 26,
	leftAnkle: 27,
	rightAnkle: 28,
} as const;

const VISIBLE = 0.5;

export const LOOK_COLOR_WORDS = [
	"black",
	"white",
	"gray",
	"red",
	"orange",
	"yellow",
	"green",
	"blue",
	"purple",
	"pink",
	"brown",
	"beige",
	"navy",
] as const;

const COLOR_RGB: Record<(typeof LOOK_COLOR_WORDS)[number], [number, number, number]> = {
	black: [20, 20, 20],
	white: [245, 245, 245],
	gray: [140, 140, 140],
	red: [190, 40, 40],
	orange: [220, 120, 30],
	yellow: [230, 200, 40],
	green: [40, 140, 60],
	blue: [40, 90, 190],
	purple: [120, 50, 160],
	pink: [220, 120, 160],
	brown: [120, 70, 40],
	beige: [210, 190, 160],
	navy: [20, 40, 90],
};

export const LOOK_TOPS = ["t-shirt", "shirt", "hoodie", "jacket", "coat", "dress", "sweater", "tank-top", "blouse"];
export const LOOK_BOTTOMS = ["jeans", "pants", "shorts", "skirt", "leggings", "sweatpants"];
export const LOOK_ACTIVITIES = ["cooking", "eating", "working", "exercising", "reading", "shopping", "talking", "resting"];
export const LOOK_PLACES = ["kitchen", "bedroom", "living room", "office", "gym", "street", "park", "beach", "cafe", "studio"];

/** Winner must beat the runner-up by this much or the label is dropped. */
export const CLIP_SCORE_MARGIN = 0.04;

export type LookEdgeTouch = {
	left: boolean;
	right: boolean;
	top: boolean;
	bottom: boolean;
};

function visible(point: LookPoint | undefined): point is LookPoint {
	if (!point) return false;
	if (typeof point.visibility === "number" && point.visibility < VISIBLE) return false;
	return Number.isFinite(point.x) && Number.isFinite(point.y);
}

function dist(a: LookPoint, b: LookPoint): number {
	const dx = a.x - b.x;
	const dy = a.y - b.y;
	return Math.hypot(dx, dy);
}

function mid(a: LookPoint, b: LookPoint): LookPoint {
	return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
}

function at(points: readonly LookPoint[], index: number): LookPoint | undefined {
	return points[index];
}

/** Standing, sitting, lying, or crouching. A single frame is never "walking". */
export function poseClassFromLandmarks(points: readonly LookPoint[]): LookPoseClass | null {
	const leftShoulder = at(points, LOOK_LANDMARK.leftShoulder);
	const rightShoulder = at(points, LOOK_LANDMARK.rightShoulder);
	const leftHip = at(points, LOOK_LANDMARK.leftHip);
	const rightHip = at(points, LOOK_LANDMARK.rightHip);
	if (!visible(leftShoulder) || !visible(rightShoulder) || !visible(leftHip) || !visible(rightHip)) {
		return null;
	}
	const shoulder = mid(leftShoulder, rightShoulder);
	const hip = mid(leftHip, rightHip);
	const torsoDx = Math.abs(shoulder.x - hip.x);
	const torsoDy = Math.abs(shoulder.y - hip.y);
	if (torsoDx > torsoDy * 1.15) return "lying";

	const leftKnee = at(points, LOOK_LANDMARK.leftKnee);
	const rightKnee = at(points, LOOK_LANDMARK.rightKnee);
	const leftAnkle = at(points, LOOK_LANDMARK.leftAnkle);
	const rightAnkle = at(points, LOOK_LANDMARK.rightAnkle);
	const knee =
		visible(leftKnee) && visible(rightKnee)
			? mid(leftKnee, rightKnee)
			: visible(leftKnee)
				? leftKnee
				: visible(rightKnee)
					? rightKnee
					: null;
	const ankle =
		visible(leftAnkle) && visible(rightAnkle)
			? mid(leftAnkle, rightAnkle)
			: visible(leftAnkle)
				? leftAnkle
				: visible(rightAnkle)
					? rightAnkle
					: null;

	if (knee && ankle) {
		const hipToAnkle = Math.abs(ankle.y - hip.y);
		const shoulderToHip = Math.max(torsoDy, 0.01);
		if (hipToAnkle < shoulderToHip * 0.85 && knee.y > hip.y + 0.04) return "crouching";
	}
	if (knee) {
		const hipToKnee = Math.abs(knee.y - hip.y);
		if (hipToKnee < torsoDy * 0.55) return "sitting";
	}
	return "standing";
}

function headWidth(points: readonly LookPoint[]): number | null {
	const leftEar = at(points, LOOK_LANDMARK.leftEar);
	const rightEar = at(points, LOOK_LANDMARK.rightEar);
	if (visible(leftEar) && visible(rightEar)) {
		const width = dist(leftEar, rightEar);
		return width > 0.01 ? width : null;
	}
	const leftEye = at(points, LOOK_LANDMARK.leftEye);
	const rightEye = at(points, LOOK_LANDMARK.rightEye);
	if (visible(leftEye) && visible(rightEye)) {
		const width = dist(leftEye, rightEye) * 2.4;
		return width > 0.01 ? width : null;
	}
	return null;
}

/**
 * Hip width divided by head width. Null when the body is side-on, both
 * shoulders are missing, the mask touches three frame edges, or the head
 * cannot be measured. Lying and sitting still return a ratio.
 */
export function buildRatioFromLandmarks(
	points: readonly LookPoint[],
	edges?: LookEdgeTouch,
): number | null {
	if (edges) {
		const touches = [edges.left, edges.right, edges.top, edges.bottom].filter(Boolean).length;
		if (touches >= 3) return null;
	}
	const leftShoulder = at(points, LOOK_LANDMARK.leftShoulder);
	const rightShoulder = at(points, LOOK_LANDMARK.rightShoulder);
	if (!visible(leftShoulder) || !visible(rightShoulder)) return null;
	const leftHip = at(points, LOOK_LANDMARK.leftHip);
	const rightHip = at(points, LOOK_LANDMARK.rightHip);
	if (!visible(leftHip) || !visible(rightHip)) return null;
	const hips = dist(leftHip, rightHip);
	const head = headWidth(points);
	if (!head) return null;
	const shoulders = dist(leftShoulder, rightShoulder);
	if (shoulders < head * 0.55) return null;
	if (hips <= 0) return null;
	return hips / head;
}

export function snapColorWord(r: number, g: number, b: number): string {
	let best: string = LOOK_COLOR_WORDS[0];
	let bestDist = Number.POSITIVE_INFINITY;
	for (const word of LOOK_COLOR_WORDS) {
		const [cr, cg, cb] = COLOR_RGB[word];
		const d = (r - cr) ** 2 + (g - cg) ** 2 + (b - cb) ** 2;
		if (d < bestDist) {
			bestDist = d;
			best = word;
		}
	}
	return best;
}

export function pickClipLabel(
	scores: ReadonlyArray<{ label: string; score: number }>,
	margin = CLIP_SCORE_MARGIN,
): string | null {
	const ranked = [...scores].filter((row) => Number.isFinite(row.score)).sort((a, b) => b.score - a.score);
	const winner = ranked[0];
	if (!winner) return null;
	const runner = ranked[1];
	if (runner && winner.score - runner.score < margin) return null;
	return winner.label;
}

export function oneDecimalBuild(n: number): number {
	return Math.max(0, Math.min(100, Math.round(n * 10) / 10));
}

export type BuildScoreRow = {
	buildRatio?: number;
	action?: string;
	duplicateOf?: string;
	origin?: string;
	looksSkipped?: string;
};

/** Pose used to group a still. Measured class wins; otherwise the stored action. */
export function rankPoseKey(row: BuildScoreRow, measured?: LookPoseClass | null): string | undefined {
	if (measured && (LOOK_POSE_CLASSES as readonly string[]).includes(measured)) return measured;
	const action = row.action?.trim().toLowerCase();
	if (!action) return undefined;
	return action;
}

/**
 * One measured still of a pose is 50. Two or more are a 0–100 min-max of
 * buildRatio inside that pose only. Generated stills are not ranked.
 */
export function scorePoseBuilds<T extends BuildScoreRow>(
	rows: readonly T[],
	poseOf: (row: T) => string | undefined,
): Array<T & { build?: number }> {
	const groups = new Map<string, number[]>();
	for (let i = 0; i < rows.length; i++) {
		const row = rows[i];
		if (!row || row.duplicateOf || row.origin === "generated" || row.looksSkipped) continue;
		if (typeof row.buildRatio !== "number" || !Number.isFinite(row.buildRatio)) continue;
		const pose = poseOf(row);
		if (!pose) continue;
		const list = groups.get(pose) ?? [];
		list.push(i);
		groups.set(pose, list);
	}
	const builds = new Map<number, number>();
	for (const indexes of groups.values()) {
		if (indexes.length === 1) {
			builds.set(indexes[0], 50);
			continue;
		}
		let min = Number.POSITIVE_INFINITY;
		let max = Number.NEGATIVE_INFINITY;
		for (const index of indexes) {
			const ratio = rows[index]?.buildRatio ?? 0;
			min = Math.min(min, ratio);
			max = Math.max(max, ratio);
		}
		for (const index of indexes) {
			const ratio = rows[index]?.buildRatio ?? min;
			const score = max === min ? 50 : ((ratio - min) / (max - min)) * 100;
			builds.set(index, oneDecimalBuild(score));
		}
	}
	return rows.map((row, index) => {
		if (!builds.has(index)) return row;
		return { ...row, build: builds.get(index) };
	});
}

export type WeightTrend = "maintain" | "gain" | "lose";

export type WeightCandidate = BuildScoreRow & {
	url: string;
	build?: number;
	pinned?: boolean;
};

/** Next still of the same pose. A missing neighbor keeps the nearest score. */
export function pickWeightStill(
	rows: readonly WeightCandidate[],
	pose: string,
	yesterdayBuild: number | undefined,
	trend: WeightTrend,
): WeightCandidate | null {
	const pool = rows.filter(
		(row) =>
			row.url.startsWith("http") &&
			!row.duplicateOf &&
			!row.looksSkipped &&
			row.origin !== "generated" &&
			rankPoseKey(row) === pose &&
			typeof row.build === "number",
	);
	if (pool.length === 0) return null;
	const sorted = [...pool].sort((a, b) => (a.build ?? 0) - (b.build ?? 0));
	if (yesterdayBuild === undefined || !Number.isFinite(yesterdayBuild)) return sorted[Math.floor(sorted.length / 2)] ?? null;
	const nearest = [...sorted].sort(
		(a, b) => Math.abs((a.build ?? 0) - yesterdayBuild) - Math.abs((b.build ?? 0) - yesterdayBuild),
	)[0];
	if (trend === "gain") {
		const heavier = sorted.find((row) => (row.build ?? 0) > yesterdayBuild);
		return heavier ?? nearest ?? null;
	}
	if (trend === "lose") {
		const thinner = [...sorted].reverse().find((row) => (row.build ?? 0) < yesterdayBuild);
		return thinner ?? nearest ?? null;
	}
	return nearest ?? null;
}

export type LineageStill = {
	url: string;
	origin?: "upload" | "library" | "generated";
	editCount?: number;
	editedFrom?: string[];
};

const EDIT_LIMIT = 2;

/** Photo a new edit should start from. A twice-edited still walks back to the upload. */
export function editSourceStill(
	startUrl: string,
	byUrl: ReadonlyMap<string, LineageStill>,
): LineageStill | null {
	const start = byUrl.get(startUrl);
	if (!start) return null;
	if ((start.editCount ?? 0) < EDIT_LIMIT) return start;
	const seen = new Set<string>();
	const queue = [start];
	const candidates: LineageStill[] = [];
	while (queue.length) {
		const current = queue.shift();
		if (!current || seen.has(current.url)) continue;
		seen.add(current.url);
		if ((current.editCount ?? 0) < EDIT_LIMIT) candidates.push(current);
		for (const url of current.editedFrom ?? []) {
			const parent = byUrl.get(url);
			if (parent) queue.push(parent);
		}
	}
	const upload = candidates.find((row) => row.origin === "upload" || row.origin === "library");
	return upload ?? candidates.sort((a, b) => (a.editCount ?? 0) - (b.editCount ?? 0))[0] ?? null;
}

export function nextEditCount(parent: LineageStill | null | undefined): number {
	return (parent?.editCount ?? 0) + 1;
}

export type InspectTarget = { kind: "photo" | "clip"; url: string; id?: string };

/** Unfinished photos first, then clips, skipping duplicates and refusals. */
export function nextInspectTargets(
	photos: ReadonlyArray<{ url: string; duplicateOf?: string; inspectedAt?: string; buildRatio?: number; looksSkipped?: string }>,
	clips: ReadonlyArray<{ id: string; url: string; look?: { inspectedAt?: string; buildRatio?: number; looksSkipped?: string } | null }>,
	limit: number,
): InspectTarget[] {
	const cap = limit === 100 ? 100 : 50;
	const out: InspectTarget[] = [];
	for (const photo of photos) {
		if (out.length >= cap) break;
		if (!photo.url.startsWith("http")) continue;
		if (photo.duplicateOf) continue;
		if (photo.looksSkipped) continue;
		if (photo.inspectedAt && typeof photo.buildRatio === "number") continue;
		out.push({ kind: "photo", url: photo.url });
	}
	for (const clip of clips) {
		if (out.length >= cap) break;
		if (!clip.url.startsWith("http")) continue;
		const look = clip.look;
		if (look?.looksSkipped) continue;
		if (look?.inspectedAt && typeof look.buildRatio === "number") continue;
		out.push({ kind: "clip", url: clip.url, id: clip.id });
	}
	return out;
}

/** Frame times to try, as fractions of duration. */
export const CLIP_FRAME_FRACTIONS = [0.5, 0.25, 0.75] as const;
