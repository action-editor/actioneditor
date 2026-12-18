/**
 * Physique description for the generated end anchor.
 *
 * Measured on a live take: the anchor came back 24% narrower at the torso than
 * the source still, and Wan then reproduced the anchor to within 2%. The whole
 * physique loss happens in the still stage, and the relational body lock in
 * that prompt cannot fix it — the anchor samples at denoise 1 (no source latent
 * for "copy that silhouette" to refer to) and CFG 1 (no guidance to amplify the
 * instruction). A concrete description is what the model can actually render.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	AVATAR_APPEARANCE_QUESTION,
	avatarStillUrl,
	overshootAppearance,
	OVERSHOOT_REPEAT,
	bookendPhysique,
	repeatPhysiqueBlock,
	sanitizeAppearance,
} from "../lib/avatar/appearance";
import { VISION_MINOR_PHRASE } from "../lib/vision/understand";
import { schemaColumn } from "./helpers/schema-sql";

const read = (p: string) => readFileSync(join(process.cwd(), p), "utf8");

test("the old minor sentinel is never propagated into an image prompt", () => {
	// Older vision answers replaced every string with a sentinel; a stored one
	// pasted into a generator prompt would be meaningless, so it must not survive.
	assert.equal(sanitizeAppearance(VISION_MINOR_PHRASE), "");
	assert.equal(sanitizeAppearance(`A person. ${VISION_MINOR_PHRASE}`), "");
	assert.equal(sanitizeAppearance(""), "");
	assert.equal(sanitizeAppearance(null), "");
});

test("descriptions are cleaned without losing the physique terms", () => {
	const got = sanitizeAppearance(
		'  **A very heavy woman** with a large protruding belly and full round arms.  ',
	);
	assert.ok(!got.includes("*"), "markdown must not reach the prompt");
	assert.ok(got.startsWith("A very heavy"));
	assert.ok(got.includes("protruding belly"));
	assert.ok(got.includes("full round arms"));
});

test("an overlong answer is cut at a clause boundary, not mid-word", () => {
	const long = `${"A very heavy woman with a broad soft torso, ".repeat(12)}end.`;
	const got = sanitizeAppearance(long);
	assert.ok(got.length <= 240);
	assert.ok(!/\s\S{0,3}$/.test(got) || got.endsWith("torso"), "no dangling fragment");
	assert.ok(got.includes("heavy woman"), "the leading description survives");
});

test("the question asks for build, not a judgement, and excludes clothing", () => {
	const q = AVATAR_APPEARANCE_QUESTION.toLowerCase();
	assert.ok(q.includes("body type") || q.includes("build"));
	assert.ok(q.includes("do not describe clothing"));
	// Clothing/background belong to the anchor's own prompt; duplicating them
	// here would compete with the pose instruction.
	assert.ok(!q.includes("background,") || q.includes("do not describe"));
	// Cached descriptions used to come back mild on extreme builds, and Qwen
	// then drew the average adult the vision model had already rounded to.
	assert.ok(q.includes("do not round") || q.includes("idealized"));
	assert.ok(q.includes("overstate") || q.includes("extremely heavy"));
});

test("overshoot repeats the stacked physique so Qwen can outvote the average prior", () => {
	const got = overshootAppearance(
		"This person has a large, curvaceous build with a very full torso and wide waist.",
	);
	assert.match(got, /extremely heavy/);
	const hits = got.match(/much fatter body/gi) ?? [];
	assert.equal(hits.length, OVERSHOOT_REPEAT);
	assert.match(got, /spherical stomach/);
	assert.match(got, /thicker thighs/);
	const thin = overshootAppearance("a slim athletic woman with a narrow waist");
	assert.match(thin, /extremely slim/);
	assert.equal((thin.match(/much thinner body/gi) ?? []).length, OVERSHOOT_REPEAT);
	const mid = "now standing upright";
	const wrapped = bookendPhysique(mid, repeatPhysiqueBlock("much fatter body", 2));
	assert.ok(wrapped.startsWith("much fatter body"));
	assert.ok(wrapped.endsWith("much fatter body"));
	assert.ok(wrapped.includes(mid));
	assert.equal(overshootAppearance("average medium build"), "average medium build");
});

test("the still URL comes off whichever source_images shape the row uses", () => {
	assert.equal(
		avatarStillUrl({
			id: "a",
			appearance_description: null,
			source_images: [{ url: "https://x/still.png" }],
		}),
		"https://x/still.png",
	);
	assert.equal(
		avatarStillUrl({
			id: "a",
			appearance_description: null,
			source_images: ["https://x/plain.png"],
		}),
		"https://x/plain.png",
	);
	assert.equal(
		avatarStillUrl({ id: "a", appearance_description: null, source_images: [] }),
		"",
	);
	assert.equal(
		avatarStillUrl({
			id: "a",
			appearance_description: null,
			source_images: [
				{ url: "https://x/mesh.glb", kind: "model" },
				{ url: "https://x/still.png", kind: "photo" },
			],
		}),
		"https://x/still.png",
	);
});

test("the description reaches the worker and conditions the anchor prompt", () => {
	const run = read("lib/ai-content/run.ts");
	assert.match(run, /speakerAvatarAppearance/);
	// The read lives in ensureAvatarAppearance so a cache miss can enqueue the
	// vision job from the same place it discovers the gap.
	assert.match(
		read("lib/avatar/appearance.ts"),
		/select\("id,appearance_description,source_images"\)/,
	);
	assert.match(run, /ensureAvatarAppearance\(\{/);
	assert.match(run, /if \(opts\.appearance\) args\.appearance = opts\.appearance;/);
	// Every dispatch path, including auto-dispatch of queued hops — a hop that
	// silently dropped it would slim the character halfway through a storyline.
	assert.equal(
		(run.match(/^\t\tappearance,$/gm) ?? []).length,
		4,
		"all four dispatchScene calls should carry the description",
	);

	const jobs = read("workers/ai-image-video/src/comfy-jobs.mjs");
	assert.match(jobs, /appearance: args\.appearance/);
});

test("the appearance description is a nullable text column", () => {
	assert.equal(
		schemaColumn("user_avatars", "appearance_description"),
		'"appearance_description" "text"',
	);
});
