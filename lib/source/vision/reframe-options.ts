/**
 * Ways to crop a video to another resolution, worked out from the saved boxes.
 * Any size to any size: the window is the largest of the target's shape that
 * fits the source. Pure and client-safe.
 */

import { extendPath, groupStills, type Still } from "./box-motion";
import type { DetailBox, DetailFace, DetailObject, DetailText } from "./details-shape";

export type ReframeSize = { width: number; height: number };

export const CUSTOM_PRESET = "custom";

/** The sizes the app's reframe renders (ASPECT_RATIO_PRESETS in auto-reframe-engine). */
export const REFRAME_PRESETS: Array<ReframeSize & { id: string; label: string }> = [
	{ id: "9:16", label: "9:16 Vertical", width: 1080, height: 1920 },
	{ id: "1:1", label: "1:1 Square", width: 1080, height: 1080 },
	{ id: "4:5", label: "4:5 Portrait", width: 1080, height: 1350 },
	{ id: "16:9", label: "16:9 Landscape", width: 1920, height: 1080 },
	{ id: "4:3", label: "4:3 Classic", width: 1440, height: 1080 },
	{ id: "21:9", label: "21:9 Cinematic", width: 2520, height: 1080 },
];

const MAX_SIDE = 7680;

/** A typed size, or null until both sides make a picture. */
export function parseCustomSize(width: string, height: string): ReframeSize | null {
	const w = Number(width);
	const h = Number(height);
	const ok = (n: number) => Number.isInteger(n) && n >= 16 && n <= MAX_SIDE;
	return ok(w) && ok(h) ? { width: w, height: h } : null;
}

export type ReframeState = {
	on: boolean;
	presetId: string;
	size: ReframeSize;
	choice: ReframeChoice | null;
};

export const DEFAULT_REFRAME: ReframeState = {
	on: false,
	presetId: REFRAME_PRESETS[0].id,
	size: { width: REFRAME_PRESETS[0].width, height: REFRAME_PRESETS[0].height },
	choice: null,
};

export type ReframeChoice = {
	id: string;
	label: string;
	/**
	 * auto: the window finds its own subject and moves with it
	 * (lib/source/vision/auto-subject.ts). follow: the window moves with the subject. hold: it stays. fit: nothing is
	 * cut. speaker: it cuts to whoever is talking (lib/source/vision/speaker-shots.ts),
	 * shows the whole picture when that person is only a thumbnail (a shared
	 * screen's corner tile), and goes where auto does when they have no face on screen.
	 */
	mode: "auto" | "follow" | "hold" | "fit" | "speaker";
	anchor: DetailBox;
	t0: number;
	pool: "faces" | "objects";
	objectLabel?: string;
	/** A face sits above the middle of the window, so the head is not centred on the chin. */
	face: boolean;
	/** Picked for the viewer, so it can change when better rows load. */
	auto?: boolean;
};

export type ReframeOption = {
	choice: ReframeChoice;
	crop: DetailBox;
	/** Share of the nearby stills that keep the subject in the window, 0 to 1. */
	held: number | null;
	/** Text lines at this moment the window cuts or loses. */
	textCut: number;
};

/** What Reframe does until someone picks: the window finds its subject and moves with it. */
export const AUTO_CHOICE: ReframeChoice = {
	id: "auto",
	label: "Follow the subject automatically",
	mode: "auto",
	anchor: { x: 0, y: 0, width: 0, height: 0 },
	t0: 0,
	pool: "faces",
	face: true,
};

export function centreChoice(frame: ReframeSize): ReframeChoice {
	return { id: "center", label: "Hold the centre", mode: "hold", anchor: { x: frame.width / 2, y: frame.height / 2, width: 0, height: 0 }, t0: 0, pool: "faces", face: false };
}

export function fitChoice(frame: ReframeSize): ReframeChoice {
	return { id: "fit", label: "Fit the whole picture, with bars", mode: "fit", anchor: wholeFrame(frame), t0: 0, pool: "faces", face: false };
}

export function speakerChoice(frame: ReframeSize): ReframeChoice {
	return { id: "speaker", label: "Follow whoever is talking", mode: "speaker", anchor: wholeFrame(frame), t0: 0, pool: "faces", face: true };
}

/** The largest window of the target's shape inside the frame. */
export function cropWindow(frame: ReframeSize, target: ReframeSize): ReframeSize {
	const ratio = target.width / target.height;
	const tall = frame.width / ratio;
	return tall <= frame.height ? { width: frame.width, height: tall } : { width: frame.height * ratio, height: frame.height };
}

/** The target has the source's shape, so there is nothing to cut. */
export function sameShape(frame: ReframeSize, target: ReframeSize): boolean {
	const win = cropWindow(frame, target);
	return win.width >= frame.width * 0.99 && win.height >= frame.height * 0.99;
}

const FACE_ROW = 0.38;

/** The window placed on a box and kept inside the frame. */
export function cropAround(box: DetailBox, frame: ReframeSize, target: ReframeSize, face: boolean): DetailBox {
	const win = cropWindow(frame, target);
	const cx = box.x + box.width / 2;
	const cy = box.y + box.height / 2;
	const x = Math.min(Math.max(0, cx - win.width / 2), frame.width - win.width);
	const y = Math.min(Math.max(0, cy - win.height * (face ? FACE_ROW : 0.5)), frame.height - win.height);
	return { x, y, width: win.width, height: win.height };
}

export function wholeFrame(frame: ReframeSize): DetailBox {
	return { x: 0, y: 0, width: frame.width, height: frame.height };
}

function unionBox(boxes: readonly DetailBox[]): DetailBox {
	const x = Math.min(...boxes.map((b) => b.x));
	const y = Math.min(...boxes.map((b) => b.y));
	return {
		x,
		y,
		width: Math.max(...boxes.map((b) => b.x + b.width)) - x,
		height: Math.max(...boxes.map((b) => b.y + b.height)) - y,
	};
}

function inside(box: DetailBox, crop: DetailBox): boolean {
	return (
		box.x >= crop.x - 1 &&
		box.y >= crop.y - 1 &&
		box.x + box.width <= crop.x + crop.width + 1 &&
		box.y + box.height <= crop.y + crop.height + 1
	);
}

function centerInside(box: DetailBox, crop: DetailBox): boolean {
	const cx = box.x + box.width / 2;
	const cy = box.y + box.height / 2;
	return cx >= crop.x && cx <= crop.x + crop.width && cy >= crop.y && cy <= crop.y + crop.height;
}

function sideName(index: number, count: number): string {
	if (count === 1) return "the person";
	if (count === 2) return index === 0 ? "the person on the left" : "the person on the right";
	if (index === 0) return "the person on the left";
	if (index === count - 1) return "the person on the right";
	return count === 3 ? "the person in the middle" : `person ${index + 1} from the left`;
}

export type ReframeInput = {
	frame: ReframeSize;
	target: ReframeSize;
	t: number;
	faces: readonly DetailFace[];
	objects: readonly DetailObject[];
	text: readonly DetailText[];
	/** The rows around this moment, to say how long a choice holds. */
	nearFaces: readonly DetailFace[];
	nearObjects: readonly DetailObject[];
	/**
	 * Set when the file knows who is talking: the face the cut frames at this
	 * moment, or null when the voice has no face here. `whole`: the voice is a
	 * thumbnail beside a shared screen, so the whole picture shows.
	 */
	talking?: { face: DetailBox | null; whole?: boolean };
	/** The subject the automatic window is on at this moment, or null when nothing was found. */
	auto?: { box: DetailBox; face: boolean } | null;
};

/** Choices for one moment, the likeliest first. */
export function reframeOptions(input: ReframeInput): { options: ReframeOption[]; facesTooWide: boolean } {
	const { frame, target, t } = input;
	const boxedText = input.text.filter((line) => line.box);
	const faces = input.faces.flatMap((f) => (f.box ? [f.box] : [])).sort((a, b) => a.x - b.x);
	const faceStills = groupStills(input.nearFaces);
	const textCutBy = (crop: DetailBox) => boxedText.filter((line) => line.box && !inside(line.box, crop)).length;
	const heldBy = (crop: DetailBox) =>
		faceStills.length === 0
			? null
			: faceStills.filter((still) => still.rows.some((row) => centerInside(row.box, crop))).length / faceStills.length;
	const followed = <T extends { tSec: number; box?: DetailBox | null }>(anchor: DetailBox, stills: ReadonlyArray<Still<T>>) => {
		if (stills.length === 0) return null;
		const reached = new Set(extendPath([{ t, box: anchor }], stills).map((point) => point.t));
		return stills.filter((still) => reached.has(still.t)).length / stills.length;
	};

	const options: ReframeOption[] = [];
	const fit: ReframeOption = {
		choice: { id: "fit", label: "Fit the whole picture, with bars", mode: "fit", anchor: wholeFrame(frame), t0: t, pool: "faces", face: false },
		crop: wholeFrame(frame),
		held: null,
		textCut: 0,
	};
	if (sameShape(frame, target)) {
		return {
			options: [{ ...fit, choice: { ...fit.choice, id: "same", label: "Keep the whole picture, this is the same shape" } }],
			facesTooWide: false,
		};
	}

	if (input.auto !== undefined) {
		const centre = { x: frame.width / 2, y: frame.height / 2, width: 0, height: 0 };
		const crop = cropAround(input.auto?.box ?? centre, frame, target, input.auto?.face ?? false);
		options.push({ choice: AUTO_CHOICE, crop, held: null, textCut: textCutBy(crop) });
	}

	if (input.talking) {
		// A thumbnail speaker shows the whole picture. With no face for the voice
		// at all, the window goes where the automatic one does.
		const centre = { x: frame.width / 2, y: frame.height / 2, width: 0, height: 0 };
		const whole = !input.talking.face && input.talking.whole === true;
		const crop = input.talking.face
			? cropAround(input.talking.face, frame, target, true)
			: whole
				? wholeFrame(frame)
				: cropAround(input.auto?.box ?? centre, frame, target, input.auto?.face ?? false);
		options.push({
			choice: {
				id: "speaker",
				label: "Follow whoever is talking",
				mode: "speaker",
				anchor: input.talking.face ?? wholeFrame(frame),
				t0: t,
				pool: "faces",
				face: true,
			},
			crop,
			held: null,
			textCut: whole ? 0 : textCutBy(crop),
		});
	}

	faces.slice(0, 4).forEach((box, i) => {
		const crop = cropAround(box, frame, target, true);
		options.push({
			choice: { id: `face-${i}`, label: `Follow ${sideName(i, faces.length)}`, mode: "follow", anchor: box, t0: t, pool: "faces", face: true },
			crop,
			held: followed(box, faceStills),
			textCut: textCutBy(crop),
		});
	});

	const win = cropWindow(frame, target);
	let facesTooWide = false;
	if (faces.length >= 2) {
		const all = unionBox(faces);
		if (all.width <= win.width && all.height <= win.height) {
			const crop = cropAround(all, frame, target, true);
			options.push({
				choice: { id: "all-faces", label: `Keep all ${faces.length} people`, mode: "hold", anchor: all, t0: t, pool: "faces", face: true },
				crop,
				held: heldBy(crop),
				textCut: textCutBy(crop),
			});
		} else {
			facesTooWide = true;
		}
	}

	const seenLabels = new Set<string>();
	for (const object of [...input.objects].sort((a, b) => b.score - a.score)) {
		if (!object.box || seenLabels.has(object.label)) continue;
		// A person with a face is already offered, and more closely.
		if (object.label === "person" && faces.length > 0) continue;
		seenLabels.add(object.label);
		if (seenLabels.size > 3) break;
		const crop = cropAround(object.box, frame, target, false);
		const stills = groupStills(input.nearObjects.filter((row) => row.label === object.label));
		options.push({
			choice: {
				id: `object-${object.label}`,
				label: `Follow the ${object.label}`,
				mode: "follow",
				anchor: object.box,
				t0: t,
				pool: "objects",
				objectLabel: object.label,
				face: false,
			},
			crop,
			held: followed(object.box, stills),
			textCut: textCutBy(crop),
		});
	}

	const centerBox = { x: frame.width / 2, y: frame.height / 2, width: 0, height: 0 };
	const centerCrop = cropAround(centerBox, frame, target, false);
	options.push({
		choice: { id: "center", label: "Hold the centre", mode: "hold", anchor: centerBox, t0: t, pool: "faces", face: false },
		crop: centerCrop,
		held: heldBy(centerCrop),
		textCut: textCutBy(centerCrop),
	});
	options.push(fit);
	return { options, facesTooWide };
}

/** How much picture the output gets from the source, for the line above the choices. */
export function reframeScale(frame: ReframeSize, source: ReframeSize, target: ReframeSize): { crop: ReframeSize; upscale: number } {
	const win = cropWindow(frame, target);
	const toSource = source.width > 0 ? source.width / frame.width : 1;
	const crop = { width: Math.round(win.width * toSource), height: Math.round(win.height * toSource) };
	return { crop, upscale: target.width / Math.max(1, crop.width) };
}

/** The share of the output a fit leaves as bars. */
export function fitBars(frame: ReframeSize, target: ReframeSize): { side: "top and bottom" | "left and right"; share: number } {
	const frameRatio = frame.width / frame.height;
	const targetRatio = target.width / target.height;
	return frameRatio > targetRatio
		? { side: "top and bottom", share: 1 - targetRatio / frameRatio }
		: { side: "left and right", share: 1 - frameRatio / targetRatio };
}
