import assert from "node:assert/strict";

/**
 * Regression tests for lib/editor/reflow-text-clips.ts.
 *
 * Bug this guards: a slideshow of SEQUENTIAL, full-screen-centered text clips
 * (each at a different `start`, never on screen together) was being stacked
 * vertically as if simultaneous by the headless render reflow — pushing later
 * slides progressively down the frame, so the rendered video didn't match the
 * editor. The reflow must only stack clips that OVERLAP IN TIME.
 */

import {
	isMergeAffectedTextRecord,
	type ReflowTextClip,
	reflowTextClipsToAvoidOverlap,
} from "../lib/editor/reflow-text-clips";

type Clip = ReflowTextClip & {
	id: string;
	startTime: number;
	duration: number;
};

const mk = (
	id: string,
	text: string,
	start: number,
	len: number,
	size: number,
	scale: number,
	offsetY: number,
): Clip => ({
	id,
	text,
	startTime: start,
	duration: len,
	style: {
		fontSize: size,
		lineHeight: 1.2,
		fontWeight: 900,
		fontFamily: "Arial",
		maxWidth: 1080,
	},
	// ShotStack center offset → OpenReel top-normalized center: y = 0.5 - offset.y
	transform: { position: { x: 0.5, y: 0.5 - offsetY }, scale: { x: scale, y: scale } },
});

// ── 1. Sequential slideshow: no clip is moved (matches the editor/authoring) ──
{
	const clips: Clip[] = [
		mk("c1", "AGENTIC VIDEO\nEDITING IS HERE.", 0, 4, 132, 0.9, 0.02),
		mk("c2", "DESCRIBE WHAT\nYOU WANT TO CREATE.", 4, 4, 110, 0.88, 0.02),
		mk("c3", "VIBE EDIT\nYOUR VIDEOS.", 8, 4, 132, 0.9, 0.02),
		mk("c4", "GENERATE SOCIAL\nMEDIA CAPTIONS.", 12, 4, 112, 0.88, 0.02),
		mk("c5", "PUBLISH\nINSTANTLY.", 16, 3.5, 145, 0.92, 0.04),
		mk("c6", "OR SCHEDULE IT\nFOR THE FUTURE.", 19.5, 3.5, 108, 0.88, 0),
		mk("c7", "CONTENT\nREWARDS AI", 23, 3, 138, 0.9, 0.06),
	];
	const before = clips.map((c) => c.transform.position.y);
	reflowTextClipsToAvoidOverlap(clips, 1920, null);
	const after = clips.map((c) => c.transform.position.y);
	assert.deepEqual(after, before, "sequential (non-overlapping) clips must not move");
}

// ── 2. Two clips overlapping in time but already well separated → unchanged ──
{
	// The promo's end pair: heading up top, CTA button below, both at [26,30]/[26.7,30].
	const heading = mk("h", "LOOKING FOR\nBETA USERS", 26, 4, 122, 0.9, 0.12); // y 0.38
	const cta = mk("c", "CLICK HERE TO LEARN MORE", 26.7, 3.3, 66, 0.84, -0.16); // y 0.66
	const clips = [heading, cta];
	reflowTextClipsToAvoidOverlap(clips, 1920, null);
	assert.equal(heading.transform.position.y, 0.38, "heading kept (no overlap to resolve)");
	assert.equal(cta.transform.position.y, 0.66, "CTA kept below heading");
}

// ── 3. Two clips overlapping in time AND colliding → lower one pushed down ──
{
	const a = mk("a", "LINE ONE\nLINE TWO", 0, 5, 120, 1, 0); // y 0.5
	const b = mk("b", "SECOND BLOCK\nTWO LINES", 0, 5, 120, 1, 0); // y 0.5 (same spot)
	reflowTextClipsToAvoidOverlap([a, b], 1920, null);
	assert.equal(a.transform.position.y, 0.5, "first clip stays put");
	assert.ok(
		b.transform.position.y > 0.5,
		`overlapping second clip must be pushed down (got ${b.transform.position.y})`,
	);
}

// ── 4. Same collision but DISJOINT in time → not stacked ──
{
	const a = mk("a", "LINE ONE\nLINE TWO", 0, 5, 120, 1, 0); // [0,5], y 0.5
	const b = mk("b", "SECOND BLOCK\nTWO LINES", 5, 5, 120, 1, 0); // [5,10], y 0.5
	reflowTextClipsToAvoidOverlap([a, b], 1920, null);
	assert.equal(a.transform.position.y, 0.5, "first clip stays put");
	assert.equal(b.transform.position.y, 0.5, "time-disjoint clip must NOT be stacked");
}

// ── 5. A single clip is a no-op ──
{
	const only = mk("only", "HELLO", 0, 4, 100, 1, 0);
	reflowTextClipsToAvoidOverlap([only], 1920, null);
	assert.equal(only.transform.position.y, 0.5, "single clip unchanged");
}

// ── 6. A stack taller than the frame stops at the bottom edge ──
// Five two-line blocks on screen together: pushed one under the next, the
// last ones went past y = 1 (saved as 1.84 and 2.35), where nothing shows them.
{
	const clips = [0.12, 0.3, 0.5, 0.7, 0.88].map((y, i) =>
		mk(`s${i}`, "TWO LINES\nOF TEXT", 0, 10, 140, 1, 0.5 - y),
	);
	reflowTextClipsToAvoidOverlap(clips, 1920, null);
	const halfHeight = (2 * 140 * 1.2) / (2 * 1920);
	for (const c of clips) {
		assert.ok(
			c.transform.position.y <= 1 - halfHeight + 1e-12,
			`${c.id} stays in the frame (y ${c.transform.position.y})`,
		);
	}
	assert.equal(clips[0].transform.position.y, 0.12, "the top block stays put");
	assert.ok(clips[2].transform.position.y > 0.5, "the blocks below are still pushed apart");
}

// ── 7. A clip the author put lower than the clamp is not pulled up ──
{
	const a = mk("a", "LINE ONE\nLINE TWO", 0, 5, 120, 1, 0); // y 0.5
	const low = mk("low", "BOTTOM\nLINE", 0, 5, 120, 1, -0.47); // y 0.97, past 1 - halfHeight
	reflowTextClipsToAvoidOverlap([a, low], 1920, null);
	assert.equal(low.transform.position.y, 0.97);
}

// ── 8. Only clusters holding a merge-bound clip move ──
// The reflow is there for merge text that grew taller than the layout. Two
// titles the author typed and placed by hand open where they were saved.
{
	const typedA = mk("ta", "LINE ONE\nLINE TWO", 0, 5, 120, 1, 0);
	const typedB = mk("tb", "SECOND BLOCK\nTWO LINES", 0, 5, 120, 1, 0);
	const boundA = mk("ba", "LINE ONE\nLINE TWO", 10, 5, 120, 1, 0);
	const boundB = mk("bb", "{{ HEADLINE }}\nTWO LINES", 10, 5, 120, 1, 0);
	const bound = new Set(["bb"]);
	reflowTextClipsToAvoidOverlap([typedA, typedB, boundA, boundB], 1920, null, {
		onlyClustersWith: (c) => bound.has(c.id),
	});
	assert.equal(typedB.transform.position.y, 0.5, "a cluster with no merge text is left alone");
	assert.equal(boundA.transform.position.y, 0.5);
	assert.ok(boundB.transform.position.y > 0.5, "a cluster with merge text is still reflowed");
}

// ── 9. What the loaders count as merge text ──
{
	assert.equal(isMergeAffectedTextRecord(undefined), false);
	assert.equal(isMergeAffectedTextRecord({ text: "Typed" }), false);
	assert.equal(isMergeAffectedTextRecord({ mergeKey: "HEADLINE" }), true);
	assert.equal(isMergeAffectedTextRecord({ originalAsset: { text: "Hi {{ NAME }}" } }), true);
	assert.equal(isMergeAffectedTextRecord({ originalAsset: { html: "<p>{{ NAME }}</p>" } }), true);
	assert.equal(isMergeAffectedTextRecord({ originalAsset: { text: "Typed" } }), false);
}

console.log("reflow-text-clips.test.ts ok");
