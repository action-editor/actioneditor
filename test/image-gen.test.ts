import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import test from "node:test";
import { COMPOSE_BODY_LOCK, COMPOSE_LIGHTING_LOCK } from "../lib/image/compose";
import {
	assertGeneratePrompt,
	clampGenerateCount,
	isChildRelatedPrompt,
	isChildRelatedScenePrompt,
	keptStillsFromResult,
	parseGenerateShape,
	parseImageProvider,
	shapeFromDimensions,
} from "../lib/image/gen";
import {
	historyPromptText,
	mergePromptHistoryRows,
} from "../lib/image/generate-history";
import {
	COMFY_STALE_AFTER_MS,
	isJobStalled,
	jobStaleAfterMs,
	QC_STALE_AFTER_MS,
	redispatchFailedJob,
	resolveStalledJob,
} from "../lib/mcp/job-staleness";
import { mayRunAgain } from "../lib/mcp/retry-chain";

test("parseImageProvider: omit is auto; unknown throws", () => {
	assert.equal(parseImageProvider(undefined), "auto");
	assert.equal(parseImageProvider(""), "auto");
	assert.equal(parseImageProvider("chrome"), "chrome");
	assert.equal(parseImageProvider("comfy"), "comfy");
	assert.throws(() => parseImageProvider("perchance"));
	assert.throws(() => parseImageProvider("falconsai"));
});

test("clampGenerateCount defaults to 1 and caps at 16", () => {
	assert.equal(clampGenerateCount(undefined), 1);
	assert.equal(clampGenerateCount(99), 16);
	assert.equal(clampGenerateCount(3), 3);
});

test("child-related prompts are rejected", () => {
	assert.equal(isChildRelatedPrompt("a woman in lingerie"), false);
	assert.equal(isChildRelatedPrompt("a baby blue jacket"), false);
	assert.equal(isChildRelatedPrompt("schoolgirl at the park"), true);
	assert.equal(isChildRelatedPrompt("toddler portrait"), true);
	assert.throws(() => assertGeneratePrompt(""));
	assert.throws(() => assertGeneratePrompt("toddler portrait"));
	assert.equal(assertGeneratePrompt("  a red cube  "), "a red cube");
});

test("isChildRelatedScenePrompt checks what the video model is told to draw", () => {
	assert.equal(isChildRelatedScenePrompt({ motionPrompt: "a toddler runs across the room" }), true);
	assert.equal(isChildRelatedScenePrompt({ backend: "t2v", prompt: "two kids on a swing" }), true);
	assert.equal(isChildRelatedScenePrompt({ appearance: "a schoolgirl in uniform" }), true);
	assert.equal(isChildRelatedScenePrompt({ motionPrompt: "she walks left to right in a baby blue coat" }), false);
	// The spoken script is what a character says, not what is drawn.
	assert.equal(isChildRelatedScenePrompt({ script: "Great for the kids' rooms too." }), false);
	assert.equal(isChildRelatedScenePrompt({}), false);
	assert.equal(isChildRelatedScenePrompt(undefined), false);
});

test("the relay refuses a child-related editor_animate_scene before a box spends anything", () => {
	const relay = readFileSync(new URL("../lib/mcp/relay.ts", import.meta.url), "utf8");
	const block = relay.indexOf('if (opts.tool === "editor_animate_scene") {');
	assert.ok(block > 0);
	const check = relay.indexOf("isChildRelatedScenePrompt(opts.args)", block);
	assert.ok(check > block && check - block < 600, "the check sits at the top of the editor_animate_scene block");
	// The own-account path returns earlier and runs its own check on every free-text field.
	assert.ok(relay.indexOf("accountProviderOf(opts.tool, opts.args)") < block);
});

test("parseGenerateShape defaults to square", () => {
	assert.equal(parseGenerateShape(undefined), "square");
	assert.equal(parseGenerateShape("portrait"), "portrait");
	assert.equal(parseGenerateShape("LANDSCAPE"), "landscape");
});

test("shapeFromDimensions follows the longer side", () => {
	assert.equal(shapeFromDimensions(768, 1344), "portrait");
	assert.equal(shapeFromDimensions(1344, 768), "landscape");
	assert.equal(shapeFromDimensions(1024, 1024), "square");
	assert.equal(shapeFromDimensions(undefined, 800), "square");
});

test("history strips compose Picture-ref and body-lock prefixes", () => {
	assert.equal(historyPromptText("  a red cube  "), "a red cube");
	assert.equal(
		historyPromptText(
			`Use Picture 1 as visual references. She is walking beside a pool. ${COMPOSE_BODY_LOCK} ${COMPOSE_LIGHTING_LOCK}`,
		),
		"She is walking beside a pool.",
	);
	assert.equal(
		historyPromptText(
			`Use Picture 1, Picture 2 as visual references. hold the bottle ${COMPOSE_BODY_LOCK}`,
		),
		"hold the bottle",
	);
	const merged = mergePromptHistoryRows(
		[
			{
				id: "old",
				prompt: "Use Picture 1 as visual references. pool walk",
				createdAt: "2026-08-24T19:00:00.000Z",
			},
			{
				id: "newer",
				prompt: "pool walk",
				createdAt: "2026-08-25T16:00:00.000Z",
			},
			{
				id: "other",
				prompt: "a farm on a dusty road",
				createdAt: "2026-08-25T12:00:00.000Z",
			},
		],
		10,
	);
	assert.deepEqual(
		merged.map((r) => r.prompt),
		["pool walk", "a farm on a dusty road"],
	);
	assert.equal(merged[0].id, "newer");
});

test("mergePromptHistoryRows gathers every run's pictures onto the prompt row", () => {
	const out = (url: string, jobId: string, createdAt: string) => ({
		url,
		mediaId: null,
		jobId,
		createdAt,
	});
	const merged = mergePromptHistoryRows(
		[
			// The prompt table row is newest and carries no pictures.
			{ id: "table", prompt: "red tank top", createdAt: "2026-10-30T05:00:00.000Z" },
			{
				id: "job2",
				prompt: "red tank top",
				createdAt: "2026-10-30T04:42:00.000Z",
				outputs: [out("https://cdn.example/2.jpg", "job2", "2026-10-30T04:42:00.000Z")],
			},
			{
				id: "job1",
				prompt: "Use Picture 1 as visual references. red tank top",
				createdAt: "2026-10-30T04:03:00.000Z",
				outputs: [
					out("https://cdn.example/1.jpg", "job1", "2026-10-30T04:03:00.000Z"),
					out("https://cdn.example/2.jpg", "job1", "2026-10-30T04:03:00.000Z"),
				],
			},
		],
		10,
	);
	assert.equal(merged.length, 1);
	assert.equal(merged[0].id, "table");
	assert.deepEqual(
		merged[0].outputs.map((o) => o.url),
		["https://cdn.example/2.jpg", "https://cdn.example/1.jpg"],
	);
});

test("keptStillsFromResult reads kept[] or a single url", () => {
	assert.deepEqual(keptStillsFromResult(null), []);
	assert.deepEqual(
		keptStillsFromResult({
			kept: [
				{ url: "https://cdn.example/a.jpg", mediaId: "m1" },
				{ url: "  " },
			],
		}),
		[{ url: "https://cdn.example/a.jpg", mediaId: "m1" }],
	);
	assert.deepEqual(keptStillsFromResult({ url: "https://cdn.example/b.jpg" }), [
		{ url: "https://cdn.example/b.jpg", mediaId: null },
	]);
});

test("generate image window dispatches Qwen Comfy and keeps prompt history", () => {
	const panel = readFileSync("lib/image/generate-panel.ts", "utf8");
	assert.match(panel, /editor_generate_image/);
	assert.match(panel, /provider: "comfy"/);
	assert.match(panel, /recordGeneratePrompt/);
	const history = readFileSync("lib/image/generate-history.ts", "utf8");
	assert.match(history, /image_generation_prompts/);
	const toolbar = readFileSync(
		"packages/actioneditor-editor/editor/Toolbar.tsx",
		"utf8",
	);
	assert.match(toolbar, /GenerateHubPanel/);
	assert.match(toolbar, /Generate/);
	const drawer = readFileSync(
		"packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx",
		"utf8",
	);
	assert.match(drawer, /GenerateImageButton/);
	const hop = readFileSync(
		"packages/actioneditor-editor/editor/PipelineAiContentSection.tsx",
		"utf8",
	);
	assert.match(hop, /t\("scene\.generateStart"\)/);
	assert.match(hop, /t\("scene\.generateEnd"\)/);
	const generateEn = readFileSync("lib/i18n/messages/en/generate.json", "utf8");
	assert.match(generateEn, /"generateStart": "Generate start"/);
	assert.match(generateEn, /"generateEnd": "Generate end"/);
	const models = readFileSync("lib/mcp/tools/ai-models.ts", "utf8");
	assert.match(models, /ai_list_image_prompts/);
	const generatePanel = readFileSync(
		"packages/actioneditor-editor/editor/GenerateImagePanel.tsx",
		"utf8",
	);
	assert.match(generatePanel, /LibraryFolderTree/);
	assert.match(generatePanel, /LibraryImageTree/);
	assert.doesNotMatch(generatePanel, /Select a project in the toolbar/);
	assert.doesNotMatch(generatePanel, /projectId: selectedProjectId/);
	assert.doesNotMatch(generatePanel, /useProjectMediaStore/);
	assert.match(
		readFileSync("packages/actioneditor-editor/editor/LibraryImageTree.tsx", "utf8"),
		/uploadLibraryImage/,
	);
	assert.match(generatePanel, /CollapseSection/);
	assert.match(generatePanel, /saveStillsToLibraryFolder/);
	assert.match(generatePanel, /t\("modeFromImages"\)/);
	const generateMessages = JSON.parse(
		readFileSync("lib/i18n/messages/en/generate.json", "utf8"),
	) as { image: { modeFromImages: string; promptRequired: string } };
	assert.equal(generateMessages.image.modeFromImages, "From images");
	assert.match(generatePanel, /\/api\/ai-content\/compose/);
	assert.match(generatePanel, /\/api\/ai-content\/generate-image/);
	assert.match(generatePanel, /t\("promptRequired"\)/);
	assert.equal(generateMessages.image.promptRequired, "Prompt is required");
	assert.match(generatePanel, /Boolean\(prompt\.trim\(\)\)/);
	assert.match(
		generatePanel,
		/cursor-not-allowed/,
		"empty Generate must not stay visually primary/green",
	);
	assert.match(generatePanel, /min-h-0 overflow-y-auto/);
	const historyLib = readFileSync("lib/image/generate-history.ts", "utf8");
	assert.match(historyLib, /mcp_jobs/);
	assert.match(historyLib, /editor_compose_image/);
	assert.match(historyLib, /historyPromptText/);
	const generateRoute = readFileSync(
		"app/api/ai-content/generate-image/route.ts",
		"utf8",
	);
	assert.match(generateRoute, /historyOnly/);
	const picker = readFileSync(
		"packages/actioneditor-editor/editor/LibraryFilePicker.tsx",
		"utf8",
	);
	assert.match(picker, /mode\?: "files" \| "folder"/);
	assert.match(picker, /onPickFolder/);
	const fetchStill = readFileSync(
		"app/api/ai-content/fetch-still/route.ts",
		"utf8",
	);
	assert.match(fetchStill, /isHighLevelFileHost\(url\.hostname\.toLowerCase\(\)\)/);
	assert.match(fetchStill, /isOwnSupabaseStorageUrl\(/, "this install's own storage, not every Supabase project");
	assert.match(fetchStill, /readAllowedUrlBytes\(url, stillUrlAllowed,/, "each redirect held to the same hosts");
	assert.match(
		readFileSync(
			"packages/actioneditor-editor/editor/save-stills-to-folder.ts",
			"utf8",
		),
		/fetch-still/,
	);
});

/**
 * The Local tab drew in this browser with SD-Turbo, which was removed
 * 2026-11-21: the window has Text and From images, and both run on a box.
 */
test("the Generate Image window has no on-device tab", () => {
	const panel = readFileSync(
		"packages/actioneditor-editor/editor/GenerateImagePanel.tsx",
		"utf8",
	);

	assert.match(panel, /type GenMode = "text" \| "refs";/);
	assert.match(panel, /data-tour="generate-image-tab-text"/);
	assert.match(panel, /data-tour="generate-image-tab-refs"/);
	assert.doesNotMatch(panel, /generate-image-tab-local/);
	assert.doesNotMatch(panel, /SD-Turbo|sd-turbo|sdTurbo/);
	assert.doesNotMatch(panel, /loadLocalImageModel|local-image-gen|browser-txt2img/);
	assert.doesNotMatch(panel, /localSourceUrl|pickLocalSourceFromLibrary/);
	const machineRun = panel.slice(panel.indexOf("if (picked) {"));
	const recorded = machineRun.indexOf("recordMachinePrompt({");
	const services = "packages/actioneditor-editor/services";
	assert.match(readFileSync(`${services}/machine-prompt-history.ts`, "utf8"), /historyOnly: true/);
	const still = readFileSync(`${services}/machine-still.ts`, "utf8");
	assert.match(
		still,
		/recordMachinePrompt\(\{[\s\S]*await runMachineJob\(/,
		"the still composer and the AI Image inspector save theirs too",
	);
	assert.match(
		readFileSync("lib/ai-director/run-mcp-tool.ts", "utf8"),
		/machineTakesTool\(tool, args, opts\.signal\)\)\) \{\s*\/\/ No job row[\s\S]{0,250}recordMachineToolPrompt\(tool, args\)/,
		"a picture the AI chat makes on the person's own machine has no job row",
	);
	assert.ok(
		recorded > 0 && recorded < machineRun.indexOf("await runMachineJob("),
		"a run on Local AI, My GPU or Hugging Face skips our server, so the tab saves its prompt",
	);

	const store = readFileSync(
		"packages/actioneditor-editor/stores/generate-image-store.ts",
		"utf8",
	);
	assert.match(store, /export type GenerateImageMode = "text" \| "refs";/);
	assert.doesNotMatch(store, /sourceMediaId/);

	for (const gone of [
		"packages/actioneditor-editor/services/browser-txt2img",
		"packages/actioneditor-editor/services/browser-ai/sd-turbo-tasks.ts",
		"packages/actioneditor-editor/editor/local-image-gen.ts",
		"lib/mcp/restyle.ts",
	]) {
		assert.ok(!existsSync(gone), `${gone} was removed`);
	}

	// Still used: the in-tab animator turns a library still into bytes.
	const stills = readFileSync(
		"packages/actioneditor-editor/editor/save-stills-to-folder.ts",
		"utf8",
	);
	assert.match(stills, /export async function blobFromStillUrl/);
	assert.match(stills, /export async function fileFromStillUrl/);
});

test("Generate Image previews reference photos inside the same modal", async () => {
	const tree = readFileSync(
		"packages/actioneditor-editor/editor/LibraryImageTree.tsx",
		"utf8",
	);
	assert.match(tree, /title=\{t\("preview"\)\}/);
	assert.match(tree, /<Eye /);
	assert.match(tree, /onPreview/);
	assert.doesNotMatch(
		tree,
		/SourceFilePreviewDialog/,
		"the tree reports the file; the Generate Image modal hosts the overlay",
	);

	const panel = readFileSync(
		"packages/actioneditor-editor/editor/GenerateImagePanel.tsx",
		"utf8",
	);
	assert.match(panel, /SourceFilePreviewDialog/);
	assert.match(panel, /<SourceFilePreviewDialog[\s\S]*embedded/);
	assert.match(
		panel,
		/relative flex min-h-\[28rem\][\s\S]*SourceFilePreviewDialog/,
		"preview fills the body under the Generate Image title so the two close buttons do not stack",
	);
	assert.match(
		panel,
		/onPreview=\{\(file, siblings\) =>/,
		"From images and Local both open the same in-modal overlay",
	);

	const {
		canPreviewSourceFile,
		previewKindForSourceFile,
	} = await import("../packages/actioneditor-editor/editor/source-file-preview");
	assert.equal(
		previewKindForSourceFile(
			"file",
			undefined,
			"https://filesafe.space/abc123",
		),
		"image",
	);
	assert.equal(
		canPreviewSourceFile({
			name: "file",
			url: "https://filesafe.space/abc123",
		}),
		true,
	);
});

test("a single-pick library tree swaps instead of refusing", () => {
	const tree = readFileSync(
		"packages/actioneditor-editor/editor/LibraryImageTree.tsx",
		"utf8",
	);

	// With room for one, a second pick is a change of mind. Treating it as an
	// overflow would make every swap a clear-then-pick.
	assert.match(tree, /const atMax = max > 1 && selectedUrls\.length >= max;/);
});

test("Generate Image lists every My Files page and avatar stills", () => {
	const browse = readFileSync(
		"packages/actioneditor-editor/editor/library-source-browse.ts",
		"utf8",
	);
	assert.match(browse, /fetchAllBrowsePages/);

	const tree = readFileSync(
		"packages/actioneditor-editor/editor/LibraryImageTree.tsx",
		"utf8",
	);
	assert.match(tree, /useAvatarsStore/);
	assert.match(tree, /sourceImages/);
	assert.match(tree, /t\("avatars"\)/);
	assert.match(tree, /role === "owner"/);
	assert.match(tree, /role === "user"/);

	const list = readFileSync("integrations/highlevel/media-list.ts", "utf8");
	assert.match(list, /GHL_MEDIA_MAX_PAGES/);
	assert.match(list, /isGhlListedChild/);
});

test("image generate uses the Comfy stale window; QC uses its own", () => {
	assert.equal(
		jobStaleAfterMs("editor_generate_image", { provider: "chrome" }),
		COMFY_STALE_AFTER_MS,
	);
	assert.equal(
		jobStaleAfterMs("editor_generate_image", { provider: "comfy" }),
		COMFY_STALE_AFTER_MS,
	);
	assert.equal(jobStaleAfterMs("queue_qc_render"), QC_STALE_AFTER_MS);
	assert.equal(jobStaleAfterMs("media_understand"), QC_STALE_AFTER_MS);
	assert.equal(jobStaleAfterMs("source_index_vision"), COMFY_STALE_AFTER_MS);
});

test("a job on a person's own AI account is never stalled, failed by the sweep or sent to a box", async () => {
	const now = Date.parse("2026-12-01T12:00:00Z");
	const quietFor = (ms: number) => new Date(now - ms).toISOString();
	const stamp = { __external: { provider: "heygen", model: "talk-1", requestId: "req-1" }, __retried: true, __noTrial: true };
	// A vendor may take hours and nothing of ours heartbeats: no window applies, for any tool the row carries.
	for (const tool of ["provider_generate", "editor_generate_image", "editor_animate_image"]) {
		const row = { id: "j1", user_id: "u1", tool, args: stamp, attempts: 0, progress: null, status: "running", updated_at: quietFor(11 * 60 * 60_000) };
		assert.equal(isJobStalled(row, now), false, `${tool} on an AI account is not stalled`);
		assert.equal(isJobStalled({ ...row, args: {} }, now), true, `the same quiet ${tool} of ours is`);
		// Reached anyway (a status read that raced the sweep): the row is not written to.
		const supabase = new Proxy({}, { get: () => assert.fail("a stalled-job path touched the database for an external row") });
		assert.deepEqual(
			{ ...(await resolveStalledJob(supabase as never, row, now)), error: "" },
			{ failed: false, retryJobId: null, error: "" },
		);
		// A failed one is never handed to the cloud worker, even with an error a retry pattern matches.
		assert.equal(await redispatchFailedJob(supabase as never, { ...row, status: "error", error: "timed out" }), null);
	}
	// The stamp alone decides it, with or without the row's external_provider column.
	const source = readFileSync("lib/mcp/job-staleness.ts", "utf8");
	assert.equal([...source.matchAll(/hasExternalStamp\(/g)].length, 4, "isJobStalled, canRedispatch, canResubmitPending, resolveStalledJob");
	assert.doesNotMatch(source, /external_provider/);
	// The queue's own second try of a failed job goes by it too.
	const failed = { tool: "provider_generate", status: "error", error: "timed out", attempts: 0 };
	assert.equal(mayRunAgain({ ...failed, args: { __external: stamp.__external } }), false);
	assert.equal(mayRunAgain({ ...failed, args: {} }), true, "the same failure of ours is run once more");
	assert.match(source, /export async function failedJobsToRunAgain[\s\S]{0,800}\.filter\(\(j\) => mayRunAgain\(/);
	assert.match(readFileSync("lib/mcp/job-pause.ts", "utf8"), /if \(existing\.external\) return null;/);
	assert.match(readFileSync("lib/mcp/job-cancel.ts", "utf8"), /cancelExternalJob\(supabase, opts\.jobId, opts\.userId\)/);
});

test("parseGeneratedSaveTo accepts only a My Files subfolder", async () => {
	const { parseGeneratedSaveTo } = await import("../lib/storage/generated-save-to");
	assert.deepEqual(parseGeneratedSaveTo({ provider: "SharedStorage", folderId: " f1 " }), {
		provider: "SharedStorage",
		folderId: "f1",
	});
	// My Files root is where the persisted copy already lands.
	assert.equal(parseGeneratedSaveTo({ provider: "SharedStorage", folderId: "" }), null);
	assert.equal(parseGeneratedSaveTo({ provider: "SharedStorage", folderId: "0" }), null);
	// Other destinations need a second upload, which the panel does.
	assert.equal(parseGeneratedSaveTo({ provider: "GoogleDrive", folderId: "123" }), null);
	assert.equal(parseGeneratedSaveTo("f1"), null);
	assert.equal(parseGeneratedSaveTo(null), null);
});

test("summarizeSaveTo is filed only when every still reached the folder", async () => {
	const { summarizeSaveTo } = await import("../lib/storage/generated-save-to");
	const saveTo = { provider: "SharedStorage" as const, folderId: "f1" };
	const filed = { status: "filed" as const, folderId: "f1", url: "https://x/a.jpg", ghlMediaId: "m1" };
	const failed = { status: "failed" as const, folderId: "f1", error: "not listed yet" };
	assert.equal(summarizeSaveTo(saveTo, [filed, filed]).status, "filed");
	assert.deepEqual(summarizeSaveTo(saveTo, [filed, failed]), {
		provider: "SharedStorage",
		folderId: "f1",
		status: "failed",
		error: "not listed yet",
	});
	assert.equal(summarizeSaveTo(saveTo, []).status, "failed");
});
