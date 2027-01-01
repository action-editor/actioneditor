/**
 * From a project with a table row on it back to the template's own times
 * (packages/actioneditor-editor/editor/generate/row-times.ts): what was moved, cut or made beside
 * the row's footage lies beside the template's, which is as long as it was or what is left of it.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { type RowClip, templateTimes } from "../packages/actioneditor-editor/editor/generate/row-times";

type Times = [start: number, length: number];
const time = ([start, length]: Times) => ({ start, length });
const clip = (id: string, now: Times, own?: Times, row?: Times): RowClip => ({
	id,
	...time(now),
	...(own && row ? { was: { authored: time(own), shown: time(row) } } : {}),
});

/** Footage the row filled: `plays` of its file, all `row[1]` seconds of it, for the `own[1]` seconds from the 2nd on of the template's. */
const filled = (id: string, now: Times, plays: Times, own: Times, row: Times, length = 60): RowClip => ({
	...clip(id, now, own, row),
	footage: true,
	file: { now: { from: plays[0], to: plays[1] }, shown: { from: 0, to: row[1] }, authored: { from: 2, to: 2 + own[1] }, length },
});
/** A part or a copy of it, made since. */
const part = (id: string, now: Times, plays: Times, of: RowClip): RowClip => ({ ...of, id, ...time(now), was: undefined, file: of.file && { ...of.file, now: { from: plays[0], to: plays[1] } } });

const round = (n: number) => Math.round(n * 1000) / 1000;
/** Start, length and, for footage, the second of its file each begins at. */
function back(...clips: RowClip[]): Record<string, number[] | null> {
	return Object.fromEntries(
		[...templateTimes(clips)].map(([id, c]) => [id, c && [c.start, c.length, ...(c.file ? [c.file.from] : [])].map(round)]),
	);
}

test("what nobody touched is where the template has it, to the bit", () => {
	const own = { start: 0.1, length: 1.1 };
	const clips: RowClip[] = [
		{ id: "footage", start: 0.1, length: 6, footage: true, was: { authored: own, shown: { start: 0.1, length: 6 } }, file: { now: { from: 0, to: 6 }, shown: { from: 0, to: 6 }, authored: { from: 0.3, to: 1.4 }, length: 1.2 } },
		{ id: "card", start: 6.1, length: 1, was: { authored: { start: 0.4, length: 1 }, shown: { start: 6.1, length: 1 } } },
		// A mark over the last second of it, which a shorter row does not reach.
		{ id: "mark", start: 0.3, length: 0, was: { authored: { start: 0.3, length: 2 }, shown: { start: 0.3, length: 0 } } },
	];
	const made = templateTimes(clips);
	assert.deepEqual(made.get("footage"), { ...own, file: { from: 0.3, to: 1.4 } });
	assert.deepEqual(made.get("card"), { start: 0.4, length: 1 });
	assert.deepEqual(made.get("mark"), { start: 0.3, length: 2 });
});

test("a clip moved or made beside the row's footage is as far into the template's, or as long after it", () => {
	const long = filled("footage", [0, 20], [0, 20], [0, 10], [0, 20]);
	assert.deepEqual(back(long, clip("card", [20.3, 0.7], [10, 1], [20, 1]), clip("title", [7, 1]), clip("end", [20.2, 1])), {
		footage: [0, 10, 2],
		card: [10.3, 0.7],
		title: [7, 1],
		end: [10.2, 1],
	});
	// A scene that cross-fades with its end still does.
	assert.deepEqual(back(long, clip("scene", [19.5, 5]))?.scene, [9.5, 5]);
	const short = filled("footage", [0, 2], [0, 2], [0, 4], [0, 2]);
	assert.deepEqual(back(short, clip("card", [2.5, 1], [4, 1], [2, 1]))?.card, [4.5, 1]);
	// Also where the template's is shorter than that: the scene begins with it then.
	assert.deepEqual(back(filled("footage", [0, 20], [0, 20], [0, 0.2], [0, 20]), clip("scene", [19.5, 5]))?.scene, [0, 5]);
	// What lies behind it all has the row's file too, and nothing lies around that.
	const backdrop: RowClip = { ...filled("backdrop", [0, 40], [0, 40], [0, 12], [0, 40]), footage: false };
	assert.deepEqual(back(backdrop, long, clip("title", [7, 1]), clip("end", [20.2, 1])), { backdrop: [0, 12, 2], footage: [0, 10, 2], title: [7, 1], end: [10.2, 1] });
	// Before the footage nothing is moved by it.
	assert.deepEqual(back(filled("footage", [5, 20], [0, 20], [5, 10], [5, 20]), clip("title", [3, 1]))?.title, [3, 1]);
});

test("taken out before the footage, a clip takes the rest along", () => {
	const footage = filled("footage", [0, 20], [0, 20], [5, 10], [5, 20]);
	assert.deepEqual(back(footage, clip("card", [20, 1], [15, 1], [25, 1])), { footage: [0, 10, 2], card: [10, 1] });
	// Two of them, one after the other.
	const second = filled("second", [20, 6], [0, 6], [15, 4], [25, 6]);
	assert.deepEqual(back(footage, second, clip("card", [26, 1], [19, 1], [31, 1])), { footage: [0, 10, 2], second: [10, 4, 2], card: [14, 1] });
	// Nothing is over between an intro and a row's footage: what was put where that starts is there, and not in the pause the template has.
	assert.deepEqual(back(clip("title", [2, 1]), filled("footage", [2, 20], [0, 20], [3, 10], [2, 20]))?.title, [3, 1]);
});

test("cut, the footage is never longer than the template has it, and a cut near its end is as near the template's", () => {
	const long = (now: Times, plays: Times) => filled("footage", now, plays, [0, 10], [0, 20]);
	assert.deepEqual(back(long([0, 15], [0, 15])).footage, [0, 10, 2], "later than the template's goes on for");
	assert.deepEqual(back(long([0, 6], [0, 6])).footage, [0, 6, 2]);
	assert.deepEqual(back(long([1, 19], [1, 20])).footage, [1, 9, 3], "its front cut off");
	assert.deepEqual(back(long([12, 8], [12, 20]), clip("card", [20.5, 1])), { footage: [0, 10, 2], card: [10.5, 1] }, "nothing the template has is left of it: all of that is back");
	const short = (now: Times, plays: Times, length?: number) => filled("footage", now, plays, [0, 4], [0, 2], length);
	assert.deepEqual(back(short([0, 1.5], [0, 1.5])).footage, [0, 3.5, 2]);
	assert.deepEqual(back(short([0, 0.5], [0, 0.5])).footage, [0, 0.5, 2]);
	assert.deepEqual(back(short([0, 3], [0, 3])).footage, [0, 5, 2], "made longer");
	assert.deepEqual(back(short([0, 3], [0, 3], 6.5)).footage, [0, 4.5, 2], "as far as its file goes");
	assert.deepEqual(back(short([0, 2], [-3, -1])).footage, [0, 1, 0], "nor does it begin before that");
});

test("of a cut in two the template has both parts one after the other, or the one it goes on for", () => {
	const halves = (at: number, own: number, row: number) => {
		const first = filled("first", [0, at], [0, at], [0, own], [0, row]);
		return back(first, part("second", [at, row - at], [at, row], first), clip("card", [row + 0.1, 1], [own, 1], [row, 1]));
	};
	assert.deepEqual(halves(3, 4, 6), { first: [0, 3, 2], second: [3, 1, 5], card: [4.1, 1] });
	assert.deepEqual(halves(4, 4, 6), { first: [0, 4, 2], second: null, card: [4.1, 1] });
	assert.deepEqual(halves(1, 4, 2), { first: [0, 3, 2], second: [3, 1, 5], card: [4.1, 1] }, "a row's that is shorter");
	// A piece out of the middle, closed up.
	const first = filled("first", [0, 2], [0, 2], [0, 10], [0, 20]);
	assert.deepEqual(back(first, part("second", [2, 16], [4, 20], first), clip("card", [18, 1], [10, 1], [20, 1])), { first: [0, 2, 2], second: [2, 6, 6], card: [8, 1] });
	// A copy is as long as what it is a copy of.
	assert.deepEqual(back(filled("first", [0, 20], [0, 20], [0, 10], [0, 20]), part("copy", [20, 20], [0, 20], first)).copy, [10, 10, 2]);
});

test("played faster since, it plays the same of the template's file in less time", () => {
	assert.deepEqual(back(filled("footage", [0, 3], [0, 6], [0, 4], [0, 6])).footage, [0, 2, 2]);
});

test("one that goes back whole does, whatever was cut off it, and the rest goes by all of it", () => {
	const shots: RowClip = { ...filled("first", [0, 13], [0, 3], [0, 10], [0, 5]), whole: true };
	assert.deepEqual(back(shots, clip("title", [7, 1]), clip("card", [13, 1], [10, 1], [15, 1])), { first: [0, 10, 2], title: [7, 1], card: [10, 1] });
});

test("a title cut shorter stays so, and one the row made longer or shorter is cut as far from its end", () => {
	const title = (now: Times, own: Times, row: Times) => back(clip("title", now, own, row)).title;
	assert.deepEqual(title([6, 0.5], [4, 1], [6, 1]), [4, 0.5]);
	assert.deepEqual(title([0, 3], [0, 5], [0, 7]), [0, 3]);
	assert.deepEqual(title([1, 0.75], [1, 3], [1, 1]), [1, 2.75]);
	assert.deepEqual(title([1, 1.5], [1, 3], [1, 1]), [1, 3.5]);
});
