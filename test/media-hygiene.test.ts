/**
 * A failed generation must not be permanent. It leaves a MediaItem with no blob
 * and no worker; showing it for the session is useful, saving it is not. These
 * tests pin which items get stripped, which survive, and that both the save and
 * load boundaries actually call the stripper.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import type {
	MediaItem,
	Project,
} from "../packages/actioneditor-core/src/types/project";
import {
	deadPlaceholderIds,
	isDeadGenerationPlaceholder,
	stripDeadPlaceholders,
} from "../packages/actioneditor-editor/services/media-hygiene";
import { readSource } from "./helpers/read-source";
const ROOT = process.cwd();
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

function media(over: Partial<MediaItem> & { id: string }): MediaItem {
	return {
		name: "item",
		type: "image",
		fileHandle: null,
		blob: null,
		metadata: {
			duration: 0,
			width: 512,
			height: 512,
			frameRate: 0,
			codec: "",
			sampleRate: 0,
			channels: 0,
			fileSize: 0,
		},
		thumbnailUrl: null,
		waveformData: null,
		...over,
	} as MediaItem;
}

function project(items: MediaItem[], clipMediaIds: string[] = []): Project {
	return {
		id: "p1",
		name: "P",
		createdAt: 0,
		modifiedAt: 0,
		settings: { width: 1080, height: 1920, frameRate: 30 },
		mediaLibrary: { items },
		timeline: {
			duration: 0,
			tracks: [
				{
					id: "t1",
					type: "video",
					name: "V1",
					clips: clipMediaIds.map((mediaId, i) => ({
						id: `c${i}`,
						mediaId,
						trackId: "t1",
						startTime: i,
						duration: 1,
						inPoint: 0,
						outPoint: 1,
					})),
					transitions: [],
					locked: false,
					hidden: false,
					muted: false,
					solo: false,
				},
			],
		},
	} as unknown as Project;
}

test("a failed generation is dead; a real asset is not", () => {
	assert.equal(
		isDeadGenerationPlaceholder(
			media({ id: "failed", isPlaceholder: true, generationError: true }),
		),
		true,
	);
	assert.equal(
		isDeadGenerationPlaceholder(
			media({ id: "pending", isPlaceholder: true, isPending: true }),
		),
		true,
		"a pending slot is worse to persist than a failed one — on reload it lies",
	);
	assert.equal(
		isDeadGenerationPlaceholder(media({ id: "real", isPlaceholder: false })),
		false,
	);
});

test("a relinkable local import survives, even though it is a placeholder", () => {
	// loadProject restores these from a saved FileSystemFileHandle. Stripping them
	// would delete the user's own footage from the library.
	const item = media({
		id: "relink",
		isPlaceholder: true,
		sourceFile: { name: "clip.mp4", size: 10, lastModified: 0 },
	});
	assert.equal(isDeadGenerationPlaceholder(item), false);
	assert.equal(
		stripDeadPlaceholders(project([item])).mediaLibrary.items.length,
		1,
	);
});

test("a placeholder with somewhere to fetch bytes from survives", () => {
	// bindClipMergeField marks an item as a placeholder with a token URL so the
	// export resolves it per-row. It is not a dead generation.
	const item = media({
		id: "merge",
		isPlaceholder: true,
		isPending: true,
		originalUrl: "{{ROW_VIDEO}}",
	});
	assert.equal(isDeadGenerationPlaceholder(item), false);
});

test("stripping removes the item and any clip pointing at it", () => {
	const before = project(
		[
			media({ id: "good", isPlaceholder: false }),
			media({ id: "failed", isPlaceholder: true, generationError: true }),
		],
		["good", "failed"],
	);
	assert.deepEqual(deadPlaceholderIds(before), ["failed"]);

	const after = stripDeadPlaceholders(before);
	assert.deepEqual(
		after.mediaLibrary.items.map((i) => i.id),
		["good"],
	);
	assert.deepEqual(
		after.timeline.tracks[0].clips.map((c) => c.mediaId),
		["good"],
		"a clip pointing at media that cannot exist is a hole, not a keepsake",
	);
	assert.notEqual(after, before);
});

test("a clean project is returned untouched, so saves don't churn", () => {
	const before = project(
		[media({ id: "good", isPlaceholder: false })],
		["good"],
	);
	assert.equal(stripDeadPlaceholders(before), before);
	assert.deepEqual(deadPlaceholderIds(before), []);
});

test("an un-generated talking-portrait slot is spared", () => {
	// Same reasoning as the AI Scene case below, and it is what makes Abort safe
	// in the inspector: the block stays, the recipe stays, Generate refills it.
	const portrait = project(
		[media({ id: "portrait", isPlaceholder: true, isPending: true })],
		["portrait"],
	);
	(portrait as unknown as { _shotstack: unknown })._shotstack = {
		merge: [
			{
				find: "__OPENREEL_EXT__",
				replace: JSON.stringify({
					v: 1,
					talkingPortraits: { c0: { script: "hello", voiceId: "af_heart" } },
				}),
			},
		],
	};

	assert.deepEqual(deadPlaceholderIds(portrait), []);
});

test("an un-generated AI Scene / AI Image slot is spared", () => {
	// A recipe slot is indistinguishable from a failed generation by its media
	// item alone — placeholder, pending, no blob, no URL. What makes it alive is
	// the recipe next to it: Generate refills it. Stripping it at save meant an
	// AI Scene added and left overnight came back empty, minus its prompt.
	const scene = project(
		[
			media({ id: "hop", isPlaceholder: true, isPending: true }),
			media({ id: "orphan", isPlaceholder: true, isPending: true }),
		],
		["hop", "orphan"],
	);
	(scene as unknown as { _shotstack: unknown })._shotstack = {
		merge: [
			{
				find: "__OPENREEL_EXT__",
				replace: JSON.stringify({
					v: 1,
					aiScenes: {
						s1: {
							id: "s1",
							mode: "t2v",
							clipIds: ["c0"],
							segments: [
								{ clipId: "c0", motionPrompt: "push in", durationSec: 5 },
							],
						},
					},
				}),
			},
		],
	};

	assert.deepEqual(deadPlaceholderIds(scene), ["orphan"]);
	const after = stripDeadPlaceholders(scene);
	assert.deepEqual(
		after.timeline.tracks[0].clips.map((c) => c.mediaId),
		["hop"],
		"the hop the user is about to generate must outlive the save",
	);
});

test("both boundaries call the stripper", () => {
	const store = readSource("packages/actioneditor-editor/stores/project-store.ts");
	assert.ok(
		/getAutoSaveProject\(\)[\s\S]{0,600}stripDeadPlaceholders\(project\)/.test(
			store,
		),
		"auto-save strips, so a failure never reaches the recovery snapshot",
	);
	assert.ok(
		/deadPlaceholderIds\(fixedProject\)[\s\S]{0,300}stripDeadPlaceholders\(fixedProject\)/.test(
			store,
		),
		"load strips too, so snapshots written before this change get cleaned",
	);
});

// The talking portrait is not in this list: it reserves a *clip*, not a bare
// library slot, so aborting leaves the block and its recipe in place to
// regenerate from — see the talking-portrait case above.
// Local image generation is not in this list either, and for a different
// reason: Generate Image's Local tab saves to a storage folder rather than
// reserving a library placeholder, so there is no slot to drop. Its result
// reaches the library through the explicit "Add to project" action instead.
test("aborting a generation drops the slot it reserved", () => {
	for (const file of ["packages/actioneditor-editor/editor/browser-i2v/BrowserI2VPanel.tsx"]) {
		const source = read(file);
		assert.ok(/pendingIdRef/.test(source), `${file} tracks the reserved slot`);
		assert.ok(
			/pendingIdRef\.current = null;\s*\n\s*if \(pendingId\)[\s\S]{0,80}deleteMedia\(pendingId\)/.test(
				source,
			),
			`${file} deletes the placeholder on abort`,
		);
		// A finished run must clear the ref, or a later abort would delete a real asset.
		assert.ok(
			/replacePlaceholderMedia\([\s\S]{0,80}\);\s*\n\s*pendingIdRef\.current = null;/.test(
				source,
			),
			`${file} clears the ref on success`,
		);
	}
});

console.log("media-hygiene tests passed");
