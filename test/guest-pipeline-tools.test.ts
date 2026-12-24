/**
 * What a guest's AI app can do with the pipelines, templates and rendered
 * videos kept on the device (lib/ai-director/guest-pipeline-tools.ts,
 * guest-template-tools.ts, guest-review-tools.ts): the tools keep the account
 * tools' names and arguments, name no tool a guest cannot run, change the
 * stored rows as the account tools change theirs, keep in step with a
 * pipeline whose drawer is open, and never ask a server. The stores are the
 * real modules over an IndexedDB held in memory.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { installMemoryIndexedDb } from "./helpers/memory-indexeddb";

installMemoryIndexedDb();

// What the stores read of a page: where "which is open" is kept, and where a change is announced.
const kept = new Map<string, string>();
const storage = {
	getItem: (key: string) => kept.get(key) ?? null,
	setItem: (key: string, value: string) => void kept.set(key, String(value)),
	removeItem: (key: string) => void kept.delete(key),
};
const page = Object.assign(new EventTarget(), { localStorage: storage }) as unknown as Record<string, unknown>;
Object.assign(globalThis, { window: page, localStorage: storage });

// A request to a server would be a bug in every test here.
const requests: string[] = [];
globalThis.fetch = (async (input: unknown) => {
	requests.push(String(input));
	throw new Error(`a guest tool asked the network for ${String(input)}`);
}) as typeof fetch;

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

const pipelines = () => import("../packages/actioneditor-editor/services/local-pipelines");
const templates = () => import("../packages/actioneditor-editor/services/local-projects");
const posts = () => import("../packages/actioneditor-editor/services/local-posts");
const drawers = () => import("../packages/actioneditor-editor/services/local-pipeline-drawer-sync");
const guest = () => import("../lib/ai-director/guest-tools");

type Out = Record<string, unknown>;

async function call(name: string, args: Record<string, unknown> = {}): Promise<Out> {
	const tool = (await guest()).guestLocalTool(name);
	assert.ok(tool, `${name} is not a guest tool`);
	return (await tool.run(args)) as Out;
}

/** A pipeline in the store, made the open one as the editor's rail does. */
async function openPipeline(name: string) {
	const row = await (await pipelines()).createLocalPipeline(name);
	const { writeActiveRail } = await import("../lib/editor/active-rail");
	writeActiveRail("pipeline", "guest", row.id);
	return row;
}

/** A template saved on this device with one bound merge field and one text clip. */
async function savedTemplate(name: string, key = "HEADLINE") {
	const { newLocalTemplateId, writeLocalTemplate } = await templates();
	return writeLocalTemplate({
		id: newLocalTemplateId(),
		name,
		edit: {
			timeline: { background: "#000000", tracks: [{ clips: [{ asset: { type: "text", text: `{{${key}}}` }, start: 0, length: 3 }] }] },
			output: { size: { width: 1080, height: 1920 } },
			merge: [{ find: key, replace: "Hello" }],
		},
		background: true,
	});
}

const groupsOf = (out: Out) => out.groups as Array<{ id: string; kind?: string; name?: string; parentId?: string; templatesByRatio: Record<string, string> }>;

async function storedBulk(pipelineId: string) {
	const row = await (await pipelines()).readLocalPipeline(pipelineId);
	const { normalizeBulkGenerate } = await import("../lib/bulk-generate/types");
	return normalizeBulkGenerate((row?.generation_settings as { bulkGenerate?: never }).bulkGenerate);
}

// ── The catalogue ────────────────────────────────────────────────────────

test("each new guest tool keeps an account tool's name and takes no argument that tool does not", async () => {
	const { getTool } = await import("../lib/mcp/registry");
	const { GUEST_PIPELINE_TOOLS } = await import("../lib/ai-director/guest-pipeline-tools");
	const { GUEST_TEMPLATE_TOOLS } = await import("../lib/ai-director/guest-template-tools");
	const { GUEST_REVIEW_TOOLS } = await import("../lib/ai-director/guest-review-tools");
	const added = [...GUEST_PIPELINE_TOOLS, ...GUEST_TEMPLATE_TOOLS, ...GUEST_REVIEW_TOOLS];
	assert.deepEqual(
		added.map((t) => t.name).sort(),
		[
			"pipeline_delete",
			"pipeline_delete_template_group",
			"pipeline_get",
			"pipeline_get_settings",
			"pipeline_move_template_group",
			"pipeline_select_template_group",
			"pipeline_set_brand_guide",
			"pipeline_set_generate_section",
			"pipeline_set_kit_ids",
			"pipeline_set_template_group",
			"pipeline_update",
			"pipeline_update_setting",
			"queue_delete",
			"queue_get_social_meta",
			"queue_list",
			"queue_reject",
			"queue_set_social_meta",
			"template_clone",
			"template_delete",
			"template_get",
			"template_rename",
		],
	);
	for (const tool of added) {
		const account = getTool(tool.name);
		assert.ok(account, `${tool.name} is not an account tool`);
		const accountProps = Object.keys((account.inputSchema as { properties?: object }).properties ?? {});
		for (const key of Object.keys(tool.inputSchema.properties ?? {})) {
			assert.ok(accountProps.includes(key), `${tool.name}: the account tool takes no "${key}"`);
		}
		for (const key of tool.inputSchema.required ?? []) {
			assert.ok(key in (tool.inputSchema.properties ?? {}), `${tool.name}: required "${key}" is not a field`);
		}
		// The first sentence is all a small model reads (catalog-format.ts schemaTextFor).
		assert.ok(tool.description.split(/(?<=\.)\s/)[0].length <= 240, `${tool.name}: the first sentence is too long to be the gist`);
	}
	// A guest's pipeline is the open one unless named: only a delete must name it.
	for (const tool of GUEST_PIPELINE_TOOLS) {
		assert.equal((tool.inputSchema.required ?? []).includes("pipelineId"), tool.name === "pipeline_delete", tool.name);
	}
});

test("no guest tool's words send an AI app to a tool a guest cannot run, a job to poll or a skill page", async () => {
	const { getTool } = await import("../lib/mcp/registry");
	const { GUEST_LOCAL_TOOLS, GUEST_UNAVAILABLE_TOOLS, GUEST_OWN_COMPUTE_TOOLS, guestToolForCatalog, guestOwnComputeNeeded } = await guest();
	const { GUEST_GENERATE_TOOLS } = await import("../lib/ai-director/guest-review-tools");
	const { guestNextAfterGenerateSection } = await import("../lib/ai-director/guest-pipeline-tools");
	const browser = (JSON.parse(src("public/generated/director-browser-tools.json")) as { tools: Array<{ name: string; description: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] } }> }).tools;
	const runs = new Set([...GUEST_LOCAL_TOOLS.map((t) => t.name), ...browser.map((t) => t.name).filter((name) => !GUEST_UNAVAILABLE_TOOLS.has(name))]);
	const patched = browser.filter((t) => GUEST_GENERATE_TOOLS.has(t.name) || GUEST_OWN_COMPUTE_TOOLS.has(t.name)).map((t) => guestToolForCatalog(t));
	assert.equal(patched.length, 5, "the three Generate tools and the two own-compute tools are browser tools");
	const { GUEST_PIPELINE_TOOLS } = await import("../lib/ai-director/guest-pipeline-tools");
	const { GUEST_TEMPLATE_TOOLS } = await import("../lib/ai-director/guest-template-tools");
	const { GUEST_REVIEW_TOOLS } = await import("../lib/ai-director/guest-review-tools");
	const texts: Array<[string, string]> = [
		...[...GUEST_PIPELINE_TOOLS, ...GUEST_TEMPLATE_TOOLS, ...GUEST_REVIEW_TOOLS, ...patched].map((t): [string, string] => [t.name, JSON.stringify(t)]),
		["the hint after the Generate section", JSON.stringify(guestNextAfterGenerateSection("lpipe_x"))],
		...[...GUEST_OWN_COMPUTE_TOOLS].map((name): [string, string] => [`${name} refusal`, guestOwnComputeNeeded(name)]),
	];
	for (const [where, text] of texts) {
		for (const word of new Set(text.match(/\b[a-z]+(?:_[a-z0-9]+)+\b/g) ?? [])) {
			if (!getTool(word)) continue;
			assert.ok(runs.has(word), `${where} names ${word}, which a guest's editor does not run`);
		}
		assert.doesNotMatch(text, /mcp_job_status|action-editor:\/\/|jobId/, `${where} speaks of a server job or a skill page`);
	}
	for (const name of GUEST_GENERATE_TOOLS) assert.ok(runs.has(name) && !GUEST_UNAVAILABLE_TOOLS.has(name), `${name} is open to a guest`);
});

test("Generate and the own-compute tools are listed for a guest with only the fields their guest run reads", async () => {
	const { guestToolForCatalog, GUEST_OWN_COMPUTE_TOOLS, guestOwnComputeNeeded, guestToolUnavailable, guestOwnComputeTool } = await guest();
	const { isSignupNeededText } = await import("../lib/mcp/account-asks");
	const { ARTIFACT_UNAVAILABLE_TOOLS } = await import("../lib/ai-director/artifact-tools");
	const browser = (JSON.parse(src("public/generated/director-browser-tools.json")) as { tools: Array<{ name: string; description: string; inputSchema: { properties?: Record<string, unknown>; required?: string[] } }> }).tools;
	const listed = (name: string) => {
		const tool = browser.find((t) => t.name === name);
		assert.ok(tool, `${name} is not in the built browser tool list`);
		return { shipped: tool, guest: guestToolForCatalog(tool) };
	};

	for (const name of ["generate_run", "generate_videos_from_clips", "generate_videos_from_csv"]) {
		const { shipped, guest: mine } = listed(name);
		const props = Object.keys(mine.inputSchema.properties ?? {});
		assert.ok(!props.includes("idempotencyKey"), `${name}: a guest's run has no job to find again`);
		assert.ok(!(mine.inputSchema.required ?? []).includes("pipelineId"), `${name}: the open pipeline is the default`);
		for (const key of props) assert.ok(key in (shipped.inputSchema.properties ?? {}), `${name}: ${key} is not the tool's own field`);
		assert.match(mine.description, /kept on this device in the pipeline's To review list \(queue_list\), and nothing is uploaded\./);
		assert.match(mine.description, /there is no job to poll/);
	}
	// A table by address would have this browser read an address the caller names: a guest's rows come as text.
	const csv = Object.keys(listed("generate_videos_from_csv").guest.inputSchema.properties ?? {});
	assert.ok(csv.includes("csv"));
	for (const key of ["fileUrl", "fileName", "sheet"]) assert.ok(!csv.includes(key), `generate_videos_from_csv lists ${key} for a guest`);

	assert.deepEqual([...GUEST_OWN_COMPUTE_TOOLS].sort(), ["editor_animate_scene", "editor_compose_image"]);
	for (const name of GUEST_OWN_COMPUTE_TOOLS) {
		const { shipped, guest: mine } = listed(name);
		assert.match(mine.description.split(/(?<=\.)\s/)[0], /on compute the person connected themselves/);
		assert.doesNotMatch(mine.description, /cloud worker|My Files|MCP account/);
		const props = Object.keys(mine.inputSchema.properties ?? {});
		assert.ok(props.length > 0 && props.length < Object.keys(shipped.inputSchema.properties ?? {}).length);
		for (const key of mine.inputSchema.required ?? []) assert.ok(props.includes(key), `${name}: required ${key} was dropped from its fields`);
		// What is missing is a place to run it, not an account: the sign-up prompt must not open on this answer.
		assert.equal(guestToolUnavailable(name), guestOwnComputeNeeded(name));
		assert.equal(isSignupNeededText(guestOwnComputeNeeded(name)), false);
		assert.match(guestOwnComputeNeeded(name), /Hugging Face account or GPU machine under Settings → My GPU/);
		assert.equal(guestOwnComputeTool(name), true);
		assert.ok(ARTIFACT_UNAVAILABLE_TOOLS.has(name), `${name} needs the internet, which the Claude artifact cannot reach`);
	}
	assert.deepEqual(Object.keys(listed("editor_compose_image").guest.inputSchema.properties ?? {}).sort(), ["backgroundImage", "editModel", "height", "images", "prompt", "seed", "width"]);
});

test("the runner sends a guest's Generate to its tab and an own-compute tool to the person's machine, before any page handler", () => {
	const run = src("lib/ai-director/run-mcp-tool.ts");
	const guestBranch = run.slice(run.indexOf("if (!getEditorHost().director.accountTools) {\n\t\t\t// A tool over what this browser holds runs here"));
	const generate = guestBranch.indexOf("if (GUEST_GENERATE_TOOLS.has(tool)) {");
	const own = guestBranch.indexOf("if (guestOwnComputeTool(tool)) {");
	const handler = guestBranch.indexOf("getMcpRelayHandler(tool)");
	assert.ok(generate > 0 && own > generate && handler > own, "the two guest paths come before the page handler is looked up");
	// Never the tool's own page handler, which goes on to our cloud when no machine takes the call.
	const ownBlock = guestBranch.slice(own, handler);
	assert.match(ownBlock, /if \(!\(await ops\.machineTakesTool\(tool, args, opts\.signal\)\)\) \{\s*const detail = guestOwnComputeNeeded\(tool\);\s*return \{ ok: false, summary: detail, detail \};/);
	assert.match(ownBlock, /ops\.runToolOnMachine\(buildImageRenderContext\(\), tool, args/);
	// The Generate tab takes the render slot itself: wrapping it in the gate would wait on itself.
	const gate = src("lib/browser-ai/work-gate.ts");
	for (const name of ["generate_run", "generate_videos_from_clips", "generate_videos_from_csv"]) assert.match(gate, new RegExp(`"${name}"`));
});

// ── Pipelines ────────────────────────────────────────────────────────────

test("with no pipeline in the browser a settings tool says how to make one and makes none", async () => {
	await assert.rejects(call("pipeline_get_settings"), /this browser has none yet\. pipeline_create \{ name \} makes one/);
	await assert.rejects(call("pipeline_set_kit_ids", { objectIds: ["lobject_1"] }), /pipeline_create/);
	await assert.rejects(call("pipeline_get", { pipelineId: "lpipe_missing" }), /No pipeline "lpipe_missing" is kept in this browser/);
	assert.equal((await (await pipelines()).listLocalPipelines()).length, 0);
});

test("a pipeline's Generate section is written, read back and hinted on, with only templates saved on this device", async () => {
	const pipeline = await openPipeline("Daily tips");
	const template = await savedTemplate("Tip card");

	const before = await call("pipeline_get_settings");
	assert.equal(before.pipelineId, pipeline.id);
	assert.equal(groupsOf(before).length, 1);
	assert.ok((before.changeablePaths as string[]).includes("minClipLength"));
	assert.ok((before.videoStyles as unknown[]).length > 0);
	// Nothing to render yet: the first step is to author a template, on this pipeline.
	assert.deepEqual((before.suggestedNext as Out).tool, "editor_begin");
	assert.deepEqual((before.suggestedNext as Out).args, { pipelineId: pipeline.id });

	// A made-up or account template id would sit in the group until Generate failed on it.
	await assert.rejects(
		call("pipeline_set_generate_section", { bulkGenerate: { templatesByRatio: { "9:16": "local_nope" } } }),
		/Template not found on this device: local_nope\. template_list names the ones saved here/,
	);
	await assert.rejects(call("pipeline_set_generate_section", { bulkGenerate: { templatesByRatio: { "9:16": "3f1c2a" } } }), /Template not found on this device/);
	await assert.rejects(call("pipeline_set_generate_section", { bulkGenerate: { slides: [] } }), /slides belonged to the retired slide planner/);
	await assert.rejects(call("pipeline_set_generate_section", {}), /bulkGenerate object is required/);

	const wrote = await call("pipeline_set_generate_section", {
		bulkGenerate: {
			templatesByRatio: { "9:16": template.id },
			mergeData: { rows: [{ id: "r1", values: { HEADLINE: "Drink water" } }, { id: "r2", values: { HEADLINE: "Sleep early" } }] },
		},
	});
	assert.equal(wrote.ok, true);
	assert.equal(wrote.pipelineId, pipeline.id);
	const next = wrote.nextStep as Out;
	assert.equal(next.tool, "generate_run");
	assert.deepEqual(next.args, { pipelineId: pipeline.id, mode: "all" });
	assert.match(String(next.remaining), /queue_list → queue_set_social_meta/);

	const bulk = await storedBulk(pipeline.id);
	const group = (bulk.groups ?? [])[0];
	assert.equal(group.templatesByRatio["9:16"], template.id);
	assert.equal(group.mergeData?.rows?.length, 2);

	const after = await call("pipeline_get_settings", { pipelineId: pipeline.id });
	assert.equal((after.hasMergeFields as Record<string, boolean>)[group.id], true);
	assert.equal((after.suggestedNext as Out).tool, "generate_run");

	// pipeline_list used to count a key nothing writes, and said 0 templates for every pipeline.
	const listed = (await call("pipeline_list")).pipelines as Array<{ id: string; templates: number; groups: number }>;
	assert.deepEqual(listed.find((p) => p.id === pipeline.id) && { templates: listed.find((p) => p.id === pipeline.id)?.templates, groups: listed.find((p) => p.id === pipeline.id)?.groups }, { templates: 1, groups: 1 });
});

test("template groups are made, nested, selected, moved and deleted as the account tools do it", async () => {
	const pipeline = await openPipeline("Series");
	const a = await savedTemplate("A");
	const b = await savedTemplate("B");
	const first = groupsOf(await call("pipeline_get_settings"))[0].id;
	await call("pipeline_set_template_group", { groupId: first, name: "Episode one", templatesByRatio: { "9:16": a.id } });

	const made = await call("pipeline_set_template_group", { name: "Episode two", templatesByRatio: { "16:9": b.id } });
	const second = (made.group as { id: string; name: string; templatesByRatio: Record<string, string> });
	assert.notEqual(second.id, first);
	assert.equal(second.name, "Episode two");
	// A new group does not inherit the selected group's templates.
	assert.deepEqual(second.templatesByRatio, { "16:9": b.id });
	assert.equal(made.selectedGroupId, second.id, "a group just made is the selected one");
	await assert.rejects(call("pipeline_set_template_group", { name: "Bad", templatesByRatio: { "1:1": "local_gone" } }), /Template not found on this device: local_gone/);

	const folder = (await call("pipeline_set_template_group", { name: "Season", kind: "folder" })).group as { id: string; kind: string };
	assert.equal(folder.kind, "folder");
	await assert.rejects(call("pipeline_set_generate_section", { groupId: folder.id, bulkGenerate: { templatesByRatio: { "9:16": a.id } } }), /That id is a folder/);

	const moved = await call("pipeline_move_template_group", { groupId: second.id, parentId: folder.id });
	assert.equal((moved.group as { parentId?: string }).parentId, folder.id);
	const back = await call("pipeline_move_template_group", { groupId: second.id, parentId: null, index: 0 });
	assert.equal((back.group as { parentId?: string }).parentId ?? null, null);
	// A group's place among its siblings is its sortOrder.
	const atRoot = ((await storedBulk(pipeline.id)).groups ?? []).filter((g) => !g.parentId).sort((x, y) => (x.sortOrder ?? 0) - (y.sortOrder ?? 0));
	assert.equal(atRoot[0].id, second.id, "index 0 puts it first among its siblings");

	assert.equal((await call("pipeline_select_template_group", { groupId: first })).selectedGroupId, first);
	await assert.rejects(call("pipeline_select_template_group", { groupId: "nope" }), /Unknown group "nope"/);

	assert.equal((await call("pipeline_delete_template_group", { groupId: second.id })).ok, true);
	assert.deepEqual((await storedBulk(pipeline.id)).groups?.map((g) => g.id).sort(), [first, folder.id].sort());
	await assert.rejects(call("pipeline_delete_template_group", { groupId: first }), /The last video group cannot be deleted/);
	// Deleting a group deletes no template.
	assert.ok(await (await templates()).readLocalTemplate(b.id));
});

test("settings, the brand guide and the kit change in the stored row and nowhere else", async () => {
	const pipeline = await openPipeline("Brand");
	const set = await call("pipeline_update_setting", { path: "minClipLength", value: "12" });
	assert.equal(set.value, 12);
	assert.equal(((await (await pipelines()).readLocalPipeline(pipeline.id))?.generation_settings as Out).minClipLength, 12);
	await assert.rejects(call("pipeline_update_setting", { path: "videoTemplate.slides", value: 1 }), /isn't a changeable pipeline setting/);
	await assert.rejects(call("pipeline_update_setting", { path: "minClipLength", value: "soon" }), /needs a number/);

	await assert.rejects(call("pipeline_set_brand_guide", {}), /Provide brandGuide or clear:true/);
	const guide = await call("pipeline_set_brand_guide", { brandGuide: { brandName: "Northwind", colors: { primary: "#112233" } } });
	assert.equal((guide.brandGuide as { brandName?: string }).brandName, "Northwind");
	// A patch: the colour stays when only the tagline is sent.
	await call("pipeline_set_brand_guide", { brandGuide: { tagline: "Go north" } });
	const read = (await call("pipeline_get_settings")).brandGuide as { brandName?: string; tagline?: string; colors?: { primary?: string } };
	assert.deepEqual([read.brandName, read.tagline, read.colors?.primary], ["Northwind", "Go north", "#112233"]);
	await call("pipeline_set_brand_guide", { clear: true });
	assert.equal(((await call("pipeline_get_settings")).brandGuide as { brandName?: string }).brandName ?? "", "");

	await assert.rejects(call("pipeline_set_kit_ids", {}), /Provide at least one of objectIds, setIds, voiceIds/);
	const kit = await call("pipeline_set_kit_ids", { objectIds: ["lobject_1", "lobject_2"], voiceIds: ["af_heart"] });
	assert.deepEqual((kit.effective as { objectIds: string[] }).objectIds, ["lobject_1", "lobject_2"]);
	assert.deepEqual((kit.effective as { voiceIds: string[] }).voiceIds, ["af_heart"]);
	// The earlier setting is still there: each write puts the whole row back, changed in one place.
	assert.equal(((await (await pipelines()).readLocalPipeline(pipeline.id))?.generation_settings as Out).minClipLength, 12);

	assert.deepEqual((await call("pipeline_update", { name: "Brand two" })).pipeline, { id: pipeline.id, name: "Brand two" });
	const trimmed = await call("pipeline_get");
	assert.equal(trimmed.trimmed, true);
	const whole = await call("pipeline_get", { verbose: true });
	assert.equal((whole.pipeline as { name: string }).name, "Brand two");
	assert.equal(whole.trimmed, undefined);

	// The open pipeline is never deleted by default.
	await assert.rejects(call("pipeline_delete", {}), /needs the pipelineId to delete/);
	assert.equal((await call("pipeline_delete", { pipelineId: pipeline.id })).ok, true);
	assert.equal(await (await pipelines()).readLocalPipeline(pipeline.id), null);
});

test("a tool's write and the open drawer's copy do not undo each other", async () => {
	const pipeline = await openPipeline("Open in the drawer");
	const other = await (await pipelines()).createLocalPipeline("Not open");
	const { registerOpenPipelineDrawer, pipelineDrawerOpenOn } = await drawers();
	const { patchLocalPipeline, readLocalPipeline } = await pipelines();
	const steps: string[] = [];
	let shown: Out | null = null;
	// The drawer as PipelineDetailDrawer registers it: an edit waiting on its autosave timer, and its own copy of the row.
	const close = registerOpenPipelineDrawer({
		pipelineId: pipeline.id,
		saveNow: async () => {
			steps.push("drawer saves");
			await patchLocalPipeline(pipeline.id, { generationSettings: { maxClipLength: 45 } });
		},
		reread: async () => {
			steps.push("drawer reads");
			shown = ((await readLocalPipeline(pipeline.id))?.generation_settings ?? null) as Out | null;
		},
		close: () => void steps.push("drawer closes"),
	});
	assert.equal(pipelineDrawerOpenOn(pipeline.id), true);

	await call("pipeline_update_setting", { pipelineId: pipeline.id, path: "minClipLength", value: 9 });
	assert.deepEqual(steps, ["drawer saves", "drawer reads"]);
	// Both changes are stored, and the drawer shows both.
	const stored = (await readLocalPipeline(pipeline.id))?.generation_settings as Out;
	assert.deepEqual([stored.minClipLength, stored.maxClipLength], [9, 45]);
	assert.deepEqual([(shown as Out | null)?.minClipLength, (shown as Out | null)?.maxClipLength], [9, 45]);

	// A pipeline whose drawer is not open is written without it.
	steps.length = 0;
	await call("pipeline_update_setting", { pipelineId: other.id, path: "minClipLength", value: 7 });
	// A copy is compared: the assertion would narrow `steps` itself to the type of an empty list.
	assert.deepEqual([...steps], []);

	// A drawer that cannot save or read does not fail the tool.
	close();
	const closeBroken = registerOpenPipelineDrawer({
		pipelineId: pipeline.id,
		saveNow: async () => {
			throw new Error("save failed");
		},
		reread: async () => {
			throw new Error("read failed");
		},
		close: () => {
			throw new Error("close failed");
		},
	});
	const warn = console.warn;
	console.warn = () => {};
	try {
		assert.equal((await call("pipeline_update_setting", { pipelineId: pipeline.id, path: "minClipLength", value: 11 })).ok, true);
		// Nor does one that cannot close fail a delete.
		assert.equal((await call("pipeline_delete", { pipelineId: other.id })).ok, true);
		const doomed = await (await pipelines()).createLocalPipeline("Broken drawer");
		closeBroken();
		const closeDoomed = registerOpenPipelineDrawer({ pipelineId: doomed.id, saveNow: async () => {}, reread: async () => {}, close: () => { throw new Error("close failed"); } });
		assert.equal((await call("pipeline_delete", { pipelineId: doomed.id })).ok, true);
		closeDoomed();
	} finally {
		console.warn = warn;
	}
	assert.equal(pipelineDrawerOpenOn(pipeline.id), false);

	// A tool deletes the pipeline whose drawer is open: the drawer closes (it would show a pipeline
	// whose edits are saved nowhere), and the answer says which of its videos stay on the device.
	steps.length = 0;
	const reopened = registerOpenPipelineDrawer({
		pipelineId: pipeline.id,
		saveNow: async () => void steps.push("drawer saves"),
		reread: async () => void steps.push("drawer reads"),
		close: () => void steps.push("drawer closes"),
	});
	const { addLocalPost, listLocalPosts } = await posts();
	const left = await addLocalPost({ pipelineId: pipeline.id, title: "Kept after the pipeline", description: "", hashtags: [] });
	const gone = await call("pipeline_delete", { pipelineId: pipeline.id });
	assert.deepEqual(steps, ["drawer closes"]);
	assert.deepEqual([gone.ok, gone.deletedId, gone.videosLeft], [true, pipeline.id, 1]);
	assert.match(String(gone.note), /^1 video it rendered is still on this device\. queue_list with no pipelineId lists it; queue_delete removes one\.$/);
	assert.equal(await readLocalPipeline(pipeline.id), null);
	// As the note says: the list of every pipeline's videos still has it, and it can be removed.
	assert.ok(((await call("queue_list")).items as Out[]).some((item) => item.id === left.id));
	assert.equal((await call("queue_delete", { id: left.id })).deleted, true);
	assert.equal((await listLocalPosts("*")).some((p) => p.id === left.id), false);
	reopened();

	// The drawer itself registers for a pipeline kept in the browser, and flushes its pending save.
	const drawer = src("packages/actioneditor-editor/editor/PipelineDetailDrawer.tsx");
	assert.match(drawer, /if \(!pipelineId \|\| !isLocalPipelineId\(pipelineId\)\) return;\s*return registerOpenPipelineDrawer\(\{/);
	assert.match(drawer, /saveNow: async \(\) => \{[\s\S]{0,300}pendingSaveRef\.current = null;[\s\S]{0,120}await pending\.run\(\);/);
	assert.match(drawer, /reread: async \(\) => \{[\s\S]{0,700}hydrate\(cfg\.generation_settings, cfg\.name \?\? ""\);/);
	assert.match(drawer, /close: \(\) => \{[\s\S]{0,260}closeRef\.current\(\);/);
});

// ── Templates ────────────────────────────────────────────────────────────

test("a template saved on this device is read, copied and renamed; the open project's name goes to the editor", async () => {
	const { useProjectStore } = await import("../packages/actioneditor-editor/stores/project-store");
	const template = await savedTemplate("Opening card", "TITLE");
	const { readLocalTemplate, listLocalTemplates } = await templates();
	kept.set("openreel-local-last-own-template", template.id);

	const summary = await call("template_get", { templateId: template.id });
	assert.deepEqual([summary.id, summary.name, summary.isBuiltin, summary.width, summary.height, summary.clipCount], [template.id, "Opening card", false, 1080, 1920, 1]);
	assert.deepEqual(await call("template_get", { id: template.id, path: "merge[0].find" }).then((o) => [o.found, o.value]), [true, "TITLE"]);
	assert.equal(((await call("template_get", { templateId: template.id, raw: true })).edit as { merge: unknown[] }).merge.length, 1);
	await assert.rejects(call("template_get", {}), /needs a templateId/);
	await assert.rejects(call("template_get", { templateId: "8d2f" }), /is not on this device/);
	await assert.rejects(call("template_get", { templateId: "local_missing" }), /No project local_missing is saved on this device/);

	const copy = await call("template_clone", { templateId: template.id });
	assert.equal(copy.name, "Opening card (copy)");
	assert.notEqual(copy.id, template.id);
	assert.deepEqual((await readLocalTemplate(String(copy.id)))?.edit, template.edit);
	// A copy an AI made is not the project the person's next visit opens.
	assert.equal(kept.get("openreel-local-last-own-template"), template.id);

	// The editor on screen saves the open project under the name it holds: a rename tells it.
	const adopted: Array<{ id: string; name: string }> = [];
	page.__mediaEditorLocalTemplate = { id: () => template.id, adopt: (meta: { id: string; name: string }) => adopted.push(meta) };
	try {
		assert.deepEqual(await call("template_rename", { templateId: template.id, name: "Cold open" }), { ok: true, id: template.id, name: "Cold open" });
		assert.deepEqual(adopted, [{ id: template.id, name: "Cold open" }]);
		// The project on screen is renamed too: editor_save_template saves under that name.
		assert.equal(useProjectStore.getState().project.name, "Cold open");
		await call("template_rename", { templateId: String(copy.id), name: "Spare" });
		assert.equal(adopted.length, 1, "another template's rename is not the editor's business");
		assert.equal(useProjectStore.getState().project.name, "Cold open");
		await assert.rejects(call("template_rename", { templateId: template.id }), /needs a name/);
		// The open project is not deleted from under the editor, whose next save would bring it back.
		await assert.rejects(call("template_delete", { templateId: template.id }), /is the project open in the editor/);
	} finally {
		delete page.__mediaEditorLocalTemplate;
	}
	assert.deepEqual((await listLocalTemplates()).filter((t) => [template.id, copy.id].includes(t.id)).map((t) => t.name).sort(), ["Cold open", "Spare"]);
});

test("deleting a template takes it out of every pipeline group, and keeps a pipeline's last video group", async () => {
	const pipeline = await openPipeline("Two episodes");
	const keep = await savedTemplate("Keep");
	const drop = await savedTemplate("Drop");
	const first = groupsOf(await call("pipeline_get_settings"))[0].id;
	await call("pipeline_set_template_group", { groupId: first, name: "One", templatesByRatio: { "9:16": keep.id } });
	const second = ((await call("pipeline_set_template_group", { name: "Two", templatesByRatio: { "9:16": drop.id } })).group as { id: string }).id;
	const solo = await (await pipelines()).createLocalPipeline("One video");
	await call("pipeline_set_generate_section", { pipelineId: solo.id, bulkGenerate: { templatesByRatio: { "9:16": drop.id } } });

	const out = await call("template_delete", { templateId: drop.id });
	assert.equal(out.deletedId, drop.id);
	assert.deepEqual(out.removedGroups, [{ pipelineId: pipeline.id, groupId: second, name: "Two" }]);
	assert.equal(await (await templates()).readLocalTemplate(drop.id), null);
	assert.deepEqual((await storedBulk(pipeline.id)).groups?.map((g) => g.id), [first]);
	// The other pipeline's only video group stays, with the slot emptied.
	const left = (await storedBulk(solo.id)).groups ?? [];
	assert.equal(left.length, 1);
	assert.deepEqual(Object.values(left[0].templatesByRatio).filter(Boolean), []);
	// A pipeline with nothing left to render is pointed back at authoring a template.
	assert.equal(((await call("pipeline_get_settings", { pipelineId: solo.id })).suggestedNext as Out).tool, "editor_begin");
	assert.equal(((await call("pipeline_list")).pipelines as Array<{ id: string; templates: number }>).find((p) => p.id === solo.id)?.templates, 0);
});

// ── The To review list ───────────────────────────────────────────────────

test("the videos kept on this device are listed, their words changed, and removed", async () => {
	const { addLocalPost, listLocalPosts } = await posts();
	const pipeline = await openPipeline("Reviewed");
	const other = await (await pipelines()).createLocalPipeline("Other");
	const now = Date.now();
	const older = await addLocalPost({ pipelineId: pipeline.id, title: "First", description: "One", hashtags: ["#a"], video: new Blob(["x"], { type: "video/mp4" }), ratioId: "9:16", durationSec: 4, width: 1080, height: 1920, createdAt: now - 2000 });
	const newer = await addLocalPost({ pipelineId: pipeline.id, title: "Second", description: "Two", hashtags: [], video: new Blob(["y"], { type: "video/mp4" }), createdAt: now - 1000 });
	const elsewhere = await addLocalPost({ pipelineId: other.id, title: "Elsewhere", description: "", hashtags: [], video: new Blob(["z"], { type: "video/mp4" }), createdAt: now - 500 });

	const all = await call("queue_list");
	assert.deepEqual((all.items as Array<{ id: string }>).map((p) => p.id), [elsewhere.id, newer.id, older.id], "newest first, every pipeline");
	assert.equal(all.keptIn, "this device");
	const mine = await call("queue_list", { pipelineId: pipeline.id, limit: 1 });
	assert.deepEqual([(mine.items as Array<{ id: string }>).map((p) => p.id), mine.total, mine.returned], [[newer.id], 2, 1]);
	const one = (await call("queue_list", { pipelineId: pipeline.id })).items as Array<Out>;
	const row = one.find((p) => p.id === older.id) as Out;
	assert.deepEqual([row.status, row.hasVideo, row.ratioId, row.width, row.height, row.durationSec], ["reviewing", true, "9:16", 1080, 1920, 4]);
	assert.equal("video" in row, false, "the MP4's bytes are not sent to the AI app");
	assert.equal(((await call("queue_list", { status: "approved" })).items as unknown[]).length, 0);
	await assert.rejects(call("queue_list", { pipelineId: "lpipe_nope" }), /No pipeline "lpipe_nope" is kept in this browser/);

	assert.deepEqual(await call("queue_get_social_meta", { id: older.id }).then((o) => [o.title, o.description, o.hashtags]), ["First", "One", ["#a"]]);
	const set = await call("queue_set_social_meta", { id: older.id, title: " Better first ", tags: ["hydration", "#Sleep", "hydration", " "], accountId: "acct_1" });
	assert.deepEqual([set.title, set.description, set.hashtags, set.notUsed], ["Better first", "One", ["#hydration", "#Sleep"], ["accountId"]]);
	assert.deepEqual((await listLocalPosts(pipeline.id)).find((p) => p.id === older.id)?.hashtags, ["#hydration", "#Sleep"]);
	await assert.rejects(call("queue_set_social_meta", { id: older.id }), /needs title, description or tags/);
	await assert.rejects(call("queue_set_social_meta", { id: "lpost_nope", title: "x" }), /No video "lpost_nope" is in a To review list on this device/);
	await assert.rejects(call("queue_get_social_meta", {}), /needs the video's id/);

	assert.equal((await call("queue_reject", { id: newer.id })).deleted, true);
	assert.equal((await call("queue_delete", { id: elsewhere.id })).deleted, true);
	assert.deepEqual((await listLocalPosts("*")).map((p) => p.id), [older.id]);
});

// ── Generate ─────────────────────────────────────────────────────────────

test("Generate opens the pipeline's tab, brings the drawer in step, runs the tab's own handler and answers with a guest's next step", async () => {
	const { runGuestGenerate } = await import("../lib/ai-director/guest-review-tools");
	const relay = await import("../packages/actioneditor-editor/services/mcp-relay-client");
	const { registerOpenPipelineDrawer } = await drawers();
	const pipeline = await openPipeline("Rendered here");
	const steps: string[] = [];
	const sent: Array<Record<string, unknown>> = [];
	const said: string[] = [];

	// The editor as EditorInterface and the Generate section wire it: opening the pipeline mounts its section.
	relay.setMcpPipelineSwitchHandler((id) => {
		steps.push(`editor opens ${id}`);
		relay.setMcpRelayPipelineId(id);
		return true;
	});
	const { addLocalPost } = await posts();
	const handler: Parameters<typeof relay.registerMcpRelayHandler>[1] = async (args, onProgress) => {
		steps.push("tab renders");
		sent.push(args);
		onProgress({ phase: "render", message: "Row 1 of 1", progress: 50 });
		// As the tab does it: the video is kept as a post that names its group's template, and the
		// answer names the copy it rendered from, which the run has removed by then. A range run
		// here stands for a video whose post is not found.
		const post = await addLocalPost({ pipelineId: pipeline.id, templateId: "local_master", title: "Row 1", description: "", hashtags: [] });
		const queueItemId = args.mode === "range" ? "lpost_not_kept" : post.id;
		// What the tab's handler answers for an account: a next step on our servers.
		return { ok: true, mode: "all", jobs: 1, count: 1, videos: [{ title: "Row 1", queueItemId, templateId: "local_copy_removed", ratioId: "9:16" }], errors: [], nextStep: { tool: "queue_qc_render", args: { id: queueItemId } } };
	};
	// The drawer hears which pipeline's Generate tab to show.
	const shown: string[] = [];
	const onShow = (event: Event) => shown.push((event as CustomEvent<{ pipelineId: string }>).detail.pipelineId);
	(page as unknown as EventTarget).addEventListener("mcp-open-generate-tab", onShow);
	relay.registerMcpRelayHandler("generate_run", handler);
	relay.registerMcpRelayHandler("generate_videos_from_csv", handler);
	const close = registerOpenPipelineDrawer({
		pipelineId: pipeline.id,
		saveNow: async () => void steps.push("drawer saves"),
		reread: async () => void steps.push("drawer reads"),
		close: () => void steps.push("drawer closes"),
	});
	try {
		// No pipeline named: the open one.
		const out = await runGuestGenerate("generate_run", { mode: "all", idempotencyKey: "k1" }, undefined, (p) => said.push(String(p.message)));
		assert.deepEqual(steps, [`editor opens ${pipeline.id}`, "drawer saves", "drawer reads", "tab renders"]);
		assert.deepEqual(sent[0], { mode: "all", pipelineId: pipeline.id });
		assert.deepEqual(said, ["Row 1 of 1"]);
		assert.equal(out.count, 1);
		assert.equal(out.keptIn, "this device");
		assert.deepEqual([(out.nextStep as Out).tool, (out.nextStep as Out).args], ["queue_list", { pipelineId: pipeline.id }]);
		assert.match(String(out.note), /1 video rendered in this browser and kept in the To review list of "Rendered here"/);
		assert.deepEqual(shown, [pipeline.id], "the person sees the Generate tab the run reports in");
		// The template named is the one the group holds, not the copy the run removed.
		const [video] = out.videos as Out[];
		assert.equal(video.templateId, "local_master");
		assert.equal(video.queueItemId, (await (await posts()).listLocalPosts(pipeline.id))[0].id);
		// With no post to read it from, no template is named: a removed copy's id would lead nowhere.
		const unkept = await runGuestGenerate("generate_run", { mode: "range", fromRow: 1, toRow: 1 });
		assert.deepEqual(unkept.videos, [{ title: "Row 1", queueItemId: "lpost_not_kept", ratioId: "9:16" }]);
		sent.pop();

		// Rows come as text; an address is not read for a guest, and nothing opens or renders for it.
		steps.length = 0;
		await assert.rejects(runGuestGenerate("generate_videos_from_csv", { fileUrl: "https://example.com/rows.csv" }), /fileUrl is not read here/);
		await assert.rejects(runGuestGenerate("generate_videos_from_csv", {}), /needs the rows as text in csv/);
		assert.deepEqual([...steps], []);
		await runGuestGenerate("generate_videos_from_csv", { csv: "HEADLINE\nHello", fileName: "x.csv" });
		assert.deepEqual(sent[1], { csv: "HEADLINE\nHello", pipelineId: pipeline.id });

		// A pipeline this browser does not hold is said before the editor is asked for anything.
		steps.length = 0;
		await assert.rejects(runGuestGenerate("generate_run", { pipelineId: "lpipe_nope" }), /No pipeline "lpipe_nope" is kept in this browser/);
		assert.deepEqual([...steps], []);

		// The editor cannot open it (a phone, the panel hidden): said plainly, and nothing renders.
		relay.setMcpRelayPipelineId(null);
		relay.setMcpPipelineSwitchHandler(() => false);
		await assert.rejects(runGuestGenerate("generate_run", {}, undefined, undefined, 300), /the editor could not open the pipeline "Rendered here" there[\s\S]*Nothing was rendered\./);
		assert.deepEqual([...steps], []);
	} finally {
		close();
		(page as unknown as EventTarget).removeEventListener("mcp-open-generate-tab", onShow);
		relay.setMcpPipelineSwitchHandler(null);
		relay.setMcpRelayPipelineId(null);
		relay.unregisterMcpRelayHandler("generate_run", handler);
		relay.unregisterMcpRelayHandler("generate_videos_from_csv", handler);
	}
});

test("none of it asked a server for anything", () => {
	assert.deepEqual(requests, []);
});
