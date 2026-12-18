/**
 * camera-move.ts — is a motion prompt only a camera move, and which one?
 *
 * A pan, tilt or zoom over a still needs no model at all: the
 * geometric path (pipeline/motion-warp.ts) slides and scales the picture
 * smoothly and at once. This decides, from the prompt alone, whether that is
 * all the prompt asks for.
 *
 * Deliberately narrow. Every word must be camera vocabulary: a move, a
 * direction, a speed, or a filler word such as "the camera". A prompt that asks
 * the scene itself to change ("the cyclist rides away", "pan right as the sun
 * sets"), names what to frame ("zoom in on the bicycle"), or uses any word or
 * language this does not know returns null, and the caller keeps the path it
 * had before.
 *
 * Pure: no DOM and no model, so it is tested in Node.
 */

export type CameraSpeed = "slow" | "normal" | "fast";

export interface CameraMove {
	/** +1: the view moves right (pan or truck right; the picture slides left). -1: left. */
	x: -1 | 0 | 1;
	/** +1: the view moves up (tilt up; the picture slides down). -1: down. */
	y: -1 | 0 | 1;
	/** +1: in (zoom in, push in, dolly in, Ken Burns). -1: out (zoom out, pull back, dolly out). */
	zoom: -1 | 0 | 1;
	speed: CameraSpeed;
	/** Plain words for a label, e.g. "slow pan right + zoom in". */
	label: string;
}

type Dir = "left" | "right" | "up" | "down" | "in" | "out";
type Axis = "x" | "y" | "zoom";

/** Each move, the directions it takes, and what it does without one (no default: it needs one). */
const MOVES: Record<string, { dirs: readonly Dir[]; default?: Partial<Record<Axis, -1 | 1>> }> = {
	pan: { dirs: ["left", "right", "up", "down"], default: { x: 1 } },
	tilt: { dirs: ["up", "down"] },
	zoom: { dirs: ["in", "out"], default: { zoom: 1 } },
	push: { dirs: ["in"], default: { zoom: 1 } },
	pull: { dirs: ["out"], default: { zoom: -1 } },
	dolly: { dirs: ["in", "out", "left", "right"] },
	truck: { dirs: ["left", "right"] },
	drift: { dirs: ["left", "right", "up", "down"] },
	// Only beside the word "camera" (checked below): "moves left" alone could be anything moving.
	move: { dirs: ["left", "right", "up", "down", "in", "out"] },
	kenburns: { dirs: ["left", "right", "up", "down"], default: { zoom: 1, x: 1 } },
};

const MOVE_WORDS: Record<string, string> = { kenburns: "kenburns" };
for (const [move, forms] of Object.entries({
	pan: ["pan", "pans", "panning", "panned"],
	tilt: ["tilt", "tilts", "tilting", "tilted"],
	zoom: ["zoom", "zooms", "zooming", "zoomed"],
	push: ["push", "pushes", "pushing", "pushed"],
	pull: ["pull", "pulls", "pulling", "pulled"],
	dolly: ["dolly", "dollies", "dollying", "dollied"],
	truck: ["truck", "trucks", "trucking", "trucked"],
	drift: ["drift", "drifts", "drifting", "drifted"],
	move: ["move", "moves", "moving", "moved"],
})) {
	for (const form of forms) MOVE_WORDS[form] = move;
}

const DIRECTION_WORDS: Record<string, Dir> = {
	left: "left",
	leftward: "left",
	leftwards: "left",
	right: "right",
	rightward: "right",
	rightwards: "right",
	up: "up",
	upward: "up",
	upwards: "up",
	top: "up",
	down: "down",
	downward: "down",
	downwards: "down",
	bottom: "down",
	in: "in",
	inward: "in",
	inwards: "in",
	closer: "in",
	forward: "in",
	forwards: "in",
	out: "out",
	outward: "out",
	outwards: "out",
	back: "out",
	backward: "out",
	backwards: "out",
	away: "out",
};

const OPPOSITE: Record<Dir, Dir> = { left: "right", right: "left", up: "down", down: "up", in: "out", out: "in" };

const SPEED_WORDS: Record<string, Exclude<CameraSpeed, "normal">> = {
	slow: "slow",
	slowly: "slow",
	slower: "slow",
	gentle: "slow",
	gently: "slow",
	subtle: "slow",
	subtly: "slow",
	slight: "slow",
	slightly: "slow",
	soft: "slow",
	softly: "slow",
	gradual: "slow",
	gradually: "slow",
	leisurely: "slow",
	little: "slow",
	bit: "slow",
	fast: "fast",
	faster: "fast",
	quick: "fast",
	quickly: "fast",
	rapid: "fast",
	rapidly: "fast",
	swift: "fast",
	swiftly: "fast",
	whip: "fast",
	crash: "fast",
	snap: "fast",
};

/** Words that change nothing about the move. A word in none of these lists sends the prompt back. */
const FILLER = new Set([
	"a",
	"an",
	"the",
	"camera",
	"cam",
	"shot",
	"movement",
	"motion",
	"effect",
	"style",
	"view",
	"to",
	"toward",
	"towards",
	"of",
	"on",
	"across",
	"over",
	"and",
	"while",
	"with",
	"plus",
	"very",
	"really",
	"just",
	"smooth",
	"smoothly",
	"steady",
	"steadily",
	"continuous",
	"continuously",
	"cinematic",
	"image",
	"picture",
	"photo",
	"still",
	"frame",
	"scene",
]);

const AXIS: Record<Dir, { axis: Axis; sign: -1 | 1 }> = {
	left: { axis: "x", sign: -1 },
	right: { axis: "x", sign: 1 },
	up: { axis: "y", sign: 1 },
	down: { axis: "y", sign: -1 },
	in: { axis: "zoom", sign: 1 },
	out: { axis: "zoom", sign: -1 },
};

/**
 * The camera move a prompt asks for, or null when it asks for anything more,
 * anything else, or anything this cannot read. Null means "keep today's path".
 */
export function cameraMoveFromPrompt(prompt: string | null | undefined): CameraMove | null {
	const text = (prompt ?? "").toLowerCase().replace(/ken[\s-]*burns/g, " kenburns ");
	const words = text.split(/[\s,.;:!?()"'“”‘’…/–—-]+/).filter(Boolean);
	if (words.length === 0) return null;

	const moves: Array<{ move: string; dirs: Dir[] }> = [];
	let pending: Dir[] = [];
	let speed: CameraSpeed = "normal";
	let sawCamera = false;
	// "from the left" names where the view starts, so it moves the other way; so does
	// the first half of "left to right".
	let fromNext = false;
	let toAfterDir = false;
	for (const word of words) {
		const move = MOVE_WORDS[word];
		if (move) {
			moves.push({ move, dirs: pending });
			pending = [];
			toAfterDir = false;
			continue;
		}
		const named = DIRECTION_WORDS[word];
		if (named) {
			const dir = fromNext ? OPPOSITE[named] : named;
			fromNext = false;
			// A direction belongs to the move before it; one that comes first waits for the next move.
			const dirs = moves[moves.length - 1]?.dirs ?? pending;
			if (toAfterDir && dirs[dirs.length - 1] === OPPOSITE[dir]) dirs.pop();
			dirs.push(dir);
			toAfterDir = false;
			continue;
		}
		if (word === "from") {
			fromNext = true;
			continue;
		}
		if (word === "to") {
			toAfterDir = moves.length > 0 || pending.length > 0;
			continue;
		}
		const sp = SPEED_WORDS[word];
		if (sp) {
			if (speed !== "normal" && speed !== sp) return null;
			speed = sp;
			continue;
		}
		if (word === "camera" || word === "cam") sawCamera = true;
		if (FILLER.has(word)) continue;
		return null;
	}
	if (moves.length === 0 || pending.length > 0 || fromNext) return null;

	const out: Record<Axis, -1 | 0 | 1> = { x: 0, y: 0, zoom: 0 };
	const set = (axis: Axis, sign: -1 | 1): boolean => {
		if (out[axis] !== 0 && out[axis] !== sign) return false;
		out[axis] = sign;
		return true;
	};
	let kenBurns = false;
	for (const { move, dirs } of moves) {
		const spec = MOVES[move];
		if (move === "move" && !sawCamera) return null;
		if (move === "kenburns") kenBurns = true;
		if (dirs.length === 0 && !spec.default) return null;
		for (const dir of dirs) {
			if (!spec.dirs.includes(dir) || !set(AXIS[dir].axis, AXIS[dir].sign)) return null;
		}
		for (const [axis, sign] of Object.entries(spec.default ?? {}) as Array<[Axis, -1 | 1]>) {
			// A given direction replaces the default, except that Ken Burns keeps its zoom in.
			const keep = dirs.length === 0 || (move === "kenburns" && axis === "zoom");
			if (keep && !set(axis, sign)) return null;
		}
	}
	if (out.x === 0 && out.y === 0 && out.zoom === 0) return null;
	if (kenBurns && speed === "normal") speed = "slow";

	const parts: string[] = [];
	if (out.x !== 0) parts.push(`pan ${out.x > 0 ? "right" : "left"}`);
	if (out.y !== 0) parts.push(`tilt ${out.y > 0 ? "up" : "down"}`);
	if (out.zoom !== 0) parts.push(`zoom ${out.zoom > 0 ? "in" : "out"}`);
	const label = `${speed === "normal" ? "" : `${speed} `}${parts.join(" + ")}`;
	return { x: out.x, y: out.y, zoom: out.zoom, speed, label };
}
