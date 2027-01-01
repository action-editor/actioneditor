import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";

/**
 * The `__OPENREEL_EXT__` blob shares a 4.5MB request body with the whole
 * template, and it holds the open-ended buckets: a motion track is hundreds of
 * keyframes, a LUT is ~144KB of base64. Oversized, the save came back an opaque
 * 413 and the user lost the edit with nothing to act on.
 *
 * The `v: 1` marker was also decorative — written on every save, never read — so
 * a blob from a newer build was restamped as v1 and every bucket that build knew
 * about and this one doesn't was dropped on the way out.
 */

import {
	EXT_HARD_LIMIT_BYTES,
	EXT_SCHEMA_VERSION,
	ExtensionsTooLargeError,
	assertExtensionsWithinBudget,
	hasAnyExtensions,
	measureExtensions,
	parseExtensions,
	serializeExtensions,
	type MotionTrackingExt,
	type OpenReelExtensions,
} from "../lib/editor/extensions";
import {
	buildExtensionsFromEngines,
	upsertMergeField,
	writeExtensionsToProject,
	type ProjectLike,
} from "../lib/editor/ext-sync";

const ROOT = process.cwd();

/** A track whose serialized keyframes come to roughly `bytes`. */
function bigMotionTracking(bytes: number): MotionTrackingExt {
	const perKeyframe = 60;
	const count = Math.ceil(bytes / perKeyframe);
	return {
		tracks: [
			{
				trackId: "track-1",
				clipId: "clip-1",
				frameRate: 30,
				region: { x: 0, y: 0, width: 100, height: 100 },
				algorithm: "optical-flow",
				keyframes: Array.from({ length: count }, (_, i) => ({
					frame: i,
					x: 100.25 + i,
					y: 200.75 + i,
					scale: 1.0001,
					rotation: 0.0001,
				})),
				confidence: Array.from({ length: count }, () => 0.9123),
				lostFrames: [],
			},
		],
		attachments: [],
	};
}

// --- the size report names the bucket that is actually to blame ---

{
	const ext: OpenReelExtensions = {
		v: 1,
		clips: { "clip-1": { strokeWidth: 2 } },
		motionTracking: bigMotionTracking(200_000),
	};

	const measured = measureExtensions(ext);
	assert.equal(
		measured.byBucket[0].bucket,
		"motionTracking",
		"buckets are reported largest first",
	);
	assert.ok(
		measured.byBucket[0].bytes > 100_000,
		"and with their real serialized size",
	);
	assert.ok(
		measured.totalBytes >= measured.byBucket[0].bytes,
		"the total covers the whole blob",
	);
	assert.deepEqual(
		measured.byBucket.map((b) => b.bucket).sort(),
		["clips", "motionTracking"],
		"empty buckets are not reported, since they are stripped on write",
	);
}

// --- a blob that would 413 is refused, with the bucket in the message ---

{
	const ext: OpenReelExtensions = {
		v: 1,
		motionTracking: bigMotionTracking(EXT_HARD_LIMIT_BYTES + 500_000),
	};

	assert.throws(
		() => assertExtensionsWithinBudget(ext),
		(err: unknown) => {
			assert.ok(err instanceof ExtensionsTooLargeError);
			assert.match(err.message, /motionTracking/, "names the oversized bucket");
			assert.match(err.message, /MB/, "and quantifies it");
			assert.ok(err.totalBytes > EXT_HARD_LIMIT_BYTES);
			return true;
		},
	);

	// The write path refuses too, rather than handing a doomed body to the POST.
	const project: ProjectLike = {};
	assert.throws(() => writeExtensionsToProject(project, ext), ExtensionsTooLargeError);
	assert.equal(
		project._shotstack?.merge?.length ?? 0,
		0,
		"and it wrote nothing on the way out",
	);
}

// --- an ordinary project is nowhere near the limit ---

{
	const ext: OpenReelExtensions = {
		v: 1,
		clips: { "clip-1": { strokeWidth: 2, strokeColor: "#fff" } },
		masks: [],
		motionTracking: bigMotionTracking(50_000),
	};
	assert.doesNotThrow(() => assertExtensionsWithinBudget(ext));

	const project: ProjectLike = {};
	writeExtensionsToProject(project, ext);
	assert.equal(project._shotstack?.merge?.length, 1);
}

// --- version: a newer blob round-trips as itself, buckets and all ---

{
	const raw = JSON.stringify({
		v: 7,
		clips: { "clip-1": { strokeWidth: 3 } },
		somethingFromTheFuture: { keep: "me" },
	});

	const parsed = parseExtensions(raw);
	assert.ok(parsed);
	assert.equal(parsed!.v, 7, "the version it was written with survives the read");
	assert.equal(
		(parsed as unknown as Record<string, unknown>).somethingFromTheFuture !== undefined,
		true,
		"and so does a bucket this build has never heard of",
	);

	const round = JSON.parse(serializeExtensions(parsed!));
	assert.equal(round.v, 7, "writing does not downgrade the blob to this build's version");
	assert.deepEqual(
		round.somethingFromTheFuture,
		{ keep: "me" },
		"the unknown bucket is written back untouched instead of being dropped",
	);
	assert.deepEqual(round.clips, { "clip-1": { strokeWidth: 3 } });
}

// --- version: a blob predating the marker reads as v1 ---

{
	const parsed = parseExtensions(JSON.stringify({ clips: { a: { strokeWidth: 1 } } }));
	assert.ok(parsed);
	assert.equal(
		parsed!.v,
		EXT_SCHEMA_VERSION,
		"an absent version means the blob predates the field, which was v1 by definition",
	);
	assert.equal(parseExtensions("not json"), null);
	assert.equal(parseExtensions("{}"), null);
}

// --- an unknown bucket alone still counts as data worth persisting ---

{
	const parsed = parseExtensions(JSON.stringify({ v: 9, futureOnly: { a: 1 } }));
	assert.ok(parsed);
	assert.equal(
		hasAnyExtensions(parsed!),
		true,
		"a blob this build cannot interpret is still data, so the write must happen",
	);

	const project: ProjectLike = {};
	writeExtensionsToProject(project, parsed!);
	const written = JSON.parse(project._shotstack!.merge![0].replace);
	assert.deepEqual(written.futureOnly, { a: 1 });
	assert.equal(written.v, 9);
}

// --- rebuilding from the engines does not drop what a newer build wrote ---

{
	const existing = parseExtensions(
		JSON.stringify({ v: 9, futureOnly: { a: 1 }, clips: { "clip-1": { strokeWidth: 4 } } }),
	);
	assert.ok(existing);

	// No engines: every known bucket comes back empty, which is the case where a
	// naive rebuild would wipe the blob.
	const rebuilt = buildExtensionsFromEngines({ existing: existing!, project: {} });
	assert.equal(rebuilt.v, 9, "the version comes along");
	assert.deepEqual(
		(rebuilt as unknown as Record<string, unknown>).futureOnly,
		{ a: 1 },
		"and so does the bucket this build has no engine for",
	);
}

// --- merge upsert replaces rather than duplicating ---

{
	const project: ProjectLike = {};
	upsertMergeField(project, "EDIT_HISTORY", "[]");
	upsertMergeField(project, "EDIT_HISTORY", '[{"a":1}]');
	upsertMergeField(project, "OTHER", "x");
	assert.deepEqual(project._shotstack?.merge, [
		{ find: "EDIT_HISTORY", replace: '[{"a":1}]' },
		{ find: "OTHER", replace: "x" },
	]);
}

// --- both save paths guard, and both write the history ---

{
	const host = readFileSync(
		join(
			ROOT,
			"app/(workspace)/workspace/media/editor/[templateId]/editor-host.tsx",
		),
		"utf8",
	);
	assert.ok(
		host.includes("assertExtensionsWithinBudget(extensions)"),
		"the interactive save checks the budget",
	);
	const builder = readFileSync(join(ROOT, "lib/editor/project-edit.ts"), "utf8");
	assert.ok(
		host.indexOf("assertExtensionsWithinBudget(extensions)") > host.indexOf("} = buildProjectEdit("),
		"once the blob is built, outside the catch that lets a missing engine pass (lib/editor/project-edit.ts)",
	);
	assert.ok(
		!builder.includes("assertExtensionsWithinBudget("),
		"a copy of unsaved changes is kept in this browser whatever its size",
	);
	assert.ok(
		host.includes("{saveError ?? t(\"saveFailed\")}"),
		"the banner shows the reason, since 'Save failed' alone is not actionable",
	);

	const automation = readFileSync(join(ROOT, "lib/editor/automation.ts"), "utf8");
	const saveFn = automation.slice(
		automation.indexOf("async function writeProjectAsTemplate"),
		automation.indexOf("function syncTitleClipsIntoTemplate"),
	);
	assert.ok(saveFn.length > 0, "writeProjectAsTemplate, what saveProjectAsTemplate does in its turn, still exists");
	assert.ok(
		saveFn.includes("collectLiveEngines()"),
		"the agent/pipeline save collects every engine, not a literal subset",
	);
	assert.ok(
		saveFn.includes("if (e instanceof ExtensionsTooLargeError) throw e"),
		"and reports an oversized blob instead of warning and POSTing it anyway",
	);
	assert.ok(
		saveFn.includes('method: "PATCH"') && saveFn.includes("opts?.templateId"),
		"passing templateId PATCHes the existing row instead of always POSTing a fork",
	);
	assert.ok(
		saveFn.includes("EDIT_HISTORY_MERGE_KEY") && saveFn.includes("serializeHistory("),
		"it writes the edit history the interactive save writes",
	);
	assert.ok(
		saveFn.indexOf("commitPendingClipHistory()") <
			saveFn.indexOf("serializeHistory("),
		"landing the debounced edit first, or the newest edit is missing from it",
	);

	// Both save paths, not just the automation one. The interactive save read the
	// undo stack without flushing, so the newest edit — the one a user makes
	// immediately before hitting Save or Export — was missing from the persisted
	// history. That matters most when an export is offloaded to a render box,
	// which renders the saved template rather than this tab's live store.
	const hostSave = host.slice(
		host.indexOf("const saveProject = useCallback("),
		host.indexOf("const handleUploadExport"),
	);
	assert.ok(hostSave.includes("buildProjectEdit("), "the interactive save still writes what the builder makes");
	const build = builder.slice(builder.indexOf("export function buildProjectEdit("));
	assert.ok(
		build.includes("commitPendingClipHistory()") &&
			build.indexOf("commitPendingClipHistory()") < build.indexOf("modules.store.useProjectStore.getState()") &&
			build.indexOf("modules.store.useProjectStore.getState()") < build.indexOf("serializeHistory(clipUndoStack)"),
		"the interactive save lands the debounced edit before it reads history too",
	);
}

console.log("ext-payload-limits tests passed");
