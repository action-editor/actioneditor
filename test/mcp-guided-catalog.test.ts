/**
 * The guided catalog, the argument repair pass, and the tools/list payload
 * after the output-schema advertisement moved behind a flag.
 *
 *   pnpm exec tsx test/mcp-guided-catalog.test.ts
 */
import assert from "node:assert/strict";
import {
	GUIDED_MACRO_TOOL_NAMES,
	GUIDED_TOOL_NAMES,
} from "../lib/mcp/guided-names";
import { allowMcpTool, resolveCatalog } from "../lib/mcp/link-catalog";
import { extractMarkdownSection, listMarkdownSections } from "../lib/mcp/markdown-loader";
import { listResources, readResource } from "../lib/mcp/resources";
import { wantsImageEdit } from "../lib/mcp/image-provider-rule";
import { ALL_TOOLS, getTool, listToolDescriptors } from "../lib/mcp/registry";
import { CAPABILITY_RECIPES, guidedTools, recipeInCatalog } from "../lib/mcp/tools/guided";
import { GONE_OUT_MESSAGE } from "../lib/posting/receipts";
import { type McpToolContext, McpToolError } from "../lib/mcp/types";
import { describeCorrections, validateToolArgs } from "../lib/mcp/validate-args";

// --- catalog -----------------------------------------------------------------
{
	for (const name of GUIDED_TOOL_NAMES)
		assert.ok(getTool(name), `guided catalog names a real tool: ${name}`);
	const guided = listToolDescriptors({ catalog: "guided" });
	assert.ok(
		guided.length < 128,
		`guided catalog is ${guided.length} tools; the OpenAI API caps a request at 128`,
	);
	assert.equal(resolveCatalog("guided"), "guided");
	assert.equal(resolveCatalog("GUIDED "), "guided");
	assert.equal(resolveCatalog(null), "full");
	assert.equal(resolveCatalog("links"), "full", "the links-only catalog is gone");
	assert.ok(allowMcpTool("guided", "narrate"));
	assert.ok(!allowMcpTool("guided", "editor_add_object3d"));
	assert.ok(allowMcpTool("full", "narrate"), "macros are in the full catalog too");
	assert.ok(allowMcpTool("guided", "media_search"), "a guided connection can search its media");
	assert.ok(allowMcpTool("guided", "media_find_similar"));
	for (const name of GUIDED_MACRO_TOOL_NAMES)
		assert.ok(guidedTools.some((t) => t.name === name), `${name} is defined`);
}

// --- tools/list payload --------------------------------------------------------
{
	const a = JSON.stringify({ tools: listToolDescriptors() });
	const b = JSON.stringify({ tools: listToolDescriptors() });
	assert.equal(a, b, "tools/list is byte-stable (prompt caching depends on it)");
	assert.ok(
		!listToolDescriptors().some((t) => "outputSchema" in t),
		"outputSchema is not advertised unless MCP_ADVERTISE_OUTPUT_SCHEMA=1",
	);
	assert.ok(
		listToolDescriptors({ advertiseOutputSchema: true }).some((t) => "outputSchema" in t),
		"the override still advertises it",
	);
	// Where the bytes go, for the next diet.
	let desc = 0;
	let input = 0;
	for (const t of listToolDescriptors()) {
		desc += JSON.stringify(t.description).length;
		input += JSON.stringify(t.inputSchema).length;
	}
	console.log(
		`tools/list: ${(a.length / 1024).toFixed(0)}KB total, descriptions ${(desc / 1024).toFixed(0)}KB, input schemas ${(input / 1024).toFixed(0)}KB, ${listToolDescriptors().length} tools (guided: ${listToolDescriptors({ catalog: "guided" }).length})`,
	);
}

// --- skill resources -----------------------------------------------------------
{
	const listed = listResources().map((r) => r.uri);
	assert.ok(listed.includes("action-editor://skills/template-authoring"));
	for (const human of ["tool-reference", "chatgpt-setup", "local-ai-inventory", "pipeline-presets"])
		assert.ok(!listed.includes(`action-editor://skills/${human}`), `${human} is a human page, not an agent resource`);
	// Still readable by URI for a client that cached the pointer.
	assert.ok(readResource("action-editor://skills/tool-reference").contents[0].text!.length > 1000);

	const uri = "action-editor://skills/publish-workflow";
	const full = readResource(uri).contents[0].text!;
	const anchors = listMarkdownSections(full);
	assert.ok(anchors.length > 2, "the skill has sections");
	const section = readResource(`${uri}#${anchors[1]}`).contents[0].text!;
	assert.ok(section.length < full.length, "a #fragment read returns one section");
	assert.ok(/^#{2,3} /.test(section), "the section starts at its heading");
	const miss = readResource(`${uri}#no-such-heading-here`).contents[0].text!;
	assert.ok(miss.startsWith("<!-- no section"), "an unknown fragment lists the anchors and returns the doc");
	assert.equal(extractMarkdownSection("# T\n\n## A\nx\n\n### A1\ny\n\n## B\nz", "a"), "## A\nx\n\n### A1\ny");
}

// --- argument repair -----------------------------------------------------------
{
	const setProject = getTool("editor_set_project")!;
	const r = validateToolArgs(setProject, { op: "bindMergeField", mergeKey: "HEADLINE" } as Record<string, unknown>);
	assert.ok(r.ok, `mergeKey is repaired, not rejected: ${JSON.stringify(r)}`);
	if (r.ok) {
		assert.equal(r.args.key, "HEADLINE");
		assert.ok(!("mergeKey" in r.args));
		assert.ok(r.corrections.some((c) => c.kind === "renamed" && c.from === "mergeKey" && c.to === "key"));
		assert.match(describeCorrections(r.corrections) ?? "", /mergeKey.*key/);
	}

	const animate = getTool("editor_animate_scene")!;
	const q = validateToolArgs(animate, { image: "https://x/y.png", quality: "fast" });
	assert.ok(q.ok);
	if (q.ok) assert.equal(q.args.quality, "draft", "fast is the old name for draft");
	const q2 = validateToolArgs(animate, { image: "https://x/y.png", quality: "Standard" });
	assert.ok(q2.ok && q2.args.quality === "standard", "enum case is repaired");

	const addMedia = getTool("editor_add_media")!;
	const u = validateToolArgs(addMedia, { kind: "video", url: "https://x/v.mp4" } as Record<string, unknown>);
	assert.ok(u.ok && u.args.src === "https://x/v.mp4", "url → src on editor_add_media");

	const search = getTool("media_search");
	assert.ok(search, "media_search is registered");
	const sq = validateToolArgs(search, { query: "dog on the beach", sources: ["caption"] } as Record<string, unknown>);
	assert.ok(sq.ok && sq.args.q === "dog on the beach" && !("query" in sq.args), `query → q on media_search: ${JSON.stringify(sq)}`);

	const status = getTool("mcp_job_status")!;
	const c = validateToolArgs(status, { jobId: "j1", waitMs: "5000" });
	assert.ok(c.ok && c.args.waitMs === 5000, "numeric strings are coerced");

	const rejected = validateToolArgs(status, { wait: 10 });
	assert.ok(!rejected.ok, "a missing required field is rejected");
	if (!rejected.ok) {
		assert.deepEqual(rejected.missing, ["jobId"]);
		assert.equal(rejected.retry.tool, "mcp_job_status");
		assert.ok(rejected.problems.some((p) => /jobId is required/.test(p)));
	}

	const history = getTool("editor_history")!;
	const bad = validateToolArgs(history, { op: "undo-all" });
	assert.ok(!bad.ok, "an enum value with no near miss is rejected");
	if (!bad.ok) assert.ok(bad.problems.some((p) => /op must be one of/.test(p)), bad.problems.join(";"));

	const linkCreate = getTool("link_create")!;
	const roundTrip = validateToolArgs(linkCreate, { domainId: "d1", destinationUrl: "https://x.test/", visitTtl: null, webhooks: null, pageTheme: null } as Record<string, unknown>);
	assert.ok(roundTrip.ok, `nulls from a read link do not fail link_create: ${JSON.stringify(roundTrip)}`);
	if (roundTrip.ok) {
		assert.ok(!("visitTtl" in roundTrip.args), "a null for a non-nullable object is dropped");
		assert.equal(roundTrip.args.pageTheme, null, "a declared-nullable field keeps its null (it clears the theme)");
		assert.ok(roundTrip.corrections.some((c) => c.kind === "dropped" && c.key === "visitTtl"));
	}

	const object3d = getTool("editor_add_object3d")!;
	const w = validateToolArgs(object3d, { op: "take", waypoints: [{ x: 0, z: 0 }, { x: 1, z: 1 }] } as Record<string, unknown>);
	assert.ok(w.ok && "path" in w.args && !("waypoints" in w.args), `waypoints → path: ${JSON.stringify(w)}`);
	const wBad = validateToolArgs(object3d, { op: "take", waypoints: [[0, 0, 0]] } as Record<string, unknown>);
	assert.ok(!wBad.ok && "path" in wBad.retry.args, "a rejected call still carries the renamed key in retry.args");

	// A boolean flag of editor_generate_image: a near-miss key, a "mode" that
	// names it, and a string "true" all arrive as removeBackground: true.
	const gen = getTool("editor_generate_image");
	assert.ok(gen, "editor_generate_image is registered");
	const base = { prompt: "a watercolor painting of a street" };
	const caps = validateToolArgs(gen, { ...base, remove_Background: true } as Record<string, unknown>);
	assert.ok(caps.ok && caps.args.removeBackground === true && !("remove_Background" in caps.args), `remove_Background → removeBackground: ${JSON.stringify(caps)}`);
	const viaMode = validateToolArgs(gen, { ...base, mode: "removeBackground" } as Record<string, unknown>);
	assert.ok(viaMode.ok, `mode: "removeBackground" is repaired, not rejected: ${JSON.stringify(viaMode)}`);
	if (viaMode.ok) {
		assert.equal(viaMode.args.removeBackground, true);
		assert.ok(!("mode" in viaMode.args), "the mode it was read from is gone");
		assert.ok(viaMode.corrections.some((c) => c.kind === "renamed" && c.to === "removeBackground: true"));
		assert.match(describeCorrections(viaMode.corrections) ?? "", /"mode: removeBackground" was read as "removeBackground: true"/);
	}
	const viaModeCase = validateToolArgs(gen, { ...base, mode: "Remove-Background" } as Record<string, unknown>);
	assert.ok(viaModeCase.ok && viaModeCase.args.removeBackground === true && !("mode" in viaModeCase.args));
	const asString = validateToolArgs(gen, { ...base, removeBackground: "true" } as Record<string, unknown>);
	assert.ok(asString.ok && asString.args.removeBackground === true, "a string true is coerced");
	// An explicit flag wins over a mode, and other modes pass as sent.
	const both = validateToolArgs(gen, { ...base, removeBackground: false, mode: "removeBackground" } as Record<string, unknown>);
	assert.ok(both.ok && both.args.removeBackground === false && both.args.mode === "removeBackground");
	// The tool declares `model` (an AI account's model id): a mode is never read as one.
	const restyle = validateToolArgs(gen, { ...base, mode: "restyle" } as Record<string, unknown>);
	assert.ok(restyle.ok && restyle.args.mode === "restyle" && !("model" in restyle.args));
	// Restyle and initImage left this tool's schema with the in-tab engine. A
	// mode that names it, or a picture to start from, reaches the relay as
	// sent, where wantsImageEdit refuses it (no flag is left to read it as).
	const restyleMode = validateToolArgs(gen, { ...base, mode: "restyle" } as Record<string, unknown>);
	assert.ok(restyleMode.ok && restyleMode.args.mode === "restyle" && restyleMode.corrections.length === 0);
	assert.ok(restyleMode.ok && wantsImageEdit(restyleMode.args));
	const fromPicture = validateToolArgs(gen, { ...base, initImage: "m1" } as Record<string, unknown>);
	assert.ok(fromPicture.ok && fromPicture.args.initImage === "m1" && fromPicture.corrections.length === 0);
	assert.ok(fromPicture.ok && wantsImageEdit(fromPicture.args));
	assert.ok(!wantsImageEdit(base), "a prompt alone is not an edit");
	// A tool that declares mode keeps it, whatever it says.
	const declared = ALL_TOOLS.find((t) => {
		const p = t.inputSchema.properties as Record<string, { type?: unknown }> | undefined;
		return p && "mode" in p && Object.values(p).some((d) => d?.type === "boolean");
	});
	assert.ok(declared, "some tool declares mode beside a boolean");
	const flagEntry = Object.entries(declared.inputSchema.properties as Record<string, { type?: unknown }>).find(
		([, d]) => d?.type === "boolean",
	);
	assert.ok(flagEntry);
	const flag = flagEntry[0];
	const kept = validateToolArgs(declared, { mode: flag } as Record<string, unknown>);
	assert.ok(!(kept.ok ? kept.args : kept.retry.args)[flag], `${declared.name}: a declared mode is never read as ${flag}`);
}

// --- macro composition (fake invoke) ------------------------------------------
async function run(name: string, args: Record<string, unknown>, script: Record<string, unknown[] | ((a: Record<string, unknown>) => unknown)>) {
	const calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
	const ctx: McpToolContext = {
		userId: "u1",
		supabase: {} as McpToolContext["supabase"],
		catalog: "guided",
		async invoke(tool, a) {
			calls.push({ tool, args: a });
			const s = script[tool];
			if (typeof s === "function") return s(a);
			if (Array.isArray(s)) return s.length > 1 ? s.shift() : s[0];
			return { ok: true, tool };
		},
	};
	const tool = guidedTools.find((t) => t.name === name)!;
	const result = (await tool.handler!(args, ctx)) as Record<string, unknown>;
	return { calls, result };
}

async function main() {
	{
		const { calls, result } = await run("narrate", { script: "Hello there", preset: "tiktok-talking-head" }, {
			editor_add_voiceover: [{ status: "running", jobId: "job-1" }],
		});
		assert.equal(calls[0].tool, "editor_add_voiceover");
		assert.equal(calls[0].args.captions, true);
		assert.equal(calls[0].args.position, "bottom");
		assert.equal(calls[0].args.voiceId, "af_heart");
		const next = result.nextStep as { tool: string; args: { jobId: string } };
		assert.equal(next.tool, "check_status");
		assert.equal(next.args.jobId, "job-1");
	}

	{
		const { calls } = await run("add_captions", { clipId: "c1", language: "es" }, {});
		assert.equal(calls[0].tool, "editor_captions_from_audio");
		assert.deepEqual(calls[0].args, { clipId: "c1", language: "es" });
		const text = await run("add_captions", { text: "Buy now" }, {});
		assert.equal(text.calls[0].tool, "editor_add_captions");
		await assert.rejects(run("add_captions", {}, {}), /clipId.*text/);
	}

	{
		const { calls } = await run("talking_scene", { image: "https://x/face.png", script: "Hi" }, {
			editor_animate_scene: [{ status: "running", jobId: "wan-1" }],
		});
		assert.equal(calls[0].tool, "editor_animate_scene");
		assert.equal(calls[0].args.quality, "standard");
		assert.equal(calls[0].args.closeUp, true);
		assert.equal(calls[0].args.ratio, "9:16");
		// Room for the whole line: 2 seconds cut a two-sentence script off mid-word.
		assert.equal(calls[0].args.durationSec, 5);
	}

	{
		const { calls, result } = await run("publish", { queueItemIds: ["q1"], accountIds: ["acc1"] }, {
			queue_qc_render: [{ ok: true, issues: [] }],
			generate_social_meta: [{ ok: true, title: "t" }],
			queue_approve: [{ ok: true }],
		});
		assert.deepEqual(
			calls.map((c) => c.tool),
			["queue_qc_render", "generate_social_meta", "queue_approve"],
			"review: QC → copy → approve, and never auto-schedule",
		);
		assert.deepEqual(calls[2].args, { id: "q1", accountIds: ["acc1"] });
		assert.equal(result.ok, true);
		const next = result.nextStep as { askUser?: string; tool: string };
		assert.ok(next.askUser, "Leave in review asks the user when to post");
		assert.equal(next.tool, "queue_schedule");
	}

	{
		const { calls, result } = await run("publish", { queueItemIds: ["q1"] }, {
			queue_qc_render: [{ ok: false, issues: [{ kind: "nudity" }] }],
		});
		assert.deepEqual(calls.map((c) => c.tool), ["queue_qc_render"], "a QC failure stops the item");
		assert.equal(result.ok, false);
		assert.equal((result.items as Array<{ status: string }>)[0].status, "qc_failed");
	}

	{
		const { calls } = await run("publish", { queueItemIds: ["q1", "q2"], after: "auto", pipelineId: "p1", qc: false }, {});
		assert.deepEqual(
			calls.map((c) => c.tool),
			["generate_social_meta", "queue_approve", "generate_social_meta", "queue_approve", "queue_auto_schedule"],
		);
		await assert.rejects(run("publish", { queueItemIds: ["q1"], after: "auto" }, {}), /pipelineId/);
	}

	// Auto post is faster: the text written for q1 let it post, q2 has its time, q3 waits for one.
	{
		const approve = (a: Record<string, unknown>) => {
			if (a.id === "q1") throw new McpToolError(GONE_OUT_MESSAGE, 409);
			return { item: { id: a.id, status: a.id === "q2" ? "scheduled" : "approved" } };
		};
		const ids = ["q1", "q2", "q3"];
		const auto = await run("publish", { queueItemIds: ids, after: "auto", pipelineId: "p1", qc: false }, { queue_approve: approve });
		assert.deepEqual((auto.result.items as Array<{ status: string }>).map((i) => i.status), ["posted", "scheduled", "approved"]);
		assert.equal(auto.result.ok, true);
		assert.deepEqual(auto.calls.filter((c) => c.tool === "queue_auto_schedule").map((c) => c.args.ids), [["q3"]]);
		const now = await run("publish", { queueItemIds: ids, after: "now", qc: false }, { queue_approve: approve });
		assert.deepEqual(now.calls.filter((c) => c.tool === "queue_post_now").map((c) => c.args.id), ["q2", "q3"], "never the one that went out");
		const broken = () => {
			throw new McpToolError("The database is away", 500);
		};
		await assert.rejects(run("publish", { queueItemIds: ["q1"], qc: false }, { queue_approve: broken }), /database is away/);
	}

	{
		const { calls, result } = await run("publish", { queueItemIds: ["q1"] }, {
			queue_qc_render: [{ status: "running", jobId: "qc-1" }],
			mcp_job_status: [{ done: true, ok: true, result: { ok: true, verdict: { pass: true, issues: [] } } }],
			generate_social_meta: [{ ok: true }],
			queue_approve: [{ ok: true }],
		});
		assert.ok(calls.some((c) => c.tool === "mcp_job_status" && c.args.jobId === "qc-1"), "a running QC is polled");
		assert.equal((result.items as Array<{ status: string }>)[0].status, "approved");
	}

	{
		const { calls, result } = await run(
			"video_from_clips",
			{ pipelineId: "p1", provider: "HighLevel", fileId: "f1", maxClips: 2 },
			{
				clip_generate_ideas: [{ ok: true }],
				clip_list_ideas: [{ ideas: [{ title: "a" }, { title: "b" }, { title: "c" }] }],
				generate_videos_from_clips: [{ status: "running", jobId: "gen-1" }],
			},
		);
		assert.deepEqual(
			calls.map((c) => c.tool),
			["clip_generate_ideas", "clip_list_ideas", "clip_choose_ideas", "generate_videos_from_clips"],
		);
		assert.deepEqual(calls[2].args.indices, [0, 1]);
		assert.equal((result.nextStep as { tool: string }).tool, "check_status");
		assert.equal(result.chosen, 2);
	}

	{
		const { calls } = await run("undo", { steps: 2 }, {});
		assert.deepEqual(calls[0], { tool: "editor_history", args: { op: "undo", steps: 2 } });
	}

	{
		const { calls } = await run("check_status", { jobId: "j9" }, { mcp_job_status: [{ done: false, status: "running" }] });
		assert.equal(calls[0].args.waitMs, 55_000, "check_status long-polls by default");
	}

	// --- capabilities_find -------------------------------------------------------------
	{
		const find = guidedTools.find((t) => t.name === "capabilities_find")!;
		const ctx = { userId: "u", supabase: {} as McpToolContext["supabase"], catalog: "full" as const };
		const r = (await find.handler!({ query: "add narration to my video" }, ctx)) as {
			recipes: Array<{ chain: string[] }>;
			tools: Array<{ name: string }>;
			nextStep: { tool: string };
		};
		assert.ok(r.recipes[0].chain.includes("narrate"), JSON.stringify(r.recipes));
		assert.ok(r.tools.some((t) => t.name === "editor_add_voiceover" || t.name === "narrate"));
		const r2 = (await find.handler!({ query: "make the photo talk" }, ctx)) as { recipes: Array<{ chain: string[] }> };
		assert.ok(r2.recipes[0].chain.includes("talking_scene"));
		const r3 = (await find.handler!({ query: "motion tracking" }, ctx)) as { tools: Array<{ name: string; skill?: string }> };
		assert.ok(r3.tools.some((t) => t.name === "editor_track_motion"), r3.tools.map((t) => t.name).join(","));
		const r4 = (await find.handler?.({ query: "find the shot with a dog" }, ctx)) as {
			recipes: Array<{ chain: string[]; skill?: string }>;
			nextStep: { tool: string };
		};
		assert.equal(r4.recipes[0].chain[0], "media_search", JSON.stringify(r4.recipes));
		assert.equal(r4.recipes[0].skill, "action-editor://skills/media-search");
		assert.equal(r4.nextStep.tool, "media_search");
		// An agent with the bytes in hand gets the presigned PUT, in both catalogs,
		// not the page a person has to open in a browser.
		for (const catalog of ["full", "guided"] as const) {
			const up = (await find.handler?.({ query: "upload a local file" }, { ...ctx, catalog })) as {
				recipes: Array<{ chain: string[] }>;
				nextStep: { tool: string };
			};
			assert.equal(up.recipes[0].chain[0], "source_upload_url", JSON.stringify(up.recipes));
			assert.equal(up.nextStep.tool, "source_upload_url");
		}
		const fade = (await find.handler?.({ query: "fade in and fade out an image" }, ctx)) as {
			recipes: Array<{ chain: string[] }>;
		};
		assert.equal(fade.recipes[0].chain[0], "editor_set_transition", JSON.stringify(fade.recipes));
		const fadeGuided = (await find.handler?.({ query: "fade in an image" }, { ...ctx, catalog: "guided" })) as {
			recipes: Array<{ chain: string[] }>;
		};
		assert.ok(
			!fadeGuided.recipes.some((r) => r.chain.includes("editor_set_transition")),
			"a recipe never names a tool the catalog does not carry",
		);
		// The same rule over every recipe, not just the queries above. The upload
		// recipe named source_add_from_url, which the guided catalog did not carry.
		const toolNames = new Set(ALL_TOOLS.map((t) => t.name));
		for (const catalog of ["full", "guided"] as const) {
			for (const recipe of CAPABILITY_RECIPES) {
				if (!recipeInCatalog(recipe, catalog)) continue;
				for (const word of recipe.chain.flatMap((s) => s.split(/\s+/))) {
					if (!toolNames.has(word)) continue;
					assert.ok(
						allowMcpTool(catalog, word),
						`${catalog}: recipe "${recipe.label}" names ${word}, which that catalog does not carry`,
					);
				}
			}
		}
		// Asking for a file is not asking for videos in the review queue: the full
		// catalog exports, and only the guided one (no editor_export_video) falls
		// back to generate_run, saying where the file lands.
		const exp = (await find.handler?.({ query: "export it as an mp4 file" }, ctx)) as {
			recipes: Array<{ chain: string[] }>;
			nextStep: { tool: string; remaining?: string };
		};
		assert.equal(exp.recipes[0].chain[0], "editor_export_video", JSON.stringify(exp.recipes));
		assert.equal(exp.nextStep.tool, "editor_export_video");
		assert.ok(
			!exp.recipes.some((r) => r.chain.includes("generate_run")),
			"an export request is not pointed at generate_run in the full catalog",
		);
		const expGuided = (await find.handler?.({ query: "export it as an mp4 file" }, { ...ctx, catalog: "guided" })) as {
			recipes: Array<{ chain: string[]; label: string }>;
		};
		assert.deepEqual(expGuided.recipes[0].chain, ["editor_save_template", "generate_run", "check_status"]);
		assert.match(expGuided.recipes[0].label, /review queue; nothing posts/);
		const r5 = (await find.handler?.({ query: "search media" }, { ...ctx, catalog: "guided" })) as { tools: Array<{ name: string; skill?: string }> };
		const searchTool = r5.tools.find((t) => t.name === "media_search");
		assert.equal(searchTool?.skill, "action-editor://skills/media-search", JSON.stringify(r5.tools));
		const guidedOnly = (await find.handler!({ query: "object3d" }, { ...ctx, catalog: "guided" })) as { tools: Array<{ name: string }> };
		assert.ok(!guidedOnly.tools.some((t) => t.name === "editor_add_object3d"), "a guided connection is not pointed at tools it cannot call");
	}


	assert.ok(ALL_TOOLS.length > 300);
	console.log("mcp-guided-catalog: ok");
}

main().catch((err) => {
	console.error(err);
	process.exit(1);
});
