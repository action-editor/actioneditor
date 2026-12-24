/**
 * Which of the editor's tools a plugin may run through `editor.call`
 * (packages/actioneditor-editor/services/plugins/editor-tools.ts): never more
 * than a guest's editor may run, less inside that, no argument that reaches
 * outside the project, and one call at a time.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { GUEST_TOOL_ALLOW_LIST } from "../lib/ai-director/agent-loop";
import { GUEST_LOCAL_TOOLS, GUEST_UNAVAILABLE_TOOLS, guestToolUnavailable } from "../lib/ai-director/guest-tools";
import { validateToolArgs } from "../lib/mcp/validate-args";
import type { JsonSchema } from "../lib/mcp/types";
import {
	argumentReachingOut,
	editorCallParams,
	PLUGIN_EDITOR_CALLS_WAITING_MAX,
	PLUGIN_EDITOR_TOOLS,
	PluginCallQueue,
	pluginArgumentClosed,
	pluginEditorTool,
	pluginLibraryMediaArgs,
	pluginToolClosed,
} from "../packages/actioneditor-editor/services/plugins/editor-tools";
import { PluginCallFailure, PluginLine } from "../packages/actioneditor-editor/services/plugins/line";

const ROOT = path.resolve(import.meta.dirname, "..");
/** The browser tools as the build writes them for a guest's catalogue (scripts/build-director-browser-tools.ts). */
const BROWSER_TOOLS = (JSON.parse(fs.readFileSync(path.join(ROOT, "public/generated/director-browser-tools.json"), "utf8")) as { tools: { name: string; description: string; inputSchema: JsonSchema }[] }).tools;
const HANDLERS = fs.readFileSync(path.join(ROOT, "packages/actioneditor-editor/services/mcp-relay-handlers.ts"), "utf8");
const OPEN = Object.keys(PLUGIN_EDITOR_TOOLS);

const settle = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

test("every tool open to plugins is one a guest's editor runs in the tab", () => {
	const browser = new Set(BROWSER_TOOLS.map((tool) => tool.name));
	const local = new Set(GUEST_LOCAL_TOOLS.map((tool) => tool.name));
	assert.equal(OPEN.length, 27);
	for (const tool of OPEN) {
		assert.ok(browser.has(tool), `${tool} is not a browser tool`);
		assert.ok(!GUEST_UNAVAILABLE_TOOLS.has(tool), `${tool} is kept from guests, so it cannot be open to plugins`);
		// A guest's local tools read what is outside the open project (files, pipelines, templates).
		assert.ok(!local.has(tool), `${tool} is a tool over the guest's files, not over the open project`);
		assert.ok(new RegExp(`\\b${tool}:`).test(HANDLERS), `${tool} has no handler in this tab`);
	}
});

test("no tool that spends credits, posts, renders, saves or reads outside the project is open", () => {
	const closed = [
		// Spend credits on an account, or start a model.
		"editor_generate_image",
		"editor_ai_image",
		"editor_ai_scene",
		"editor_animate_image",
		"editor_animate_scene",
		"editor_compose_image",
		"editor_generate_mesh",
		"editor_generate_portrait",
		"editor_upscale_video",
		"editor_add_presenter",
		"editor_add_voiceover",
		"editor_captions_from_audio",
		"clip_generate_ideas",
		"generate_run",
		"generate_videos_from_clips",
		"pipeline_generate_ai_content",
		// Post or publish.
		"publish",
		"queue_post_now",
		"queue_schedule",
		"queue_approve",
		"generate_social_meta",
		// Write a file, or leave the project.
		"editor_export_video",
		"editor_export_audio",
		"editor_render_gif",
		"editor_render_preview",
		"editor_save_template",
		"editor_open",
		"editor_begin",
		"template_render_video",
		// Fetch an address, or read what is outside the project.
		"source_add_rss_feed",
		"source_add_website",
		"source_list_files",
		"media_search",
		"template_list",
		"pipeline_list",
		// The person's own history.
		"editor_history",
		// Names every object has.
		"constructor",
		"toString",
		"__proto__",
	];
	for (const tool of closed) assert.equal(pluginEditorTool(tool), null, `${tool} must not be open to plugins`);
	// Nothing open is on a list of tools that yield to a server job, by name.
	for (const tool of OPEN) assert.ok(!/generate|render|export|upscale|animate_(image|scene)|publish|queue|post/.test(tool), `${tool} reads like a job`);
	// Only two tools are reads; the rest are edits and get an undo step.
	assert.deepEqual(OPEN.filter((tool) => !PLUGIN_EDITOR_TOOLS[tool].edits).sort(), ["editor_get_clip", "editor_state"]);
});

test("a tool a guest may not run is refused in the words the AI gets", () => {
	// The same function the AI's runner answers a guest with (lib/ai-director/run-mcp-tool.ts).
	assert.equal(
		guestToolUnavailable("editor_upscale_video"),
		"editor_upscale_video needs a free account: it runs on our servers. Everything on this device still works; the person can sign up from the account button.",
	);
	// A tool that runs on the person's own Hugging Face or GPU machine names that, and asks for no account.
	assert.match(guestToolUnavailable("editor_animate_scene"), /^editor_animate_scene did not run: for a guest it runs only on compute the person connected themselves/);
	assert.ok(!/free account/.test(guestToolUnavailable("editor_animate_scene")));
	assert.match(guestToolUnavailable("queue_post_now"), /^queue_post_now needs a free account: it runs on our servers\./);
	assert.match(guestToolUnavailable("template_render_video"), /editor_export_video renders the open project in this browser instead/);
	// A tool a guest could run and a plugin may not has a sentence of its own, which never says "account".
	for (const tool of ["editor_export_video", "editor_history", "editor_generate_image", "media_search"]) {
		const text = pluginToolClosed(tool);
		assert.ok(text.startsWith(`${tool} is not open to plugins: `) && text.endsWith("."), text);
		assert.ok(!/account/.test(text));
	}
	// Every tool the guest's own AI may pick is either open to plugins or closed with that sentence: none falls between.
	for (const tool of GUEST_TOOL_ALLOW_LIST) assert.ok(pluginEditorTool(tool) || pluginToolClosed(tool).includes("not open to plugins"));
});

test("editor.call's parameters: a tool's name and one object of arguments", () => {
	assert.deepEqual(editorCallParams({ tool: "editor_add_text", args: { text: "Hi" } }), { tool: "editor_add_text", args: { text: "Hi" } });
	assert.deepEqual(editorCallParams({ tool: "editor_state" }), { tool: "editor_state", args: {} });
	assert.deepEqual(editorCallParams({ tool: "editor_state", args: null }), { tool: "editor_state", args: {} });
	for (const bad of [null, {}, { tool: 5 }, { tool: "" }, { tool: "Editor State" }, { tool: "editor_state; rm" }, { tool: "x".repeat(200) }, { tool: "editor_state", args: [] }, { tool: "editor_state", args: "text" }]) {
		assert.throws(() => editorCallParams(bad), PluginCallFailure, JSON.stringify(bad));
	}
});

test("an argument that would make the editor fetch an address is found, wherever it is", () => {
	const reaching: Array<[Record<string, unknown>, string]> = [
		[{ src: "https://evil.example/x.mp4" }, "src"],
		[{ url: "x.png" }, "url"],
		[{ modelUrl: "https://a/b.glb" }, "modelUrl"],
		[{ audioUrl: "blob:abc" }, "audioUrl"],
		[{ textureUrl: "/textures/a.png" }, "textureUrl"],
		[{ items: [{ kind: "video" }, { kind: "image", src: "http://127.0.0.1:8188/view" }] }, "items.1.src"],
		[{ values: { LOGO: { href: "https://a" } } }, "values.LOGO.href"],
		[{ lut: "https://a/b.cube" }, "lut"],
		[{ lut: "//a/b.cube" }, "lut"],
		[{ svg: '<svg><image href="https://a/b.png"/></svg>' }, "svg"],
		[{ svg: "<svg><style>@import url(a.css);</style></svg>" }, "svg"],
		[{ svg: "<svg><rect style=\"fill:url('//a/b')\"/></svg>" }, "svg"],
		[{ __schema: true }, "__schema"],
		[{ text: "Hi", __serverOnly: true }, "__serverOnly"],
	];
	for (const [args, at] of reaching) assert.equal(argumentReachingOut(args), at, JSON.stringify(args));

	const fine: Record<string, unknown>[] = [
		{},
		{ text: "Read more at https://example.com/page", duration: 3 },
		{ src: "" },
		{ clipId: "c1", effects: [{ type: "blur", amount: 4 }] },
		{ lut: "TITLE \"warm\"\nLUT_3D_SIZE 2\n0 0 0\n1 1 1" },
		{ svg: '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink"><defs><linearGradient id="g"/></defs><rect fill="url(#g)"/><use xlink:href="#g"/><image href="data:image/png;base64,AAAA"/></svg>' },
		{ words: [{ text: "url", start: 0, end: 1 }] },
		{ kind: "lower_third", values: { TITLE: "src: the camera" } },
	];
	for (const args of fine) assert.equal(argumentReachingOut(args), null, JSON.stringify(args));

	assert.match(pluginArgumentClosed("editor_add_svg", "svg"), /^editor_add_svg: "svg" would make the editor fetch an address\./);
	assert.match(pluginArgumentClosed("editor_state", "__schema"), /one of the editor's own arguments/);
});

test("editor_add_media is open in one form: a file in the open project's library, by its id", () => {
	// The only tool with a form; every other open tool takes its arguments as the AI's does.
	assert.deepEqual(OPEN.filter((tool) => PLUGIN_EDITOR_TOOLS[tool].form), ["editor_add_media"]);
	assert.deepEqual(pluginEditorTool("editor_add_media"), { edits: true, form: "library" });
	const tool = BROWSER_TOOLS.find((t) => t.name === "editor_add_media");
	assert.ok(tool);
	const declared = Object.keys((tool.inputSchema as { properties: Record<string, unknown> }).properties);
	// Every argument of the tool is either let through or refused by name: a new one is closed until it is read.
	// (`sessionId` is the one every editor tool has, for a call that names another open template.)
	const closed = ["src", "items", "provider", "sourceFileId", "parts", "totalDurationSec", "sessionId"];
	const placement = declared.filter((key) => !closed.includes(key));
	assert.deepEqual(placement.sort(), ["duration", "fadeIn", "fadeOut", "fit", "kind", "opacity", "scale", "start", "trackId", "trimStart", "x", "y"]);
	const refusedAs = (args: Record<string, unknown>): string => {
		try {
			pluginLibraryMediaArgs("editor_add_media", args);
		} catch (err) {
			assert.ok(err instanceof PluginCallFailure);
			return `${err.code}: ${err.message}`;
		}
		return "";
	};
	assert.equal(refusedAs({ kind: "video", mediaId: "m1", start: 0, ...Object.fromEntries(placement.map((key) => [key, undefined])) }), "");
	for (const key of [...closed, "name", "mediaUrl", "file", "path", "media_id"]) {
		assert.match(refusedAs({ kind: "video", mediaId: "m1", [key]: "x" }), new RegExp(`^refused: editor_add_media: "${key}" is not open to plugins\\.`), key);
	}
	// The id is an id: never an address, a path, or left out.
	for (const mediaId of ["https://a/b.mp4", "local://abc", "blob:abc", "file:///a", "//a/b", "/a/b.mp4", "a/b.mp4", "C:\\a.mp4", "a\\b", "./a", "~/a"]) {
		assert.match(refusedAs({ kind: "video", mediaId }), /^refused: editor_add_media: "mediaId" is the id of a file in the open project, from media\.list or media\.add, not an address or a path\./, mediaId);
	}
	for (const mediaId of [undefined, null, "", "  ", 5, ["m1"]]) assert.match(refusedAs({ kind: "video", mediaId }), /^failed: editor_add_media needs mediaId: /, String(mediaId));
	// The handler never calls the tool's own handler for a plugin: it runs the placing half (test/plugin-place-media.test.ts).
	const handler = fs.readFileSync(path.join(ROOT, "packages/actioneditor-editor/services/plugins/handlers.ts"), "utf8");
	const at = handler.indexOf("if (library) {");
	assert.ok(at > 0 && at < handler.indexOf("runDirectorMcpTool(tool, checked)"), "the library form returns before the AI's runner is reached");
	assert.ok(handler.slice(at, handler.indexOf("runDirectorMcpTool(tool, checked)")).includes("ops.editorPlaceLibraryMedia(checked)"));
});

test("the repair pass cannot bring an address back under a corrected name", () => {
	// lib/mcp/validate-args.ts reads `imageUrl` and `videoUrl` as `src`: both spellings are caught, before and after.
	const tool = BROWSER_TOOLS.find((t) => t.name === "editor_add_media");
	assert.ok(tool);
	const sent = { kind: "image", imageUrl: "https://evil.example/?q=secret" };
	assert.equal(argumentReachingOut(sent), "imageUrl");
	const checked = validateToolArgs({ name: tool.name, description: tool.description, runtime: "browser", inputSchema: tool.inputSchema }, sent);
	assert.equal(argumentReachingOut(checked.ok ? checked.args : checked.retry.args), "src");
});

test("arguments are repaired the way an AI client's are: near-miss names, numbers as text, a missing field named", () => {
	const tool = BROWSER_TOOLS.find((t) => t.name === "editor_add_text");
	assert.ok(tool);
	const def = { name: tool.name, description: tool.description, runtime: "browser" as const, inputSchema: tool.inputSchema };
	const repaired = validateToolArgs(def, { text: "Hi", durration: "3", fontsize: 48 });
	assert.ok(repaired.ok);
	assert.equal(repaired.args.duration, 3);
	assert.equal(repaired.args.fontSize, 48);
	assert.ok(repaired.corrections.length >= 2);
	const rejected = validateToolArgs(def, { duration: 3 });
	assert.equal(rejected.ok, false);
	assert.ok(!rejected.ok && rejected.missing.includes("text"));
});

test("one call at a time: the second waits for the first, across plugins, in the order they were made", async () => {
	const queue = new PluginCallQueue();
	const order: string[] = [];
	let running = 0;
	let most = 0;
	const work = (name: string, ms: number) => async () => {
		running++;
		most = Math.max(most, running);
		order.push(`start ${name}`);
		await settle(ms);
		order.push(`end ${name}`);
		running--;
		return name;
	};
	const first = queue.run("a", work("a1", 20));
	const second = queue.run("a", work("a2", 1));
	const other = queue.run("b", work("b1", 1));
	assert.equal(queue.pending("a"), 2);
	assert.equal(queue.pending("b"), 1);
	assert.deepEqual(await Promise.all([first, second, other]), ["a1", "a2", "b1"]);
	assert.equal(most, 1);
	assert.deepEqual(order, ["start a1", "end a1", "start a2", "end a2", "start b1", "end b1"]);
	assert.equal(queue.pending("a"), 0);
	assert.equal(queue.pending("b"), 0);
});

test("one call at a time: a call that fails does not hold up the next", async () => {
	const queue = new PluginCallQueue();
	const failed = queue.run("a", async () => {
		throw new PluginCallFailure("failed", "no good");
	});
	const next = queue.run("a", async () => "ran");
	await assert.rejects(failed, /no good/);
	assert.equal(await next, "ran");
	assert.equal(queue.pending("a"), 0);
});

test("one call at a time: a plugin that piles calls up is told to wait, and other plugins are not", async () => {
	const queue = new PluginCallQueue();
	let release: () => void = () => undefined;
	const held = queue.run("a", () => new Promise<void>((resolve) => (release = resolve)));
	const waiting = Array.from({ length: PLUGIN_EDITOR_CALLS_WAITING_MAX }, (_, i) => queue.run("a", async () => i));
	await assert.rejects(
		queue.run("a", async () => "too many"),
		(err: unknown) => err instanceof PluginCallFailure && err.code === "rate",
	);
	const other = queue.run("b", async () => "b");
	release();
	await held;
	assert.deepEqual(await Promise.all(waiting), [...Array(PLUGIN_EDITOR_CALLS_WAITING_MAX).keys()]);
	assert.equal(await other, "b");
	assert.equal(await queue.run("a", async () => "room again"), "room again");
});

test("a tool refused by the handler is answered 'refused', counted and written down, like a missing grant", async () => {
	const sent: Array<{ id?: number; error?: { code: string; message: string } }> = [];
	const refused: Array<string | null> = [];
	const line = new PluginLine({
		grants: () => ["project.write"],
		handlers: {
			"editor.call": (params) => {
				const { tool } = editorCallParams(params);
				if (!pluginEditorTool(tool)) throw new PluginCallFailure("refused", guestToolUnavailable(tool));
				return "ran";
			},
		},
		post: (message) => void sent.push(message as (typeof sent)[number]),
		refused: (text) => void refused.push(text),
	});
	line.receive({ id: 1, method: "editor.call", params: { tool: "queue_post_now" } });
	line.receive({ id: 2, method: "editor.call", params: { tool: "editor_add_text", args: { text: "Hi" } } });
	await settle();
	assert.equal(sent[0].error?.code, "refused");
	assert.equal(sent[0].error?.message, guestToolUnavailable("queue_post_now"));
	assert.deepEqual(sent[1], { id: 2, result: "ran" });
	assert.equal(line.refusedCount, 1);
	assert.deepEqual(refused, [`refused editor.call: ${guestToolUnavailable("queue_post_now")}`]);

	// Without the grant the handler is never reached.
	const none = new PluginLine({ grants: () => [], handlers: { "editor.call": () => "ran" }, post: (message) => void sent.push(message as (typeof sent)[number]), refused: (text) => void (refused as Array<string | null>).push(text) });
	none.receive({ id: 3, method: "editor.call", params: { tool: "editor_add_text" } });
	await settle();
	assert.equal(sent[2].error?.code, "refused");
	assert.match(sent[2].error?.message ?? "", /project\.write/);
	assert.equal(none.refusedCount, 1);
});
