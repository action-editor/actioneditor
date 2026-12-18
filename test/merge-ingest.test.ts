import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import {
	ingestTokensEqual,
	mergeIngestPath,
	newIngestToken,
} from "../lib/bulk-generate/merge-ingest";
import {
	buildRowWebhookPayload,
	expectedRatioCountForRow,
} from "../lib/bulk-generate/row-webhook";
import {
	OUTPUT_FIELD_KEYS,
	coerceApiExport,
	emptyApiExport,
} from "../lib/bulk-generate/types";

test("ingest tokens compare in constant time and mint unique values", () => {
	const a = newIngestToken();
	const b = newIngestToken();
	assert.notEqual(a, b);
	assert.equal(ingestTokensEqual(a, a), true);
	assert.equal(ingestTokensEqual(a, b), false);
	assert.equal(ingestTokensEqual("", ""), false);
});

test("ingest path is unique to the pipeline and group", () => {
	const path = mergeIngestPath({
		pipelineId: "pipe_1",
		groupId: "grp_2",
		token: "tok_3",
	});
	assert.match(path, /^\/api\/pipeline-merge-ingest\?/);
	assert.match(path, /pipelineId=pipe_1/);
	assert.match(path, /groupId=grp_2/);
	assert.match(path, /token=tok_3/);
});

test("row webhook waits until every assigned size has a URL", () => {
	assert.equal(
		expectedRatioCountForRow({ "9:16": "a", "16:9": "b", "1:1": "" }, {}, [
			"9:16",
			"16:9",
			"1:1",
		]),
		2,
	);
	assert.equal(
		expectedRatioCountForRow({ "9:16": "a" }, { templatesByRatio: { "16:9": "fork" } }, [
			"9:16",
			"16:9",
		]),
		2,
	);
});

test("row webhook payload always includes videos by ratio", () => {
	const payload = buildRowWebhookPayload({
		fields: [
			OUTPUT_FIELD_KEYS.videoUrl,
			OUTPUT_FIELD_KEYS.rowIndex,
			"FIRST_NAME",
		],
		videos: [
			{
				jobIndex: 2,
				ratioId: "9:16",
				templateId: "tpl_v",
				videoUrl: "https://cdn.example/v.mp4",
				values: { FIRST_NAME: "Jane" },
			},
			{
				jobIndex: 2,
				ratioId: "16:9",
				templateId: "tpl_h",
				videoUrl: "https://cdn.example/h.mp4",
				values: { FIRST_NAME: "Jane" },
			},
		],
		pipelineName: "Outreach",
		groupId: "g1",
		groupName: "Hook",
	});
	assert.deepEqual(payload.videos, {
		"9:16": "https://cdn.example/v.mp4",
		"16:9": "https://cdn.example/h.mp4",
	});
	assert.deepEqual(payload.templates, { "9:16": "tpl_v", "16:9": "tpl_h" });
	assert.equal(payload.GROUP_ID, "g1");
	assert.equal(payload.GROUP_NAME, "Hook");
	assert.equal(payload.VIDEO_URL, "https://cdn.example/v.mp4");
	assert.equal(payload.ROW_INDEX, 2);
	assert.equal(payload.FIRST_NAME, "Jane");
});

test("the merge-fields modal and ingest route are wired", () => {
	const root = process.cwd();
	const modal = readFileSync(
		join(root, "packages/actioneditor-editor/editor/generate/MergeFieldsModal.tsx"),
		"utf8",
	);
	// The copy lives in the messages file; the modal names each key.
	const copy = readFileSync(join(root, "lib/i18n/messages/en/editorMisc.json"), "utf8");
	assert.match(copy, /"ingestUrl": "Ingest URL"/);
	assert.match(copy, /"importCsv": "Import CSV or Excel"/);
	assert.match(copy, /"pastImports": "Past imports"/);
	assert.match(copy, /"generateSelected": "Generate selected"/);
	assert.match(copy, /"webhookTitle": "Webhook when a row/);
	for (const key of ["ingestUrl", "importCsv", "pastImports", "generateSelected", "webhookTitle"]) {
		assert.match(modal, new RegExp(`t\\("${key}"\\)`));
	}
	assert.doesNotMatch(modal, /Fields to send/);
	assert.match(modal, /ApiExportControls/);
	const route = readFileSync(
		join(root, "app/api/pipeline-merge-ingest/route.ts"),
		"utf8",
	);
	assert.match(route, /importJsonIntoMergeData/);
	const run = readFileSync(
		join(root, "packages/actioneditor-editor/editor/generate/use-generate-run.ts"),
		"utf8",
	);
	assert.match(run, /postRowWebhook/);
	assert.match(run, /buildRowWebhookPayload/);
});

test("api export stays off until a URL is present; server proxy defaults off", () => {
	assert.deepEqual(emptyApiExport(), {
		enabled: false,
		endpointUrl: "",
		fields: [],
		useServerProxy: false,
	});
	assert.equal(
		coerceApiExport({ enabled: true, endpointUrl: "", fields: [] })?.enabled,
		false,
	);
	assert.equal(
		coerceApiExport({
			enabled: true,
			endpointUrl: "https://hook.example.com/x",
			fields: [],
		})?.enabled,
		true,
	);
	assert.equal(
		coerceApiExport({
			enabled: true,
			endpointUrl: "https://hook.example.com/x",
			fields: [],
		})?.useServerProxy,
		false,
	);
});
