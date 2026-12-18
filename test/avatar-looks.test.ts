/**
 * Look-tag vision writeback stays on the still URL and never fills physique.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { APPEARANCE_JOB_AVATAR_ARG, syncAvatarAppearanceFromJob } from "../lib/avatar/appearance";
import {
	AVATAR_LOOKS_JOB_ARG,
	AVATAR_LOOKS_QUESTION,
	inFlightLookUrls,
	looksTagsFromVisionResult,
	looksTargetFromArgs,
	aliasMapFromRefs,
	markByteDuplicates,
	nextUntaggedLooks,
	resolveMediaUrl,
	rewriteExactUrls,
	syncAvatarLooksFromJob,
} from "../lib/avatar/looks";

test("look tags parse from a vision JSON answer and lowercase color", () => {
	const tags = looksTagsFromVisionResult({
		structured: {
			answer: '{"top":"t-shirt","topColor":"Green","build":80,"action":"standing"}',
		},
	});
	assert.equal(tags?.top, "t-shirt");
	assert.equal(tags?.topColor, "green");
	assert.equal(tags?.build, 80);
	assert.equal(tags?.action, "standing");
	assert.equal(looksTagsFromVisionResult({ structured: { minor: true, answer: "{}" } }), null, "an empty object has no tags");
	assert.equal(
		looksTagsFromVisionResult({ text: '{"top":"dress","topColor":"red"}', structured: { minor: true, answer: "" } })?.top,
		"dress",
		"an older minor flag no longer hides the tags",
	);
	assert.doesNotMatch(AVATAR_LOOKS_QUESTION, /child/i);
});

test("look target is not the appearance arg", () => {
	const args = {
		[AVATAR_LOOKS_JOB_ARG]: { avatarId: "av", stillUrl: "https://cdn/a.jpg" },
	};
	assert.deepEqual(looksTargetFromArgs(args), { avatarId: "av", stillUrl: "https://cdn/a.jpg" });
	assert.equal(
		looksTargetFromArgs({ ...args, [APPEARANCE_JOB_AVATAR_ARG]: "av" }),
		null,
	);
	assert.equal(args[APPEARANCE_JOB_AVATAR_ARG as keyof typeof args], undefined);
});

test("next untagged skips duplicates, inspected, and in-flight", () => {
	const refs = [
		{ url: "https://cdn/dup.jpg", duplicateOf: "https://cdn/a.jpg" },
		{ url: "https://cdn/done.jpg", inspectedAt: "2026-09-21T00:00:00Z", top: "tee" },
		{ url: "https://cdn/fly.jpg" },
		{ url: "https://cdn/next.jpg" },
	];
	const got = nextUntaggedLooks(refs, new Set(["https://cdn/fly.jpg"]), 50);
	assert.deepEqual(got.map((r) => r.url), ["https://cdn/next.jpg"]);
	assert.equal(nextUntaggedLooks(refs, new Set(), 1)[0]?.url, "https://cdn/fly.jpg");
});

test("next untagged skips the character GLB, which ffmpeg cannot read", () => {
	const refs = [
		{ url: "https://cdn/fleet/u/mesh.glb", name: "3D character" },
		{ url: "https://cdn/fleet/u/rig", kind: "model" as const },
		{ url: "https://cdn/still.jpg" },
	];
	assert.deepEqual(
		nextUntaggedLooks(refs, new Set(), 50).map((r) => r.url),
		["https://cdn/still.jpg"],
	);
});

test("in-flight urls are pending looks jobs for this avatar", () => {
	const urls = inFlightLookUrls(
		[
			{
				status: "pending",
				args: { [AVATAR_LOOKS_JOB_ARG]: { avatarId: "av", stillUrl: "https://cdn/a.jpg" } },
			},
			{
				status: "done",
				args: { [AVATAR_LOOKS_JOB_ARG]: { avatarId: "av", stillUrl: "https://cdn/b.jpg" } },
			},
			{
				status: "running",
				args: { [AVATAR_LOOKS_JOB_ARG]: { avatarId: "other", stillUrl: "https://cdn/c.jpg" } },
			},
		],
		"av",
	);
	assert.deepEqual([...urls], ["https://cdn/a.jpg"]);
});

test("byte duplicates hide behind the pinned still and rewrite exact urls", () => {
	const marked = markByteDuplicates([
		{ url: "https://cdn/a.jpg", contentHash: "same" },
		{ url: "https://cdn/b.jpg", contentHash: "same", pinned: true },
		{ url: "https://cdn/c.jpg", contentHash: "other" },
	]);
	assert.equal(marked[0]?.duplicateOf, "https://cdn/b.jpg");
	assert.equal(marked[1]?.duplicateOf, undefined);
	assert.equal(marked[2]?.duplicateOf, undefined);
	const popular = markByteDuplicates(
		[
			{ url: "https://cdn/early.jpg", contentHash: "same" },
			{ url: "https://cdn/used.jpg", contentHash: "same" },
		],
		new Map([["https://cdn/used.jpg", 3]]),
	);
	assert.equal(popular[0]?.duplicateOf, "https://cdn/used.jpg");
	assert.equal(popular[1]?.duplicateOf, undefined);
	const edit = {
		asset: { src: "https://cdn/a.jpg" },
		note: "prefix https://cdn/a.jpg suffix",
	};
	const next = rewriteExactUrls(edit, new Map([["https://cdn/a.jpg", "https://cdn/b.jpg"]])) as {
		asset: { src: string };
		note: string;
	};
	assert.equal(next.asset.src, "https://cdn/b.jpg");
	assert.equal(next.note, "prefix https://cdn/a.jpg suffix");
	const aliases = aliasMapFromRefs([
		{ url: "https://cdn/a.jpg", duplicateOf: "https://cdn/b.jpg" },
		{ url: "https://cdn/b.jpg", duplicateOf: "https://cdn/c.jpg" },
	]);
	assert.equal(resolveMediaUrl("https://cdn/a.jpg", aliases), "https://cdn/c.jpg");
});

test("look writeback merges tags onto the URL and does not set appearance", async () => {
	let appearanceWrites = 0;
	let sourceWrite: unknown = null;
	const supabase = {
		from(table: string) {
			if (table !== "user_avatars") throw new Error(table);
			return {
				select() {
					return {
						eq() {
							return {
								maybeSingle: async () => ({
									data: {
										source_images: [
											{ url: "https://cdn/a.jpg", name: "street", looksSkipped: "minor" },
										],
										appearance_description: "keep me",
									},
									error: null,
								}),
							};
						},
					};
				},
				update(patch: Record<string, unknown>) {
					if ("appearance_description" in patch) appearanceWrites += 1;
					sourceWrite = patch.source_images;
					return {
						eq: async () => ({ error: null }),
					};
				},
			};
		},
	};
	const args = {
		[AVATAR_LOOKS_JOB_ARG]: { avatarId: "av", stillUrl: "https://cdn/a.jpg" },
	};
	const wrote = await syncAvatarLooksFromJob({
		supabase: supabase as never,
		args,
		status: "done",
		result: { structured: { answer: '{"top":"hoodie","topColor":"Red"}' } },
	});
	assert.equal(wrote, true);
	assert.equal(appearanceWrites, 0);
	const rows = sourceWrite as Array<Record<string, unknown>>;
	assert.equal(rows[0]?.top, "hoodie");
	assert.equal(rows[0]?.topColor, "red");
	assert.equal(rows[0]?.name, "street");
	assert.equal(typeof rows[0]?.inspectedAt, "string");
	assert.equal(rows[0]?.looksSkipped, undefined);

	const appearance = await syncAvatarAppearanceFromJob({
		supabase: supabase as never,
		args,
		status: "done",
		result: { structured: { answer: '{"top":"hoodie"}' } },
	});
	assert.equal(appearance, "");
	assert.equal(appearanceWrites, 0);
});
