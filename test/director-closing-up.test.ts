/**
 * What the Director does with the time a deleted, shortened or longer clip leaves, and which messages mean the gap
 * itself. "Delete the first clip" left six seconds of black at the start of a signed-in person's video, and a clip in
 * slow motion lay over the next one (2026-12-30).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { afterTheOriginals, asCut, closesGapsAlone, closingUp, cutOut, type Edits, gapsIn, gapsMeant, inSeconds, type Row, saysOfTheGap, withCuts } from "../lib/ai-director/closing-up";
import { oneUndoStep } from "../lib/ai-director/open-video";
import { ordersIn } from "../lib/ai-director/orders";
import * as tools from "../packages/actioneditor-editor/services/mcp-editor-ops";
import { useProjectStore } from "../packages/actioneditor-editor/stores/project-store";
import { store } from "./helpers/graphics-store";

const clip = (id: string, start: number, duration: number, track = "v1"): Row => ({ id, start, duration, track, on: "video", kind: "media" });
const title = (id: string, start: number, duration: number, track = "t1"): Row => ({ id, start, duration, track, on: "text", kind: "text", text: id });
const [A, B, C] = [clip("a", 0, 6), clip("b", 6, 6), clip("c", 12, 6)];
const [FIRST, LAST] = [title("sale", 0, 4), title("order", 13, 5)];
const BEFORE = [A, B, C, FIRST, LAST];

/** The steps in short, and the gaps that stay. */
const inShort = ({ op, clipId, time, start, end, trackIds, parts }: Record<string, unknown>) =>
	op === "move"
		? `${clipId} to ${time}`
		: op === "retime"
			? `captions ${(parts as Array<Record<string, number>>).map((part) => `${part.from}–${part.to} ${part.start === undefined ? "gone" : `at ${part.start}–${part.end}`}`).join(", ")}`
			: `cut ${start}–${end}${trackIds ? ` on ${trackIds}` : ""}`;
const after = (now: Row[], { before = BEFORE, moved = [] as string[], gaps = "ours" as "all" | "stay" | "ours", cuts = [] as Array<Record<string, unknown>>, edits = {} as Edits } = {}) => {
	const { steps, left } = closingUp(withCuts(before, cuts), now, new Set(moved), gaps, edits);
	return {
		steps: steps.map(({ args }) => inShort(args)),
		...(left.length ? { left: inSeconds(left) } : {}),
	};
};

test("the time a deleted or shortened clip leaves is cut out of every track", () => {
	assert.deepEqual(after([B, C, FIRST, LAST]), { steps: ["cut 0–6 on v1", "order to 7"] }, "the first clip: no black at the start, and the title over it stands over the next one");
	assert.deepEqual(after([A, C, FIRST, LAST]), { steps: ["cut 6–12"] });
	assert.deepEqual(after([B, FIRST, LAST]), { steps: ["cut 0–6 on v1", "order to 7"], left: "6–12 s" }, "one gap is closed; the one the last title stands in stays, and is told as it lies then");
	assert.deepEqual(after([clip("a", 0, 3), B, C, FIRST, LAST]), { steps: ["cut 3–6"] }, "twice as fast");
	assert.deepEqual(after([clip("a", 0, 4), clip("b", 6, 4), clip("c", 12, 4), FIRST, LAST]), { steps: ["cut 16–18", "cut 10–12", "cut 4–6"] }, "all of them faster: the last gap first, so the times of the others stay right");
	assert.deepEqual(after([A, C, clip("b", 6, 5.95)]), { steps: [] }, "a frame or two is no gap");
	assert.deepEqual(after([A, B], { before: [A, B, C] }), { steps: [] }, "the video just ends sooner");
});

test("nothing that nobody named is lost: a gap with a sound or a title of its own stays, and is told", () => {
	const music: Row = { id: "music", start: 0, duration: 18, track: "a1", on: "audio", kind: "media" };
	assert.deepEqual(after([A, C, FIRST, LAST, music], { before: [...BEFORE, music] }), { steps: [], left: "6–12 s" });
	assert.deepEqual(after([A, B, FIRST, LAST]), { steps: [], left: "12–18 s" }, "the last title stands behind the last clip");
	const alone = title("alone", 6, 1, "t2");
	assert.deepEqual(after([A, C, FIRST, LAST, alone], { before: [...BEFORE, alone] }), { steps: ["cut 6–12 on v1,t1"] }, "a title alone in it stands over the next clip then");
	assert.deepEqual(after([A, C, FIRST, LAST, title("alone", 7, 3)], { before: [...BEFORE, title("alone", 7, 3)] }), { steps: [], left: "6–12 s" }, "unless another title would lie over it");
	const caption: Row = { id: "cue", start: 7, duration: 3, track: "s1", on: "captions", kind: "caption", text: "Hello" };
	assert.deepEqual(after([A, C, caption], { before: [A, B, C, caption] }), { steps: ["cut 6–12"] }, "captions are what the deleted clip says");
	assert.deepEqual(after([clip("talk", 0, 18)], { before: [clip("talk", 0, 18), clip("b-roll", 4, 3, "v2")] }), { steps: [] }, "another clip still plays there");
});

test("where the message moved a clip itself, the empty time is wanted", () => {
	assert.deepEqual(after([A, B, clip("c", 14, 6)], { moved: ["c"] }), { steps: [] });
	assert.deepEqual(after([B, clip("c", 14, 6)], { moved: ["c"] }), { steps: ["cut 0–6"] });
	// "Add a gap of 2 seconds after the first clip": the second clip lay over the third for as long (2026-12-31).
	assert.deepEqual(after([A, clip("b", 8, 6), C, FIRST, LAST], { moved: ["b"], gaps: "stay" }), { steps: ["order to 15", "c to 14"] });
	assert.deepEqual(after([A, B, clip("c", 4, 6)], { moved: ["c"], gaps: "stay" }), { steps: [] }, "put before others, it lies where the message says");
	assert.deepEqual(after([clip("a", 6, 6), clip("b", 0, 6), C], { moved: ["a", "b"], gaps: "stay" }), { steps: [] }, "swapped");
});

test("what follows a longer clip moves back to make room, the last of it first", () => {
	assert.deepEqual(after([A, clip("b", 6, 12), C, FIRST, LAST]), { steps: ["order to 19", "c to 18"] });
	assert.deepEqual(after([clip("a", 0, 12), clip("b", 6, 12), clip("c", 12, 12), FIRST, LAST]), { steps: ["order to 25", "c to 24", "b to 12"] }, "all of them slower");
	// "Slow down the first clip and speed up the second": three seconds of black stayed behind the second, and nobody was told.
	assert.deepEqual(after([clip("a", 0, 12), clip("b", 6, 3), C, FIRST, LAST]), { steps: ["order to 19", "c to 18", "b to 12", "cut 15–18"] }, "one longer, the next shorter");
	assert.deepEqual(after([clip("a", 0, 3), clip("b", 6, 12), C, FIRST, LAST]), { steps: ["order to 19", "c to 18", "cut 3–6"] }, "one shorter, the next longer");
	assert.deepEqual(after([clip("a", 0, 12), B, clip("d", 18, 6)], { before: [A, B, C, clip("d", 18, 6)] }), { steps: ["d to 24", "b to 12", "cut 18–24"] }, "one longer, another deleted");
	const over = [clip("a", 0, 6), clip("b", 5, 6)];
	assert.deepEqual(after([over[0], over[1]], { before: over }), { steps: [] }, "they lay over each other before");
});

test("captions stay with the clip they stand over, and are there before the time it left is cut out", () => {
	const cue = (id: string, start: number): Row => ({ id, start, duration: 3, track: "s1", on: "captions", kind: "caption", text: id });
	const CUES = [cue("one", 1), cue("two", 7), cue("three", 13)];
	const sound = (name: string): Row => ({ id: "sound", start: 0, duration: 18, track: "a1", on: "audio", kind: "media", name });
	const then = (now: Row[], given: Parameters<typeof after>[1] = {}, before = [A, B, C]) => after([...now, ...CUES], { before: [...before, ...CUES], ...given });

	// "Speed up the first clip": its second half stood where the gap is, and those words went with it though they are heard (2026-12-31).
	assert.deepEqual(then([clip("a", 0, 3), B, C]), { steps: ["captions 0–6 at 0–3", "cut 3–6"] });
	assert.deepEqual(then([A, clip("b", 6, 12), C]), { steps: ["c to 18", "captions 6–12 at 6–18, 12–18 at 18–24"] }, "slower: what comes after it goes back");
	assert.deepEqual(then([clip("a", 0, 12), clip("b", 6, 3), C]), { steps: ["c to 18", "b to 12", "captions 0–6 at 0–12, 6–12 at 12–15, 12–18 at 18–24", "cut 15–18"] });
	assert.deepEqual(then([C, clip("b", 6, 6), { ...A, start: 12 }].map((row) => (row.id === "c" ? { ...row, start: 0 } : row)), { moved: ["a", "c"], gaps: "stay" }), { steps: ["captions 0–6 at 12–18, 12–18 at 0–6"] }, "the first and the last changed places");
	assert.deepEqual(then([A, B, C, clip("a2", 18, 6)], { gaps: "stay", edits: { copies: [{ of: "a", copy: "a2" }] } }), { steps: ["captions 0–6 at 0–6, 0–6 at 18–24"] }, "a copy says it again");
	assert.deepEqual(then([A, B, C, { ...A, id: "a2", track: "v9" }], { gaps: "stay", edits: { copies: [{ of: "a", copy: "a2" }] } }), { steps: [] }, "not one that lies over the original");
	const own = { ...A, id: "a2", track: "v9" };
	const copied = { gaps: "stay", edits: { copies: [{ of: "a", copy: "a2" }], said: [A, own, B, C] } } as const;
	assert.deepEqual(then([A, clip("a2", 18, 6), B, C], copied), { steps: ["captions 0–6 at 0–6, 0–6 at 18–24"] }, "it was not put behind it yet when the captions went along last");
	assert.deepEqual(then([A, B, C, clip("a2", 20, 6)], { ...copied, edits: { ...copied.edits, said: [A, B, C, clip("a2", 18, 6)] } }), { steps: ["captions 18–24 at 20–26"] }, "it was, and has its own");

	assert.deepEqual(then([A, C]), { steps: ["cut 6–12"] }, "those of a deleted clip go with its time");
	assert.deepEqual(then([clip("a", 0, 12), C]), { steps: ["captions 0–6 at 0–12, 6–12 gone"] }, "or where another one plays there now");
	assert.deepEqual(then([A, B, LAST], {}, [A, B, C, LAST]), { steps: ["captions 12–18 gone"], left: "12–18 s" }, "or where its place stays empty, for a title is there: nobody says it any more (2026-12-31)");
	assert.deepEqual(then([A, C], { gaps: "stay" }), { steps: ["captions 6–12 gone"] }, "or as the person wants it");
	assert.deepEqual(then([A, B, LAST, { ...sound("clip.mp4"), start: 12, duration: 6 }], {}, [A, B, C, LAST]), { steps: [], left: "12–18 s" }, "but its sound was kept, on a track of its own");
	assert.deepEqual(then([clip("a", 0, 4), B, C], { edits: { trimmed: new Map([["a", 0]]) } }), { steps: ["cut 4–6"] }, "the end was trimmed off");
	assert.deepEqual(then([clip("a", 0, 4), B, C], { edits: { trimmed: new Map([["a", 2]]) } }), { steps: ["captions 2–6 at 0–4, 0–2 gone", "cut 4–6"] }, "the beginning was: what is left is heard sooner");

	const music = sound("My song.mp3");
	assert.deepEqual(then([clip("a", 0, 3), B, C, music], {}, [A, B, C, music]), { steps: ["captions 0–6 at 0–3"], left: "3–6 s" }, "the gap stays with a sound in it, and the captions still are where they are said");
	for (const voice of ["voiceover-1798.wav", "ElevenLabs_2026-12-30_Adam.mp3"]) assert.deepEqual(then([clip("a", 0, 3), B, C, sound(voice)], {}, [A, B, C, sound(voice)]), { steps: [], left: "3–6 s" }, "a voiceover goes on as before");
	const unnamed = sound("IMG 1234.m4a");
	assert.deepEqual(then([clip("a", 0, 3), B, C, unnamed], {}, [A, B, C, unnamed]).steps, ["captions 0–6 at 0–3"]);
	assert.deepEqual(then([clip("a", 0, 3), B, C, unnamed], { edits: { silent: new Set(["a", "b", "c"]) } }, [A, B, C, unnamed]).steps, [], "clips that are only seen say nothing");
	const over = clip("b-roll", 1, 4, "v2");
	assert.deepEqual(then([A, B, C, { ...over, duration: 2 }], {}, [A, B, C, over]), { steps: [] }, "a clip that is laid over the one that speaks");

	const fast = [clip("a", 0, 3), B, C];
	assert.deepEqual(then(fast, { edits: { said: fast } }), { steps: ["cut 3–6"] }, "written after it was sped up");
	assert.deepEqual(then([clip("a", 0, 3), clip("b", 6, 3), C], { edits: { said: fast } }), { steps: ["captions 6–12 at 6–9", "cut 9–12", "cut 3–6"] }, "another one after they were written");
	const alone = then([clip("a", 0, 12), { ...C, start: 14 }], { moved: ["c"] }, [A, { ...C, start: 14 }]);
	assert.deepEqual(alone, { steps: ["captions 0–6 at 0–12"] }, "one that stood where no clip was stays");
});

test("what stood where before a message is told from its cuts, in the order they ran", () => {
	const inOrder = asCut([A, B, C], [
		{ args: { op: "split", clipId: "b", time: 10 }, second: "b2" },
		{ args: { op: "rippleDeleteRange", start: 0, end: 2 } },
		{ args: { op: "split", clipId: "b", time: 6 }, second: "b3" },
	]);
	assert.deepEqual(inOrder.map(({ id, start, duration }) => [id, start, duration]), [["a", 0, 4], ["b", 4, 2], ["b3", 6, 2], ["b2", 8, 2], ["c", 10, 6]]);
	assert.deepEqual(asCut([A], [{ args: { op: "split", clipId: "a", time: 6 }, second: "a2" }]), [A], "it was not cut at its end");

	// "Duplicate the first clip and delete the last one": the black that it left was behind the end of what stood there before, and nobody was told (2026-12-31).
	const copy = { ...A, id: "a2", track: "own" };
	const placed = afterTheOriginals("", [{ of: "a", copy: "a2" }], [A, B, copy, LAST]) ?? [];
	assert.deepEqual(placed.map(({ args }) => args.time), [19, 12, 6, undefined]);
	const stood = asCut(BEFORE, placed.flatMap(({ args, room }) => (room ? [{ args, room }] : [])));
	assert.deepEqual(stood.map(({ id, start }) => [id, start]), [["a", 0], ["b", 12], ["c", 18], ["sale", 0], ["order", 19]], "time was put in once, also for the clip that is gone");
	assert.deepEqual(after([A, { ...copy, start: 6, track: "v1" }, clip("b", 12, 6), title("order", 19, 5)], { before: stood }), { steps: [], left: "18–24 s" });
	assert.deepEqual(after([A, { ...copy, start: 6, track: "v1" }, clip("b", 12, 6), clip("c", 18, 3), title("order", 19, 5)], { before: stood }), { steps: ["cut 21–24"] }, "and with a last one that is shorter, the title over it ends with it");
});

test("a copied clip plays right after the original, and its emptied row goes", () => {
	const copy = (id: string, of: Row): Row => ({ ...of, id, track: `${id}-row` });
	const steps = (request: string, copies: Array<[string, string]>, now: Row[]) =>
		afterTheOriginals(request, copies.map(([of, one]) => ({ of, copy: one })), now)?.map(({ args }) => (args.op === "move" ? `${args.clipId} to ${args.time}${args.trackId ? ` on ${args.trackId}` : ""}` : `${args.op} ${args.trackId}`));
	assert.deepEqual(steps("Duplicate the first clip", [["a", "a2"]], [...BEFORE, copy("a2", A)]), ["order to 19", "c to 18", "b to 12", "a2 to 6 on v1", "delete a2-row"], "the title over the last clip moves with it, the one at the start stays");
	assert.deepEqual(steps("Duplicate the last clip", [["c", "c2"]], [...BEFORE, copy("c2", C)]), ["c2 to 18 on v1", "delete c2-row"]);
	assert.deepEqual(steps("Duplicate every clip", [["a", "a2"], ["b", "b2"]], [A, B, copy("a2", A), copy("b2", B)]), ["b2 to 12 on v1", "delete b2-row", "b2 to 18", "b to 12", "a2 to 6 on v1", "delete a2-row"]);
	assert.equal(steps("Duplicate the first clip on top of it", [["a", "a2"]], [...BEFORE, copy("a2", A)]), undefined, "where the person wants it over the clip, it stays there");
	assert.deepEqual(steps("Duplicate the first clip and put the copy at the end", [["a", "a2"]], [...BEFORE, { ...copy("a2", A), start: 18 }]), [], "a later step has moved it already");
	assert.deepEqual(steps("Duplicate the title", [["sale", "sale2"]], [...BEFORE, title("sale2", 4, 4)]), [], "a title's copy stands behind it by itself");
});

test("asked to close it, the gap goes with what stands in it, and that is said", () => {
	assert.deepEqual(after([A, B, FIRST, LAST], { gaps: "all" }), { steps: ["cut 12–18"] });
	const [step] = cutOut([{ start: 12, end: 18 }], [A, B, FIRST, LAST]);
	assert.match(step.says ?? "", /^closed the gap of 6 s that was left at 12 s: what follows moved up\. Gone with it, for it stood there alone: the title "order"$/);
	assert.doesNotMatch(cutOut([{ start: 6, end: 12 }], [A, C, FIRST, LAST])[0].says ?? "", /Gone/);
	assert.deepEqual(gapsIn([clip("a", 2, 3), clip("b", 6, 6)]), [{ start: 0, end: 2 }, { start: 5, end: 6 }]);
});

test("what the message has cut out already is no gap any more", () => {
	// "Delete the second clip and close the gap": a title that runs on behind the footage was cut once more (2026-12-31).
	const [long, moved] = [title("order", 16, 8), title("order", 10, 8)];
	const cuts = [{ op: "rippleDeleteRange", start: 6, end: 12 }];
	assert.deepEqual(after([A, clip("c", 6, 6), FIRST, moved], { before: [A, B, C, FIRST, long], gaps: "all", cuts }), { steps: [] });
	assert.deepEqual(after([A, FIRST, title("order", 7, 5)], { cuts }), { steps: [], left: "6–12 s" }, "the last clip went after it");
	// Only the tracks it was cut out of moved up.
	assert.deepEqual(withCuts([A, B, C, LAST], [{ start: 3, end: 9, trackIds: ["v1"] }]).map(({ id, start, duration }) => [id, start, duration]), [["a", 0, 3], ["b", 3, 3], ["c", 6, 6], ["order", 13, 5]]);
	assert.deepEqual(withCuts([A, B, C], [{ start: 6, end: 12 }, { start: 6, end: 12 }]).map(({ id }) => id), ["a"], "one after another");
});

test("one gap of several is meant by the clip beside it", () => {
	const rows = [clip("a", 0, 4), clip("b", 6, 4), clip("c", 13, 5)];
	const meant = (request: string) => inSeconds(gapsMeant(request, rows));
	assert.equal(meant("Close the gaps"), "4–6 s, 10–13 s");
	assert.equal(meant("Close the gap after the first clip"), "4–6 s");
	assert.equal(meant("Close the gap between the first and the second clip"), "4–6 s");
	assert.equal(meant("Close the gap before the last clip"), "10–13 s");
	assert.equal(meant("Remove the gap"), "4–6 s, 10–13 s");
	assert.equal(meant("Close the gap at 10 seconds"), "10–13 s");
	assert.equal(meant("Close the gap between 4 and 6 seconds"), "4–6 s");
	assert.equal(meant("Close the 3 second gap"), "10–13 s");
	assert.equal(inSeconds(gapsMeant("Close the gap after the second clip", [clip("a", 0, 4), clip("b", 6, 4)])), "4–6 s", "the only one there is");
});

test("'close the gap' is told from a message that also names a clip to change, in every language of the app", () => {
	for (const alone of [
		"Close the gap",
		"Can you close the gaps?",
		"Remove the gap between the clips",
		"There is a gap after the first clip, close it",
		"cierra el hueco",
		"ferme le trou",
		"chiudi il buco",
		"feche o buraco",
		"खाली जगह बंद करो",
		"隙間を詰めて",
		"去掉空隙",
	]) {
		assert.ok(closesGapsAlone(alone), alone);
		assert.deepEqual(ordersIn(alone), [], alone);
	}
	for (const [both, orders] of [
		["Delete the second clip and close the gap", ["Delete the second clip", "close the gap"]],
		["Close the gap and make the title red", ["Close the gap", "make the title red"]],
		["Borra el segundo clip y cierra el hueco", ["Borra el segundo clip", "cierra el hueco"]],
		["2本目のクリップを消して隙間を詰めて", ["2本目のクリップを消して", "隙間を詰めて"]],
		["把第二个片段删除，然后去掉空隙", ["把第二个片段删除", "去掉空隙"]],
	] as const)
		assert.deepEqual(ordersIn(both), orders, both);
	for (const other of ["Delete the second clip but leave the gap", "把第二个片段删除并去掉空隙", "Fill the gap with a photo", "用照片填空隙", "Ripple delete the second clip", "Delete the second clip"]) assert.ok(!closesGapsAlone(other), other);
	// "There is no gap between the clips", it said, and did nothing else: whatever stood beside those words was overlooked (2026-12-31).
	for (const more of ["the second clip is boring, get rid of it and close the gap", "the second clip is boring, drop it and close the gap", "The second clip is no good, throw it out and close the gap", "I don't need the second clip, close the gap", "Without the second clip please, and close the gap", "Lose the second clip and close the gap", "the second clip has to go, close the gap after that", "the second clip needs to go and then close the gap", "Skip the second clip and close the gap", "Drop it and close the gap", "El segundo clip es aburrido, quítalo y cierra el hueco", "No necesito el segundo clip, cierra el hueco", "Le deuxième clip est ennuyeux, supprime-le et ferme le trou", "La seconda clip è noiosa, eliminala e chiudi il buco", "O segundo clipe é chato, tira ele e fecha o buraco", "第二个片段很无聊，把它删掉，然后去掉空隙", "第二个片段不要了，去掉空隙", "2番目のクリップはいらないので隙間を詰めて", "दूसरी क्लिप नहीं चाहिए, गैप बंद करो", "Shorten the first clip and close the gap", "Make the first clip 3 seconds long and close the gap", "The first clip should be 3 seconds, close the gap", "Close the gap and make the title red", "Close the gap with a crossfade", "Close the gap with a slow motion of the first clip", "Close the gap by making the first clip longer", "Close the gap but leave the title where it is", "Move the last clip up to close the gap", "Stretch the first clip to close the gap", "Extend the first clip until the gap is closed", "did you close the gap?", "why is there a gap between the clips?", "Don't close the gap", "Make a title that says close the gap"]) assert.ok(!closesGapsAlone(more), more);
	for (const one of ["close the gap.", "Close the gaps", "Close all the gaps", "Close all gaps please", "Could you please close the gap?", "please close the gap for me", "now close the gap", "Close that gap", "Close up the gap", "close the gap after the first clip", "Close the gap before the last clip", "Close the gap between the clips", "Close the gap between the first and the second clip", "Close the gap between clip 1 and clip 2", "Close the gap between clip 1 and 2", "Remove the black gap", "Remove the empty space between the clips", "Get rid of the gap after the second clip", "Delete the gap in the timeline", "Remove all the gaps in my video", "fill the gap", "there's a gap after the first clip, get rid of it", "There's a gap in the middle, please close it", "I see a black gap between the first and the second clip, please close it", "There are gaps between the clips, remove them", "there are two gaps, close them", "We have a gap at the start, close it", "Cierra los huecos entre los clips", "Cierra el hueco después del primer clip", "Quita el hueco que hay entre los clips", "Hay un hueco después del primer clip, ciérralo", "¿Puedes cerrar el hueco?", "por favor cierra el hueco", "Ferme les trous entre les clips", "Ferme le trou après le premier clip", "Supprime le trou entre le premier et le deuxième clip", "Il y a un trou après le premier clip, ferme-le", "Peux-tu fermer le trou ?", "Chiudi i buchi tra le clip", "Chiudi il buco dopo la prima clip", "Elimina lo spazio vuoto tra le clip", "C'è un buco dopo la prima clip, chiudilo", "Feche os buracos entre os clipes", "Fecha o buraco depois do primeiro clipe", "Tire o espaço vazio entre os clipes", "Tem um buraco depois do primeiro clipe, feche", "क्लिप के बीच की खाली जगह हटा दो", "पहली क्लिप के बाद का गैप बंद करो", "गैप हटा दो", "クリップの間の隙間を詰めて", "最初のクリップの後の隙間をなくして", "すきまを詰めてください", "去掉片段之间的空隙", "把片段之间的空隙去掉", "请关闭第一个片段后面的空隙", "关闭空隙", "Close the gap at 6 seconds", "close the 3 second gap"]) assert.ok(closesGapsAlone(one), one);
	assert.equal(saysOfTheGap("Delete the second clip but leave the gap"), "stay");
	assert.equal(saysOfTheGap("Ripple delete the second clip"), "close");
	assert.equal(saysOfTheGap('Add a title that says "Mind the gap"'), null, "quoted words say nothing of the video");
});

test("one undo takes back all that a message did, and a redo does all of it again", async () => {
	store().createNewProject("Undo", { width: 1080, height: 1920, frameRate: 30 });
	await store().addTrack("video");
	const { project } = store();
	const trackId = project.timeline.tracks.find(({ type }) => type === "video")?.id ?? "";
	const transform = { position: { x: 0, y: 0 }, scale: { x: 1, y: 1 }, rotation: 0, anchor: { x: 0.5, y: 0.5 }, opacity: 1 };
	const clips = [0, 6, 12].map((startTime, i) => ({ id: `clip-${i}`, mediaId: "film", trackId, startTime, duration: 6, inPoint: 0, outPoint: 6, effects: [], audioEffects: [], keyframes: [], volume: 1, transform }));
	useProjectStore.setState({
		project: {
			...project,
			mediaLibrary: { ...project.mediaLibrary, items: [{ id: "film", name: "film.mp4", type: "video", metadata: { width: 1080, height: 1920, duration: 60 }, blob: null, fileHandle: null }] as never },
			timeline: { ...project.timeline, tracks: project.timeline.tracks.map((one) => (one.id === trackId ? { ...one, clips: clips as never } : one)) },
		},
	});
	const now = () => store().project.timeline.tracks.flatMap((one) => one.clips.map(({ id, startTime, duration, speed, reversed }) => ({ id, startTime, duration, speed, reversed })));
	const before = now();

	const step = oneUndoStep();
	// Twice as fast, and the time it leaves cut out: in the same millisecond, undo took the second one back last.
	await step.before("editor_set_speed");
	await tools.editorSetSpeed({ clipId: "clip-0", speed: 2 });
	await step.before("editor_edit_clip");
	await tools.editorEditClip({ op: "rippleDeleteRange", start: 3, end: 6 });
	step.end();
	const after = now();
	assert.deepEqual(after.map(({ startTime, duration, speed }) => [startTime, duration, speed]), [[0, 3, 2], [3, 6, undefined], [9, 6, undefined]]);

	for (let walk = 0; walk < 2; walk++) {
		assert.ok((await store().undo()).success);
		assert.deepEqual(now(), before, "the speed too: the clip had none before");
		assert.ok((await store().redo()).success, "the undo was not recorded as an edit of its own");
		assert.deepEqual(now(), after);
	}

	// The effects are on one of the editor's two histories, the speed on the other, with a copy of the whole clip: undone
	// one history after the other, the first effect came back with the speed, and a redo lost the second.
	const looks = () => store().project.timeline.tracks.flatMap((one) => one.clips.map(({ id, speed, duration, effects }) => ({ id, speed, duration, effects: effects.map(({ type }) => type) })));
	const plain = looks();
	const mixed = oneUndoStep();
	const paste = async (type: string, params: Record<string, number>) => {
		useProjectStore.setState({ copiedEffects: [{ id: type, type, enabled: true, params }] as never });
		await store().pasteEffects("clip-1");
	};
	for (const run of [() => paste("saturation", { value: 0 }), () => tools.editorSetSpeed({ clipId: "clip-1", speed: 0.5 }), () => paste("blur", { radius: 4 })]) {
		await mixed.before("editor_set_effects");
		await run();
	}
	mixed.end();
	const slow = looks();
	assert.deepEqual(slow[1], { id: "clip-1", speed: 0.5, duration: 12, effects: ["saturation", "blur"] });
	for (let walk = 0; walk < 2; walk++) {
		assert.ok((await store().undo()).success);
		assert.deepEqual(looks(), plain, "both effects and the speed between them");
		assert.ok((await store().redo()).success);
		assert.deepEqual(looks(), slow);
	}
	// "Split it and delete the first part": the answer named the part before the cut alone.
	const { clipIds } = (await tools.editorEditClip({ op: "split", clipId: "clip-1", time: 5 })) as { clipIds: string[] };
	assert.deepEqual(clipIds.map((id) => now().find((one) => one.id === id)?.startTime), [3, 5]);

	store().createNewProject("Empty", { width: 1080, height: 1920, frameRate: 30 });
});
