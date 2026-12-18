import assert from "node:assert/strict";
import test from "node:test";
import { layoutIssues, parseLayout } from "../workers/ai-image-video/src/qc-job.mjs";

const clean = {
	text: "Follow for more",
	cutoff: false,
	safeArea: true,
	unreadable: false,
	notes: "",
};

test("parseLayout reads a JSON object from model text", () => {
	const v = parseLayout(
		'Here you go\n{"cutoff":true,"safeArea":false,"unreadable":false,"notes":"CTA clipped"}',
	);
	assert.equal(v.cutoff, true);
	assert.equal(v.safeArea, false);
	assert.equal(v.notes, "CTA clipped");
});

test("non-JSON fails closed on layout, as a failed review rather than three text issues", () => {
	const v = parseLayout("sorry I cannot");
	assert.equal(v.cutoff, true);
	assert.equal(v.safeArea, false);
	assert.equal(v.unreadable, true);
	assert.equal(v.invalid, true);
	assert.deepEqual(layoutIssues(v, 1, "").issues, ["t=1.00: layout review failed (the model did not answer in JSON)"]);
});

test("a clean frame adds no issues", () => {
	assert.deepEqual(layoutIssues(clean, 1, ""), {
		onScreenMissing: false,
		issues: [],
		notes: [],
	});
});

test("cutoff, safe area and unreadable text are each an issue", () => {
	const r = layoutIssues(
		{ ...clean, cutoff: true, safeArea: false, unreadable: true },
		2.5,
		"",
	);
	assert.deepEqual(r.issues, [
		't=2.50: text cutoff ("Follow for more")',
		't=2.50: text outside 9:16 safe area ("Follow for more")',
		't=2.50: unreadable text ("Follow for more")',
	]);
});

test("a minor flag in the verdict changes nothing", () => {
	const r = layoutIssues({ ...clean, minor: true, cutoff: true } as typeof clean, 0, "");
	assert.deepEqual(r.issues, ['t=0.00: text cutoff ("Follow for more")']);
	assert.equal("minor" in parseLayout('{"cutoff":false,"safeArea":true,"unreadable":false,"minor":true,"notes":"x"}'), false);
});

test("a missing on-screen CTA counts only when a question was asked", () => {
	const frame = { ...clean, onScreen: false };
	assert.deepEqual(layoutIssues(frame, 3, "").issues, []);
	const asked = layoutIssues(frame, 3, "Is the CTA on screen?");
	assert.equal(asked.onScreenMissing, true);
	assert.deepEqual(asked.issues, ["t=3.00: on-screen CTA missing"]);
});
