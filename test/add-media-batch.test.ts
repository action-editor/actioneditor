/**
 * editor_add_media items[]: the layout of a batch, before anything is fetched.
 *
 * A 54-slide video took 54 calls, and each image add made its own track. The
 * plan gives each item the call's values where it names none, chains starts so
 * a slideshow is a list of srcs, and keeps a kind on one track unless two of
 * its items overlap.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { editorTools } from "../lib/mcp/tools/editor";
import {
	ADD_MEDIA_MAX_ITEMS,
	planAddMediaBatch,
} from "../packages/actioneditor-editor/services/add-media-batch";

test("a list of srcs becomes back-to-back clips on one lane", () => {
	const plan = planAddMediaBatch({
		kind: "image",
		duration: 4,
		fadeIn: 0.5,
		fadeOut: 0.5,
		items: [{ src: "https://x/a.png" }, { src: "https://x/b.png" }, "https://x/c.png"],
	});
	assert.deepEqual(plan.failed, []);
	assert.deepEqual(
		plan.items.map((i) => [i.src, i.start, i.duration, i.lane]),
		[
			["https://x/a.png", 0, 4, 0],
			["https://x/b.png", 4, 4, 0],
			["https://x/c.png", 8, 4, 0],
		],
	);
	// Each item is a complete single-add call, without the list it came from.
	assert.equal(plan.items[1].args.fadeIn, 0.5);
	assert.equal(plan.items[1].args.kind, "image");
	assert.equal(plan.items[1].args.src, "https://x/b.png");
	assert.equal(plan.items[1].args.start, 4);
	assert.ok(!("items" in plan.items[1].args));
});

test("an item's own values win, and the chain carries on from it", () => {
	const plan = planAddMediaBatch({
		kind: "image",
		start: 10,
		duration: 5,
		fadeIn: 0.5,
		items: [
			{ src: "a" },
			{ src: "b", duration: 2, fadeIn: 0 },
			{ src: "c", start: 30 },
			{ src: "d" },
		],
	});
	assert.deepEqual(
		plan.items.map((i) => [i.start, i.duration]),
		[
			[10, 5],
			[15, 2],
			[30, 5],
			[35, 5],
		],
	);
	assert.equal(plan.items[1].args.fadeIn, 0);
	assert.equal(plan.items[2].args.fadeIn, 0.5);
});

test("each kind keeps its own lane and its own clock", () => {
	const plan = planAddMediaBatch({
		kind: "image",
		duration: 5,
		items: [
			{ src: "s1" },
			{ src: "voice", kind: "audio", duration: 12 },
			{ src: "s2" },
			{ src: "music", kind: "audio" },
		],
	});
	assert.deepEqual(
		plan.items.map((i) => [i.kind, i.start, i.duration, i.lane]),
		[
			["image", 0, 5, 0],
			["audio", 0, 12, 0],
			["image", 5, 5, 0],
			["audio", 12, 5, 0],
		],
	);
});

test("two items of a kind that overlap go on separate lanes", () => {
	const plan = planAddMediaBatch({
		kind: "image",
		duration: 5,
		items: [
			{ src: "bg", start: 0, duration: 20 },
			{ src: "logo", start: 2 },
			{ src: "after", start: 20 },
		],
	});
	assert.deepEqual(
		plan.items.map((i) => i.lane),
		[0, 1, 0],
	);
	// A named track is the caller's choice: no lane is worked out for it.
	const named = planAddMediaBatch({
		kind: "image",
		trackId: "t1",
		items: [{ src: "a" }, { src: "b", trackId: "t2" }, { src: "c" }],
	});
	assert.deepEqual(
		named.items.map((i) => [i.args.trackId, i.start]),
		[
			["t1", 0],
			["t2", 0],
			["t1", 5],
		],
	);
});

test("a bad item is reported and the rest are kept", () => {
	const plan = planAddMediaBatch({
		kind: "image",
		items: [{ src: "a" }, { start: 3 }, { url: "https://x/c.png" }, { src: "d", kind: "gif" }, 7],
	});
	assert.deepEqual(
		plan.items.map((i) => i.index),
		[0, 2],
	);
	assert.equal(plan.items[1].src, "https://x/c.png", "url is read as src");
	assert.equal(plan.items[1].start, 5, "a refused item takes no time on the lane");
	assert.deepEqual(
		plan.failed.map((f) => f.index),
		[1, 3, 4],
	);
	assert.throws(
		() => planAddMediaBatch({ kind: "image", items: Array(ADD_MEDIA_MAX_ITEMS + 1).fill({ src: "a" }) }),
		/at most 60/,
	);
});

test("the tool's schema offers the batch and the fades", () => {
	const tool = editorTools.find((t) => t.name === "editor_add_media");
	assert.ok(tool);
	const props = tool.inputSchema.properties as Record<string, { maxItems?: number }>;
	assert.ok(props.fadeIn && props.fadeOut);
	assert.equal(props.items.maxItems, ADD_MEDIA_MAX_ITEMS);
	// src is no longer required by the schema (items stands in for it).
	assert.deepEqual(tool.inputSchema.required, ["kind"]);
	// The strict output schema still gets a top-level clipId and trackId.
	const out = JSON.stringify(tool.outputSchema);
	assert.ok(out.includes('"clipId"') && out.includes('"trackId"'));
});
