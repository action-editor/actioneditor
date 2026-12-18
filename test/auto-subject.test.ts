import assert from "node:assert/strict";
import { test } from "node:test";
import { autoSubjectPath, subjectAt } from "../lib/source/vision/auto-subject";
import { AUTO_CHOICE, cropAround, reframeOptions } from "../lib/source/vision/reframe-options";

const FRAME = { width: 1920, height: 1080 };
const TALL = { width: 1080, height: 1920 };
const face = (tSec: number, x: number, size = 200) => ({ tSec, box: { x, y: 300, width: size, height: size } }) as never;
const thing = (tSec: number, label: string, x: number, score = 0.9, size = 300) => ({ tSec, label, score, box: { x, y: 400, width: size, height: size } }) as never;

test("the automatic window stays on one person as they move and slides between stills", () => {
	const path = autoSubjectPath({ faces: [face(0, 400), face(2, 500), face(4, 600)], objects: [] });
	assert.equal(path.length, 3);
	assert.ok(path.every((p) => p.face));
	const mid = subjectAt(path, 1);
	assert.equal(mid?.box.x, 450, "halfway between two stills of the same face");
	const a = cropAround(subjectAt(path, 0)!.box, FRAME, TALL, true);
	const b = cropAround(subjectAt(path, 4)!.box, FRAME, TALL, true);
	assert.ok(b.x > a.x, "the window moves with the face");
	assert.equal(Math.round(a.width), Math.round((1080 * 1080) / 1920), "and keeps the picked shape");
});

test("it keeps the person it is on when a second face appears, and cuts instead of flying to a new subject", () => {
	const path = autoSubjectPath({ faces: [face(0, 300), face(2, 320), face(2, 1400, 320), face(4, 1400, 320)], objects: [] });
	assert.equal(path[1].box.x, 320, "a bigger face elsewhere does not take the window");
	assert.equal(path[2].box.x, 1400, "it moves on when its person is gone");
	assert.equal(subjectAt(path, 3)?.box.x, 320, "and holds until the cut rather than sliding across the picture");
});

test("whoever is talking wins, then a face, then a person, then the surest thing", () => {
	const faces = [face(0, 300), face(0, 1400)];
	const talking = autoSubjectPath({ faces, objects: [] }, [{ start: 0, voice: 1, box: { x: 1390, y: 300, width: 200, height: 200 } }]);
	assert.equal(talking[0].box.x, 1400, "the talking face, where it is on this still");
	const person = autoSubjectPath({ faces: [], objects: [thing(0, "chair", 100, 0.95), thing(0, "person", 900, 0.6)] });
	assert.equal(person[0].box.x, 900);
	assert.equal(person[0].face, false);
	const object = autoSubjectPath({ faces: [], objects: [thing(0, "chair", 100, 0.4), thing(0, "laptop", 1200, 0.9)] });
	assert.equal(object[0].box.x, 1200);
	assert.equal(subjectAt([], 3), null);
});

test("automatic is offered first, in the picked shape, and is centred when nothing was found", () => {
	const base = { frame: FRAME, target: TALL, t: 0, faces: [], objects: [], text: [], nearFaces: [], nearObjects: [] };
	const none = reframeOptions({ ...base, auto: null }).options[0];
	assert.equal(none.choice.id, AUTO_CHOICE.id);
	assert.ok(none.crop.width < FRAME.width, "a window, never the whole picture with bars");
	assert.equal(Math.round(none.crop.x + none.crop.width / 2), 960);
	const on = reframeOptions({ ...base, auto: { box: { x: 1500, y: 300, width: 200, height: 200 }, face: true } }).options[0];
	assert.ok(on.crop.x > none.crop.x);
	assert.notEqual(reframeOptions(base).options[0].choice.mode, "auto", "only where the caller tracks a subject");
});
