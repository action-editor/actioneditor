import assert from "node:assert/strict";
import test from "node:test";
import { type Cut, cutByWords, halfOfWhat, partOfTheCut, withoutItsPart } from "../lib/ai-director/a-cut";
import type { Row } from "../lib/ai-director/closing-up";
import { completedBy } from "../lib/ai-director/short-answer";

const clip = (id: string, start: number, duration: number, on = "video"): Row => ({ id, kind: "media", start, duration, on, track: on });
const THREE = [clip("a", 0, 6), clip("b", 6, 6), clip("c", 12, 6)];
/** "Cut the last clip in half": c is its first half now. */
const HALVED = [clip("a", 0, 6), clip("b", 6, 6), clip("c", 12, 3), clip("new", 15, 3)];
const theClip: Cut = { pieces: [{ first: "c", second: "new" }], order: "Cut the last clip in half" };
/** "Split the video at 8 seconds". */
const AT_8 = [clip("a", 0, 6), clip("b", 6, 2), clip("new", 8, 4), clip("c", 12, 6)];
const theVideo: Cut = { pieces: [{ first: "b", second: "new" }], order: "Split the video at 8 seconds" };
const ids = (order: string, cut: Cut, rows: Row[]) => {
	const part = partOfTheCut(order, cut, rows);
	return part === "unclear" || !part ? part : part.ids.join();
};

test("the first or the second part of a clip that was cut is one of the two pieces", () => {
	for (const order of ["delete the first part", "mute the first half", "mirror the left side", "borra la primera parte", "supprime la première moitié", "coupe le son du premier morceau", "elimina la prima parte", "apague a primeira metade", "पहला हिस्सा हटा दो", "前半を削除して", "最初の部分をミュートして", "删除前半部分", "把前面的部分静音"]) assert.equal(ids(order, theClip, HALVED), "c", order);
	for (const order of ["delete the second part", "get rid of the rest", "mute the other half", "speed up the last part of it", "borra la segunda mitad", "supprime le reste", "elimina la seconda parte", "apague a segunda parte do clipe", "दूसरा हिस्सा हटा दो", "後半を削除して", "残りをミュートして", "删除后半部分", "删除剩下的部分"]) assert.equal(ids(order, theClip, HALVED), "new", order);
	for (const order of ["delete the second clip", "delete the second half of the video", "delete both parts", "delete the first half and the second half", "delete the first 2 seconds", "delete the title", "don't delete the second half", "make it brighter"]) assert.equal(ids(order, theClip, HALVED), null, order);
	assert.equal((partOfTheCut("speed up the second half", theClip, HALVED) as { rest: string }).rest, "speed up");
	const each: Cut = { pieces: [{ first: "b", second: "new" }, { first: "c", second: "newer" }], order: "Cut the last two clips in half" };
	assert.equal(ids("delete the second halves", each, HALVED), null);
	assert.equal(ids("delete the second half", each, [clip("a", 0, 6), clip("b", 6, 3), clip("new", 9, 3), clip("c", 12, 3), clip("newer", 15, 3)]), "new,newer");
});

test("of the video that was cut it is all on that side", () => {
	const side = (order: string, cut = theVideo) => partOfTheCut(order, cut, AT_8);
	for (const order of ["delete the first part", "mute everything before that", "borra todo lo que hay antes", "删除之前的所有内容"]) assert.deepEqual((({ ids, stretch }) => ({ ids, stretch }))(side(order) as { ids: string[]; stretch: unknown }), { ids: ["a", "b"], stretch: { start: 0, end: 8 } }, order);
	for (const order of ["delete the second part", "delete the rest", "delete everything after that", "delete the second part of the video", "supprime tout ce qui vient après", "それ以降を削除して"]) assert.deepEqual((({ ids, stretch }) => ({ ids, stretch }))(side(order) as { ids: string[]; stretch: unknown }), { ids: ["new", "c"], stretch: { start: 8, end: 18 } }, order);
	// "Split at 8 seconds" says neither, and it is asked where it makes a difference.
	const neither = { ...theVideo, order: "Split at 8 seconds" };
	assert.equal(side("delete the second part", neither), "unclear");
	assert.deepEqual((partOfTheCut("delete the second part", neither, [clip("b", 0, 8), clip("new", 8, 4)]) as { ids: string[] }).ids, ["new"]);
	assert.deepEqual((side("delete everything after that", neither) as { ids: string[] }).ids, ["new", "c"]);
});

test("a piece that is gone, or a cut that was taken back, is asked about", () => {
	assert.equal(ids("delete the first half", theClip, THREE), "unclear");
	assert.equal(ids("delete the second half", theClip, [clip("a", 0, 6), clip("b", 6, 6), clip("new", 12, 3)]), "unclear");
	assert.equal(ids("mirror the second half", { ...theClip, now: true }, [clip("a", 0, 6), clip("b", 6, 6), clip("new", 12, 3)]), "new", "deleted by the same message");
	assert.equal(ids("delete the first half", theClip, [clip("c", 0, 6)]), null, "one clip: half of it is half of the video");
});

test("half, behind words about one clip: of that clip or of the video?", () => {
	for (const before of ["Mute the last clip", "Cut the second clip in half", "Coupe le son du dernier clip", "最後のクリップをミュートして", "Make that clip brighter"]) assert.equal(halfOfWhat("Delete the second half", [before], THREE), "unclear", before);
	for (const before of ["Mute the video", "Mute the first half", "Delete the last clip", "Make the title red", "How do I add a clip?"]) assert.equal(halfOfWhat("Delete the second half", [before], THREE), null, before);
	assert.equal(halfOfWhat("Delete the second half", ["Make the title red", "Mute the last clip"], THREE), "unclear");
	assert.equal(halfOfWhat("Delete the second half of the video", ["Mute the last clip"], THREE), null);
	assert.equal(halfOfWhat("Delete the first 3 seconds", ["Mute the last clip"], THREE), null);
	assert.equal(halfOfWhat("Delete the second half", ["Mute the last clip"], [clip("a", 0, 6), clip("music", 0, 6, "audio")]), null);
	const seconds = { about: "seconds", length: 18 } as const;
	assert.equal(completedBy("of the last clip", "Delete the second half", seconds), "delete the second half of the last clip");
	assert.equal(completedBy("the whole video", "Mirror the first half", seconds), "mirror the first half of the video");
	assert.equal(completedBy("最後のクリップの", "後半を削除して", seconds), "最後のクリップの後半を削除して");
	assert.equal(completedBy("8 to 18", "Delete the second part", seconds), "delete 8 to 18 seconds");
	assert.equal(withoutItsPart("Delete the last clip"), "");
});

test("a video that is cut in half is cut in its own middle", () => {
	const uneven = [clip("a", 0, 4), clip("b", 4, 8), clip("music", 0, 12, "audio")];
	for (const order of ["Cut the video in half", "Please split my video into two parts", "Corta el video por la mitad", "Coupe la vidéo en deux", "Dividi il video a metà", "Corte o vídeo ao meio", "वीडियो को बीच से काटो", "वीडियो को दो हिस्सों में काट दो", "動画を半分に分割して", "把视频从中间剪开"]) assert.deepEqual(cutByWords(order, uneven, { playhead: 1, duration: 12 })?.args, { op: "split", clipId: "b", time: 6 }, order);
	for (const order of ["Cut the last clip in half", "Cut half of the video", "Cut the video down to half its length", "Cut the video in half and add a title", "Split the music in half", "Don't cut the video in half", "動画を半分にカットして", "把视频剪掉一半"]) assert.equal(cutByWords(order, uneven, { playhead: 1, duration: 12 }), null, order);
	assert.deepEqual(cutByWords("Cut here", uneven, { playhead: 1, duration: 12 })?.args, { op: "split", clipId: "a", time: 1 });
});
