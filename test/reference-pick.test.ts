import assert from "node:assert/strict";
import { test } from "node:test";
import {
	backgroundPlatePrompt,
	placeIntoRoomPrompt,
	placeOntoPhotoPrompt,
	pickBackgroundIndex,
	promoteEmptyPhotos,
	outpaintContinuePrompt,
	promptForPhotoEdit,
	companionStillPrompt,
	cutoutDraw,
	layoutBeside,
	layoutCutouts,
	pickReferencePhotos,
	poseFromLayout,
	poseScore,
	sceneCast,
	separatePersonBoxes,
	splitGeneratePrompt,
} from "../workers/ai-image-video/src/reference-pick.mjs";

test("a named picture wins over a better pose", () => {
	const indexes = pickReferencePhotos({
		prompt: "use picture 2",
		photos: [
			{ index: 0, faceGroup: "a", pose: "upright", setting: "street", faceArea: 100 },
			{ index: 1, faceGroup: "a", pose: "reclining", setting: "bedroom", faceArea: 10 },
		],
	});
	assert.deepEqual(indexes, [1]);
});

test("same face keeps the pose that fits before the closer background", () => {
	const indexes = pickReferencePhotos({
		prompt: "talking on the street",
		photos: [
			{
				index: 0,
				faceGroup: "a",
				pose: "reclining",
				setting: "street",
				faceArea: 500,
			},
			{
				index: 1,
				faceGroup: "a",
				pose: "upright",
				setting: "bedroom",
				faceArea: 20,
			},
		],
	});
	assert.deepEqual(indexes, [1]);
});

test("when poses match, the closer background wins", () => {
	const indexes = pickReferencePhotos({
		prompt: "talking on the street",
		photos: [
			{ index: 0, faceGroup: "a", pose: "upright", setting: "bedroom", faceArea: 400 },
			{ index: 1, faceGroup: "a", pose: "upright", setting: "street", faceArea: 40 },
		],
	});
	assert.deepEqual(indexes, [1]);
});

test("a larger face breaks a tie", () => {
	const indexes = pickReferencePhotos({
		prompt: "talking on the street",
		photos: [
			{ index: 0, faceGroup: "a", pose: "upright", setting: "street", faceArea: 10 },
			{ index: 1, faceGroup: "a", pose: "upright", setting: "street", faceArea: 80 },
		],
	});
	assert.deepEqual(indexes, [1]);
});

test("two different people are both kept", () => {
	const indexes = pickReferencePhotos({
		prompt: "talking on the street",
		photos: [
			{ index: 0, faceGroup: "a", pose: "upright", setting: "street", faceArea: 40 },
			{ index: 1, faceGroup: "b", pose: "upright", setting: "street", faceArea: 40 },
		],
	});
	assert.deepEqual(indexes, [0, 1]);
});

test("a scene prompt does not ask the same-size edit to build the street", async () => {
	const { splitGeneratePrompt } = await import("../workers/ai-image-video/src/reference-pick.mjs");
	const split = splitGeneratePrompt(
		"She is wearing a blue jacket. She is talking to the other person on the street.",
	);
	assert.match(split.edit, /blue jacket/);
	assert.doesNotMatch(split.edit, /street/);
	assert.match(split.background, /street/);
	assert.doesNotMatch(split.background, /No people/);
	assert.doesNotMatch(split.background, /talking/);
	const cake = splitGeneratePrompt("She is holding and eating a cupcake.");
	assert.match(cake.edit, /cupcake/);
	const tray = splitGeneratePrompt("The tray of donuts beside her is a tray of lemon bars.");
	assert.match(tray.edit, /lemon bars/);
	const shop = splitGeneratePrompt("She is at a coffee shop on the rooftop.");
	assert.match(shop.background, /coffee shop/);
	assert.match(shop.background, /rooftop/);
	// Job e6d9392e: "at the camera" was read as a place and the background became "a wide photograph of a camera".
	assert.doesNotMatch(splitGeneratePrompt("She smiles at the camera.").background, /camera/);
	assert.doesNotMatch(splitGeneratePrompt("She is looking at the door.").background, /door/);
	const room = splitGeneratePrompt("Put her in a blue room");
	assert.match(room.edit, /blue room/);
	assert.match(room.background, /room/);
	const streetOnly = splitGeneratePrompt("She is talking to the other person on the street.");
	assert.match(streetOnly.edit, /talking/);
	assert.match(streetOnly.edit, /street/);
	assert.doesNotMatch(split.edit, /another person/i);
	const again = splitGeneratePrompt(
		`${split.edit} Picture 1 is the photo to edit. Copy that silhouette, volume, and weight. Change only what the prompt names. Do not stand them up, do not move them, and do not replace the room.`,
	);
	assert.equal(again.edit.split("Picture 1 is the photo to edit").length - 1, 0);
	assert.equal(again.edit.split("another person").length - 1, 0);
	assert.match(again.edit, /blue jacket/);
	const interview = splitGeneratePrompt(
		"The woman from Picture 1 is interviewing the woman from Picture 2 on a street.",
	);
	assert.match(interview.edit, /each person from their own photo/);
	assert.match(interview.background, /street/);
	assert.doesNotMatch(interview.edit, /street/);
	assert.doesNotMatch(interview.edit, /do not add/i);
	assert.doesNotMatch(interview.edit, /another person/i);
	const beside = splitGeneratePrompt("Another woman is standing next to her.");
	assert.doesNotMatch(beside.edit, /another woman/i);
	assert.match(beside.edit, /Keep this person/);
});

test("one avatar talking to someone else invents that second adult", async () => {
	const { inventedCompanion, companionStillPrompt } = await import(
		"../workers/ai-image-video/src/reference-pick.mjs"
	);
	assert.equal(inventedCompanion("She is talking to a woman on the street."), "woman");
	assert.equal(inventedCompanion("Use picture 2 on the street."), null);
	assert.equal(inventedCompanion("Use picture 2, talking to a woman on the street."), "woman");
	assert.equal(inventedCompanion("She is talking to a child."), null);
	const { sceneCast } = await import("../workers/ai-image-video/src/reference-pick.mjs");
	const crowd = sceneCast("She is on the street with a dog and a crowd, talking to two women.", 1);
	assert.deepEqual(crowd.people, ["women", "women"]);
	assert.match(crowd.extras, /dog/);
	assert.equal(crowd.crowd, 5);
	assert.doesNotMatch(crowd.extras, /crowd/);
	const total = sceneCast("Three people on the street.", 1);
	assert.equal(total.people.length, 2);
	assert.equal(sceneCast("3 people on the street.", 1).people.length, 2);
	assert.match(companionStillPrompt("a woman", 0), /One adult/);
	assert.match(companionStillPrompt("a woman", 0), /a woman/);
	assert.notEqual(companionStillPrompt("woman", 0), companionStillPrompt("woman", 1));
	const teen = sceneCast("She is on the street with a teenager and a dog.", 1);
	assert.equal(teen.people.length, 0);
	assert.match(teen.extras, /dog/);
	assert.doesNotMatch(teen.extras, /teenager/);
	const jacket = sceneCast("She is wearing a blue jacket.", 1);
	assert.equal(jacket.extras, "");
	assert.equal(jacket.people.length, 0);
});

test("9:16 lying down is not an upright talking pose", () => {
	assert.equal(
		poseFromLayout({
			person: { x: 0, y: 400, width: 500, height: 200 },
			face: { x: 200, y: 420, width: 40, height: 40 },
			frameW: 512,
			frameH: 768,
		}),
		"reclining",
	);
	assert.equal(poseScore("reclining", "upright"), 0);
	assert.equal(poseScore("upright", "upright"), 2);
});

test("a dog or a crowd is not cancelled by no people", () => {
	const plate = backgroundPlatePrompt(
		"A wide photograph of a street. No people. Continue the floor, furniture, and light.",
		"a dog, a crowd of people in the distance",
	);
	assert.match(plate, /dog/);
	assert.match(plate, /crowd/);
	assert.doesNotMatch(plate, /No people/);
	const empty = backgroundPlatePrompt(
		"A wide photograph of a street. Continue the floor, furniture, and light.",
		"",
	);
	assert.doesNotMatch(empty, /No people/);
	assert.doesNotMatch(empty, /do not add/i);
	assert.match(empty, /foreground empty/);
	assert.equal(
		outpaintContinuePrompt("She is on the street.", "A wide photograph of a street."),
		"Continue this photo outward. Same street, same light.",
	);
	assert.equal(
		outpaintContinuePrompt("Copy the silhouette, volume, and weight of the woman.", ""),
		"Continue this photo outward. Same surface, same light.",
	);
	assert.doesNotMatch(
		outpaintContinuePrompt("She is at the beach.", ""),
		/wall/,
	);
	assert.match(outpaintContinuePrompt("She is at the beach.", ""), /beach/);
	const into = placeIntoRoomPrompt(
		"She is sitting on a couch in the living room.",
		"A wide photograph of a living room with a couch. No people.",
	);
	assert.match(into, /Picture 1 is the empty room/);
	assert.match(into, /Picture 2 is the only person/);
	assert.match(into, /sitting on a couch/);
	assert.match(into, /Do not copy Picture 2's background/);
	assert.doesNotMatch(into, /Keep that background/);
	assert.match(placeOntoPhotoPrompt("She is sitting on the bench."), /Picture 1 is the place/);
	assert.match(placeOntoPhotoPrompt("She is sitting on the bench."), /on the seat already in Picture 1/);
	assert.match(
		placeOntoPhotoPrompt("Both are standing on their feet and facing one another."),
		/standing on their feet/,
	);
	assert.doesNotMatch(
		placeOntoPhotoPrompt("Both are standing on their feet and facing one another."),
		/on the seat/,
	);
	assert.match(placeOntoPhotoPrompt(""), /Do not add a room/);
	const benchPlace = splitGeneratePrompt("There are donuts on the bench next to her in the park.");
	assert.match(benchPlace.background, /ground, the path, and the daylight/);
	assert.doesNotMatch(benchPlace.background, /floor, furniture/);
	assert.doesNotMatch(benchPlace.edit, /background unchanged/);
	const bedroomPlace = splitGeneratePrompt("She is wearing a red dress in her bedroom.");
	assert.match(bedroomPlace.background, /floor, furniture/);
	assert.equal(pickBackgroundIndex(["person", "plate"], "put her on the bench"), 1);
	assert.equal(pickBackgroundIndex(["person", "person"], "both of them"), null);
	assert.equal(
		pickBackgroundIndex(["plate", "person", "plate"], "use picture 1 as the park"),
		0,
	);
	assert.equal(pickBackgroundIndex(["plate", "person", "plate"], "she is sitting"), 2);
	assert.deepEqual(promoteEmptyPhotos(["person", "noface"]), ["person", "plate"]);
	assert.deepEqual(promoteEmptyPhotos(["noface", "noface"]), ["noface", "noface"]);
	assert.doesNotMatch(
		placeOntoPhotoPrompt("Keep this person and the background unchanged."),
		/background unchanged/,
	);
	const bench = splitGeneratePrompt("She is sitting on the bench in picture 2.");
	assert.match(bench.edit, /sitting on the bench/);
	assert.match(bench.edit, /each person from their own photo/);
	const bedroom = promptForPhotoEdit(
		"She is in her bedroom.",
		"Keep this person and the background unchanged. Do not replace the room.",
	);
	assert.match(bedroom, /bedroom/);
	assert.doesNotMatch(bedroom, /do not replace the room/i);
	assert.doesNotMatch(bedroom, /background unchanged/i);
});

test("people are sized to their body and kept inside the frame", () => {
	const frameW = 2352;
	const frameH = 1344;
	const standing = {
		x: 80,
		y: 20,
		width: 420,
		height: 1280,
		frameW: 768,
		frameH: 1344,
	};
	const seated = {
		x: 40,
		y: 280,
		width: 520,
		height: 700,
		frameW: 768,
		frameH: 1344,
	};
	const crop = {
		x: 0,
		y: 0,
		width: 800,
		height: 1000,
		frameW: 800,
		frameH: 1000,
	};
	const pair = layoutCutouts(frameW, frameH, [standing, standing]);
	assert.equal(pair.length, 2);
	assert.ok(pair[0].height > frameH * 0.65);
	assert.equal(pair[0].y + pair[0].height, pair[1].y + pair[1].height);
	assert.ok(pair[1].x >= pair[0].x + pair[0].width);
	assert.ok(pair[1].x + pair[1].width <= frameW);

	const mixed = layoutCutouts(frameW, frameH, [standing, seated, crop]);
	assert.ok(mixed[1].height < mixed[0].height);
	assert.equal(mixed[1].y + mixed[1].height, mixed[0].y + mixed[0].height);
	assert.ok(mixed[2].height < mixed[1].height);
	assert.ok(mixed[2].y < mixed[1].y);

	const far = {
		x: 400,
		y: 80,
		width: 180,
		height: 400,
		frameW: 1920,
		frameH: 1080,
	};
	const depth = layoutCutouts(frameW, frameH, [standing, far]);
	assert.ok(depth[1].height < depth[0].height);
	assert.ok(depth[1].y + depth[1].height < depth[0].y + depth[0].height);

	const wide = layoutCutouts(
		900,
		700,
		Array.from({ length: 6 }, () => standing),
	);
	assert.equal(wide.length, 6);
	for (let i = 0; i < wide.length; i++) {
		assert.ok(wide[i].x >= 0);
		assert.ok(wide[i].x + wide[i].width <= 900);
		assert.ok(wide[i].y >= 0);
		assert.ok(wide[i].y + wide[i].height <= 700);
		if (i > 0) assert.ok(wide[i].x >= wide[i - 1].x + wide[i - 1].width);
	}

	const alone = layoutCutouts(2400, frameH, [
		{ x: 0, y: 10, width: 200, height: 1200, frameW: 1000, frameH: 1344 },
	]);
	assert.ok(alone[0].x + alone[0].width / 2 < 2400 * 0.4);
});

test("two people in one photo stay separate and a dog photo is not a person", () => {
	const boxes = separatePersonBoxes(
		[
			{ label: "person", box: { x: 10, y: 20, width: 100, height: 300 } },
			{ label: "person", box: { x: 400, y: 30, width: 120, height: 320 } },
			{ label: "dog", box: { x: 30, y: 200, width: 80, height: 60 } },
		],
		768,
		1344,
	);
	assert.equal(boxes.length, 2);
	assert.equal(
		separatePersonBoxes([{ label: "dog", box: { x: 10, y: 10, width: 80, height: 80 } }], 400, 400).length,
		0,
	);
});

test("counts digits, her friend, and with him, and keeps a jacket off the cast", async () => {
	const { sceneCast, requestedPosture, companionStillPrompt, cutoutDraw, layoutBeside } = await import(
		"../workers/ai-image-video/src/reference-pick.mjs"
	);
	const women = sceneCast("2 women on the street.", 1);
	assert.equal(women.people.length, 2);
	const friend = sceneCast("She is talking to her friend on the street.", 1);
	assert.ok(friend.people.includes("friend"));
	const him = sceneCast("She is on the street with him.", 1);
	assert.equal(him.people.length, 1);
	const jacket = sceneCast("She is with her blue jacket.", 1);
	assert.equal(jacket.people.length, 0);
	assert.equal(requestedPosture("She is sitting on the street."), "seated");
	assert.match(companionStillPrompt("a woman", 0, "seated"), /sitting/);
	const standing = cutoutDraw(
		{ x: 40, y: 10, width: 400, height: 1200, frameW: 768, frameH: 1344 },
		1344,
	);
	const dog = cutoutDraw(
		{ x: 40, y: 800, width: 400, height: 300, frameW: 768, frameH: 1344, kind: "animal" },
		1344,
	);
	assert.ok(dog.drawH < standing.drawH * 0.7);
	const grounded = cutoutDraw(
		{ x: 40, y: 40, width: 400, height: 1100, frameW: 768, frameH: 1344 },
		1344,
	);
	assert.equal(grounded.anchor, "feet");
	assert.equal(grounded.depth, 1);
	assert.ok(grounded.drawH > 1344 * 0.6);
	const beside = layoutBeside(2000, 1344, [
		{ x: 0, y: 0, width: 400, height: 1200, frameW: 768, frameH: 1344 },
	], 0.2);
	assert.ok(beside[0].x > 2000 * 0.4);
	const { requiredText, layoutCrowd } = await import("../workers/ai-image-video/src/reference-pick.mjs");
	assert.deepEqual(requiredText('A sign that says OPEN. She holds "Lemon Bars".'), [
		"Lemon Bars",
		"OPEN",
	]);
	const { textAnchor } = await import("../workers/ai-image-video/src/reference-pick.mjs");
	assert.equal(textAnchor("bottom"), 0.62);
	assert.equal(textAnchor("middle"), 0.42);
	assert.equal(textAnchor("top"), 0.04);
	const back = layoutCrowd(2000, 1000, 5);
	assert.equal(back.length, 5);
	assert.ok(back[0].y < 200);
	assert.ok(back[0].y + back[0].height < 400);
});
