/**
 * A pipeline's source kit: the files, avatars, objects, voices, sets
 * and brand guide it generates from, all read from its own settings.
 *
 * Until 2026-11-20 part of a kit could sit on an attached project and was
 * merged in at read time. These cover the parsing rules, that the kit is the
 * pipeline's settings and nothing else, and that no code path still reads the
 * old link.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import {
	effectiveSourceKit,
	mergeIdLists,
	parseIdList,
	parsePipelineSourceKitExtras,
	sourceKitFileKey,
	withFileNames,
} from "../lib/source/project-kit";
import {
	loadEffectiveBrandGuide,
	loadPipelineSourceKit,
} from "../lib/source/project-kit-db";

const ROOT = join(import.meta.dirname, "..");

// ---------------------------------------------------------------------------
// id lists: trimmed, de-duplicated, first-seen order
// ---------------------------------------------------------------------------

assert.deepEqual(parseIdList(["a", " b ", "a", "", 7, null]), ["a", "b"]);
assert.deepEqual(parseIdList("not an array"), []);
assert.deepEqual(parseIdList(undefined), []);

// Cloned voices arrive as `clone:{uuid}` and are just ids like any other.
assert.deepEqual(parseIdList(["af_heart", "clone:1234"]), [
	"af_heart",
	"clone:1234",
]);

assert.deepEqual(mergeIdLists(["p1", "p2"], ["p2", "x1"]), ["p1", "p2", "x1"]);
assert.deepEqual(mergeIdLists(undefined, null, ["only"]), ["only"]);

// ---------------------------------------------------------------------------
// the kit is read from generation_settings (avatar ids stay nested under
// `avatars`, where pipeline_set_avatars writes them)
// ---------------------------------------------------------------------------

const boxFile = {
	fileId: "f1",
	sourceId: "box1",
	provider: "HighLevel",
	name: "shared.mp4",
	url: "https://example.test/shared.mp4",
};
const storageFile = {
	fileId: "f2",
	sourceId: "__shared_storage__",
	provider: "SharedStorage",
	name: "local.mp4",
};

assert.equal(sourceKitFileKey(boxFile), "box1::f1");

const settings = {
	selectedFiles: {
		[sourceKitFileKey(boxFile)]: boxFile,
		[sourceKitFileKey(storageFile)]: storageFile,
	},
	avatars: { avatarIds: ["av-2"], requireInEveryVideo: true },
	objectIds: ["ob-2"],
	setIds: ["set-2"],
	voiceIds: ["clone:v2"],
	brandGuide: { brandName: "Acme", colors: { primary: "#112233" } },
};

{
	const kit = parsePipelineSourceKitExtras(settings);
	assert.deepEqual(Object.keys(kit.selectedFiles).sort(), [
		"__shared_storage__::f2",
		"box1::f1",
	]);
	assert.deepEqual(kit.avatarIds, ["av-2"]);
	assert.deepEqual(kit.objectIds, ["ob-2"]);
	assert.deepEqual(kit.setIds, ["set-2"]);
	assert.deepEqual(kit.voiceIds, ["clone:v2"]);
	assert.equal(kit.brandGuide.brandName, "Acme");

	// The kit generation uses is exactly that, with no second source merged in.
	assert.deepEqual(effectiveSourceKit(settings), kit);
	assert.equal("projectId" in effectiveSourceKit(settings), false);
	assert.equal("fromProject" in effectiveSourceKit(settings), false);
}

// A legacy array (an older persisted shape) reads the same as a record.
assert.deepEqual(
	Object.keys(
		effectiveSourceKit({ selectedFiles: [boxFile, storageFile] })
			.selectedFiles,
	).sort(),
	["__shared_storage__::f2", "box1::f1"],
);

// Empty settings give an empty kit.
{
	const empty = effectiveSourceKit(null);
	assert.deepEqual(empty.selectedFiles, {});
	assert.deepEqual(empty.avatarIds, []);
	assert.deepEqual(empty.brandGuide, {});
}

// A kit row persisted without a display name still renders: the editor's
// SelectedFile requires one, so the file id stands in.
{
	const named = withFileNames({
		k: { fileId: "f9", sourceId: "s", provider: "HighLevel" },
	});
	assert.equal(named.k?.name, "f9");
}

// ---------------------------------------------------------------------------
// loading: one read of pipeline_configs, never of projects
// ---------------------------------------------------------------------------

function fakeSupabase(row: Record<string, unknown> | null) {
	const tables: string[] = [];
	const columns: string[] = [];
	const client = {
		from(table: string) {
			tables.push(table);
			return {
				select(cols: string) {
					columns.push(cols);
					return {
						eq() {
							return {
								maybeSingle: async () => ({ data: row, error: null }),
							};
						},
					};
				},
			};
		},
	};
	return { client, tables, columns };
}

async function loading() {
	const db = fakeSupabase({ id: "p1", generation_settings: settings });
	// biome-ignore lint/suspicious/noExplicitAny: a two-method stand-in for the client
	const ctx = await loadPipelineSourceKit(db.client as any, "p1");
	assert.ok(ctx);
	assert.deepEqual(db.tables, ["pipeline_configs"]);
	assert.deepEqual(db.columns, ["id, generation_settings"]);
	assert.deepEqual(ctx.kit, effectiveSourceKit(settings));
	assert.equal(ctx.effectiveBrandGuide.brandName, "Acme");
	assert.equal("sourceProjectId" in ctx, false);

	const guideDb = fakeSupabase({ id: "p1", generation_settings: settings });
	// biome-ignore lint/suspicious/noExplicitAny: as above
	const guide = await loadEffectiveBrandGuide(guideDb.client as any, "p1");
	assert.equal(guide.colors?.primary, "#112233");

	const missing = fakeSupabase(null);
	// biome-ignore lint/suspicious/noExplicitAny: as above
	assert.equal(await loadPipelineSourceKit(missing.client as any, "gone"), null);
	// biome-ignore lint/suspicious/noExplicitAny: as above
	assert.equal(await loadPipelineSourceKit(missing.client as any, ""), null);
}

// ---------------------------------------------------------------------------
// nothing in the app reads the old link or the project kit columns as a kit
// ---------------------------------------------------------------------------

function sourceFiles(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === "node_modules" || name.startsWith(".")) continue;
		const path = join(dir, name);
		if (statSync(path).isDirectory()) sourceFiles(path, out);
		else if (/\.(ts|tsx)$/.test(name)) out.push(path);
	}
	return out;
}

{
	const offenders: string[] = [];
	for (const dir of ["app", "lib", "packages/actioneditor-editor", "components"]) {
		for (const file of sourceFiles(join(ROOT, dir))) {
			const text = readFileSync(file, "utf8");
			if (
				/source_project_id|sourceProjectId|pipeline_set_source_project|project_set_source_kit|useProjectSourceKitStore|ProjectSourcePicker/.test(
					text,
				)
			) {
				offenders.push(file.slice(ROOT.length + 1));
			}
		}
	}
	assert.deepEqual(offenders, [], "no code reads a project's kit for a pipeline");
}

loading().then(
	() => console.log("project-source-kit tests passed"),
	(err) => {
		console.error(err);
		process.exit(1);
	},
);
