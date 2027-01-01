/**
 * A chat message that refers to a plugin's or a tool server's tool is routed
 * to that tool:
 *
 * - the word matching itself (lib/desktop/plugin-tool-match.ts): what refers
 *   to a tool and what does not, and the traps of short generic names;
 * - the switches: a tool that is off, or no plugin tool at all, changes
 *   nothing;
 * - the router (lib/ai-director/director-runtime.ts) and the one-tool turn
 *   (lib/ai-director/agent-loop.ts): where a match goes, and that every other
 *   message goes where it went.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import { pluginToolOfferNow, toolAllowListNow } from "../lib/ai-director/agent-loop";
import { pluginOfferRoute } from "../lib/ai-director/director-runtime";
import { detectIntentHeuristic } from "../lib/ai-director/intent";
import { detectFindRequest, detectLookRequest } from "../lib/ai-director/look";
import { pluginToolName } from "../lib/desktop/plugin-manifest";
import { matchPluginTools, PLUGIN_TOOL_DESCRIBED_MAX, PLUGIN_TOOL_MATCH_MAX, type PluginToolRef } from "../lib/desktop/plugin-tool-match";
import { _resetPluginToolsForTests, type PluginTool, putPluginTool, setPluginToolsOff } from "../lib/desktop/plugin-tools";

const src = (file: string) => fs.readFileSync(file, "utf8");

function tool(pluginId: string, pluginName: string, name: string, description: string, kind?: "server"): PluginTool {
	return {
		pluginId,
		pluginName,
		tool: name,
		name: pluginToolName(pluginId, name),
		description,
		inputSchema: { type: "object", properties: {} },
		...(kind ? { kind, remoteName: name } : {}),
	};
}

const SAMPLE = "server.local-8787";
const DEEPWIKI = "server.mcp-deepwiki-com";
const COMFY = "com.example.comfy-image";

// The sample tool server's four tools, DeepWiki's three and the comfy-image sample's one, as the app registers them.
const ECHO = tool(SAMPLE, "Sample tools", "echo", "Say a piece of text back, unchanged. Use it to check that the tool server is reachable.", "server");
const ADD = tool(SAMPLE, "Sample tools", "add", "Add two numbers and return the sum.", "server");
const SECRET_NOTE = tool(SAMPLE, "Sample tools", "secret_note", "Read the note this server keeps for the holder of its key. It answers only when the app sent the key.", "server");
const WAIT = tool(SAMPLE, "Sample tools", "wait", "Answer after a number of seconds. For trying what the app does with a slow tool server.", "server");
const WIKI_STRUCTURE = tool(DEEPWIKI, "DeepWiki", "read_wiki_structure", "Get a list of documentation topics for a GitHub repository.", "server");
const WIKI_CONTENTS = tool(DEEPWIKI, "DeepWiki", "read_wiki_contents", "View documentation about a GitHub repository.", "server");
const ASK_QUESTION = tool(DEEPWIKI, "DeepWiki", "ask_question", "Ask any question about a GitHub repository and get an AI-powered, context-grounded response.", "server");
const GENERATE_IMAGE = tool(
	COMFY,
	"ComfyUI image",
	"generate_image",
	"Make a picture from a text description with ComfyUI on this computer, and add it to the open project's media. Takes up to a minute.",
);
const ALL = [ECHO, ADD, SECRET_NOTE, WAIT, WIKI_STRUCTURE, WIKI_CONTENTS, ASK_QUESTION, GENERATE_IMAGE];

const names = (message: string, tools: readonly PluginToolRef[] = ALL) => matchPluginTools(message, tools)?.names ?? null;

/** Messages that have nothing to do with a plugin: questions, and ordinary work in the editor. */
const ORDINARY = [
	"add a text clip that says hello",
	"what is a keyframe?",
	"make the video shorter",
	"how do I export?",
	"add 2 seconds of black at the start",
	"wait 2 seconds before the title appears",
	"generate an image of a red fox",
	"make a picture of a sunset and add it to the project",
	"ask a question about keyframes",
	"add a note to the timeline",
	"read the text on the screen",
	"echo the audio",
	"what tools do I have?",
	"add two numbers on screen: 4 and 5",
	"open the project on this computer",
	"how long does an export take, a minute?",
	"change the text description of the image",
	"make a 30 second slideshow about our pricing",
	"find the shot with the coffee cup",
	"where does she say free shipping",
	"post it to tiktok",
	"add captions",
	"make the title bigger and bold",
	"what does this button do?",
	"can you trim the first clip to 5 seconds",
];

test("the fixtures are the samples' own tools", () => {
	const server = src("desktop/examples/tool-server/server.mjs");
	for (const t of [ECHO, ADD, SECRET_NOTE, WAIT]) {
		assert.ok(server.includes(`name: "${t.tool}"`), t.tool);
		assert.ok(server.includes(t.description), t.tool);
	}
	const comfy = src("desktop/examples/comfy-image/main.js");
	assert.ok(comfy.includes(`"${GENERATE_IMAGE.tool}"`) && comfy.includes(GENERATE_IMAGE.description));
	assert.match(src("desktop/examples/comfy-image/plugin.json"), /"name": "ComfyUI image"/);
});

test("a message that names a tool server or a plugin is offered that owner's tools", () => {
	const deepwiki = [WIKI_STRUCTURE.name, WIKI_CONTENTS.name, ASK_QUESTION.name];
	assert.deepEqual(matchPluginTools("what does the deepwiki say about react hooks", ALL), { names: deepwiki, strength: "named" });
	// The tool whose own words are in the message comes first.
	assert.deepEqual(names("ask deepwiki how the scheduler works in facebook/react"), [ASK_QUESTION.name, WIKI_STRUCTURE.name, WIKI_CONTENTS.name]);
	assert.deepEqual(names("where does deepwiki say hooks are documented"), deepwiki);
	assert.deepEqual(names("What does DeepWiki's page say?"), deepwiki);
	assert.deepEqual(names("look it up on deep wiki"), deepwiki);
	// "comfy" is most of "ComfyUI".
	assert.deepEqual(matchPluginTools("make an image with comfy", ALL), { names: [GENERATE_IMAGE.name], strength: "named" });
	assert.deepEqual(names("use comfy to generate a picture of a red fox"), [GENERATE_IMAGE.name]);
	assert.deepEqual(names("Make a picture of a lighthouse with ComfyUI"), [GENERATE_IMAGE.name]);
	// A name of generic words is matched by all its words together.
	assert.deepEqual(names("use the sample tools to add 2 and 3"), [ADD.name, ECHO.name, SECRET_NOTE.name, WAIT.name]);
	// A server added without a name is listed by its host.
	const host = ALL.map((t) => (t.pluginId === DEEPWIKI ? { ...t, pluginName: "mcp.deepwiki.com" } : t));
	assert.deepEqual(names("what does deepwiki say about vite", host), deepwiki);
	// Names are matched as written, whatever the language around them.
	assert.deepEqual(names("¿qué dice deepwiki sobre los hooks de react?"), deepwiki);
	assert.deepEqual(names("用deepwiki查一下react"), deepwiki);
	assert.deepEqual(names("comfyで赤い狐の画像を作って"), [GENERATE_IMAGE.name]);
	const kanji = [...ALL, tool("com.example.zh", "图片生成", "draw", "按文字描述生成一张图片。")];
	assert.deepEqual(names("用图片生成做一张日落的图", kanji), [kanji.at(-1)?.name]);
});

test("a message that names a tool is offered that tool alone", () => {
	assert.deepEqual(matchPluginTools("run secret_note", ALL), { names: [SECRET_NOTE.name], strength: "named" });
	assert.deepEqual(names(`call ${ADD.name} with 2 and 3`), [ADD.name]);
	assert.deepEqual(names("read the wiki structure for vercel/next.js"), [WIKI_STRUCTURE.name]);
	assert.deepEqual(names("show me the wiki contents of facebook/react"), [WIKI_CONTENTS.name]);
	assert.deepEqual(names("what is in the secret note?"), [SECRET_NOTE.name]);
	assert.deepEqual(names("read my secret-note"), [SECRET_NOTE.name]);
	assert.deepEqual(names("Run SecretNote"), [SECRET_NOTE.name]);
	// A tool named beats its owner's other tools, and another owner that is also named.
	assert.deepEqual(names("use the sample tools to run secret_note"), [SECRET_NOTE.name]);
	assert.deepEqual(names("run secret_note, then ask deepwiki"), [SECRET_NOTE.name]);
	// A short name is a tool when it is called, or called a tool.
	assert.deepEqual(names("call the wait tool for 3 seconds"), [WAIT.name]);
	assert.deepEqual(names("run echo hello"), [ECHO.name]);
	assert.deepEqual(names("use the add tool on 2 and 3"), [ADD.name]);
	// A distinctive one-word name of five letters or more stands on its own.
	const geo = [...ALL, tool("com.example.geo", "Places", "geocode", "Turn a street address into a latitude and a longitude.")];
	assert.deepEqual(names("geocode 1600 Pennsylvania Avenue", geo), [geo.at(-1)?.name]);
	// The same tool name on two servers: both are offered, or the one whose server is named too.
	const twin = tool("server.other", "Other box", "secret_note", "Read another note kept on the other box.", "server");
	assert.deepEqual(names("run secret_note", [...ALL, twin]), [SECRET_NOTE.name, twin.name]);
});

test("a message that reads like a tool's description is matched as described, past a threshold", () => {
	assert.deepEqual(matchPluginTools("show me the github documentation topics for this repository", ALL), {
		names: [WIKI_STRUCTURE.name, WIKI_CONTENTS.name],
		strength: "described",
	});
	assert.deepEqual(matchPluginTools("which key holder does the server keep a note for?", ALL), { names: [SECRET_NOTE.name], strength: "described" });
	// Two shared words are not three.
	assert.equal(names("where is the github repository?"), null);
	assert.equal(names("put a note about the key on screen"), null);
	// Generic words never add up, however many there are.
	assert.equal(names("make a picture from a text and add it to the open project media"), null);
	// A long description needs more.
	const long = tool(
		"com.example.long",
		"Bookkeeper",
		"post_entry",
		"Record a ledger entry with debit, credit, currency, account, memo, vendor, invoice, period, branch, auditor, approval, receipt and voucher details.",
	);
	assert.equal(names("show the invoice memo for that vendor", [long]), null);
	assert.deepEqual(matchPluginTools("show the invoice memo and receipt for that vendor", [long]), { names: [long.name], strength: "described" });
	const many = Array.from({ length: 6 }, (_, i) => tool("com.example.many", "Zzz", `lookup_${i}`, "Find a github repository's documentation topics."));
	assert.equal(names("list github repository documentation topics", many)?.length, PLUGIN_TOOL_DESCRIBED_MAX);
});

test("ordinary questions and editing tasks refer to no plugin tool", () => {
	for (const message of ORDINARY) assert.equal(matchPluginTools(message, ALL), null, message);
	assert.equal(matchPluginTools("", ALL), null);
	assert.equal(matchPluginTools("   ", ALL), null);
	assert.equal(matchPluginTools("12 34", ALL), null);
	// The app's own note about a finished job is not a request, whatever it names.
	assert.equal(matchPluginTools(`BACKGROUND JOB ${SECRET_NOTE.name} finished: deepwiki`, ALL), null);
	assert.equal(matchPluginTools("ask deepwiki about react", []), null);
});

test("short generic names do not capture ordinary requests", () => {
	const tools = [
		tool("server.tools", "Tools", "add", "Add two numbers and return the sum.", "server"),
		tool("server.tools", "Tools", "list", "List the notes that are kept.", "server"),
		tool("server.tools", "Tools", "export", "Send the open file to the printer.", "server"),
		tool("server.tools", "Tools", "make_video", "Start a job on the render farm.", "server"),
		tool("com.example.plugin", "Sample plugin", "get", "Get the weather forecast for a city.", "server"),
		tool("com.example.pro", "Pro", "wait", "Hold the queue for a while.", "server"),
	];
	for (const message of [
		...ORDINARY,
		"add a text clip",
		"use the tools to add a title",
		"which tools can add text?",
		"list my clips",
		"export the video",
		"run the export",
		"make a video about cats",
		"make the video",
		"get the first clip",
		"is there a plugin for this?",
		"edit it like a pro",
		"wait, undo that",
		"add tooltips to the video",
	]) {
		assert.equal(matchPluginTools(message, tools), null, message);
	}
	// The same tools are still reachable: by the word "tool", by the full name, or by an owner's whole name.
	assert.deepEqual(names("use the add tool for 2 and 3", tools), [tools[0].name]);
	assert.deepEqual(names("run the export tool", tools), [tools[2].name]);
	assert.deepEqual(names("call make_video", tools), [tools[3].name]);
	assert.deepEqual(names(`run ${tools[1].name}`, tools), [tools[1].name]);
	assert.deepEqual(names("ask the sample plugin for the forecast", tools), [tools[4].name]);
	assert.deepEqual(names("call wait", tools), [tools[5].name]);
	// A name inside a longer word is not the name.
	assert.equal(names("open deepwikipedia", ALL), null);
	assert.equal(names("a comfortable chair", ALL), null);
	// One owner offers eight tools at most (what one server may add).
	const crowd = Array.from({ length: 12 }, (_, i) => tool("server.crowd", "Crowdbase", `extra_${i + 1}`, `Extra tool number ${i + 1}.`, "server"));
	assert.equal(names("ask crowdbase", crowd)?.length, PLUGIN_TOOL_MATCH_MAX);
});

test("only tools that are registered and switched on are matched", () => {
	_resetPluginToolsForTests();
	const fixedBefore = [...toolAllowListNow()];
	// No plugin tool: no message is matched, whatever it says.
	for (const message of ["ask deepwiki about react", "run secret_note", "make an image with comfy", ...ORDINARY]) {
		assert.equal(pluginToolOfferNow(message), null, message);
	}
	for (const t of ALL) putPluginTool(t);
	assert.deepEqual(pluginToolOfferNow("run secret_note"), { names: [SECRET_NOTE.name], strength: "named" });
	assert.deepEqual(pluginToolOfferNow("make an image with comfy")?.names, [GENERATE_IMAGE.name]);
	// With plugin tools on, ordinary messages are still not matched, and the list a model picks from is the old one plus the plugins' tools.
	for (const message of ORDINARY) assert.equal(pluginToolOfferNow(message), null, message);
	assert.deepEqual([...toolAllowListNow()], [...fixedBefore, ...ALL.map((t) => t.name)]);

	// A tool's switch: off, it is never matched; its owner's other tools still are.
	setPluginToolsOff([SECRET_NOTE.name, GENERATE_IMAGE.name]);
	assert.equal(pluginToolOfferNow("run secret_note"), null);
	assert.equal(pluginToolOfferNow("make an image with comfy"), null);
	assert.deepEqual(pluginToolOfferNow("use the sample tools to add 2 and 3")?.names, [ADD.name, ECHO.name, WAIT.name]);
	setPluginToolsOff(ALL.map((t) => t.name));
	for (const message of ["ask deepwiki about react", "use the sample tools to add 2 and 3", "read the wiki structure for vercel/next.js"]) {
		assert.equal(pluginToolOfferNow(message), null, message);
	}
	assert.deepEqual([...toolAllowListNow()], fixedBefore);
	setPluginToolsOff([]);
	assert.ok(pluginToolOfferNow("ask deepwiki about react"));
	_resetPluginToolsForTests();
	assert.equal(pluginToolOfferNow("ask deepwiki about react"), null);
});

test("the router sends a match to its tool and leaves every other message where it went", () => {
	_resetPluginToolsForTests();
	const routeOf = (message: string, draftOpen = false) => pluginOfferRoute(pluginToolOfferNow(message), draftOpen);
	/** Where the router's own rules send a message, before any model is asked. */
	const before = (message: string) => ({
		look: detectLookRequest(message, []) !== null,
		find: detectFindRequest(message, [])?.query ?? null,
		intent: detectIntentHeuristic(message)?.intent ?? null,
	});
	const was = ORDINARY.map(before);
	assert.equal(routeOf("what does the deepwiki say about react hooks"), null, "no plugin tool is on");
	for (const t of ALL) putPluginTool(t);
	try {
		// A tool or an owner that is named: its turn comes before the look, the find and the storyboard.
		for (const message of [
			"what does the deepwiki say about react hooks",
			"ask deepwiki how the scheduler works in facebook/react",
			"make an image with comfy",
			"use comfy to generate a picture of a red fox",
			"read the wiki structure for vercel/next.js",
			"run secret_note",
			"use the sample tools to add 2 and 3",
		]) {
			assert.equal(routeOf(message), "first", message);
			// A storyboard that is open keeps its follow-ups; the tool is offered once that flow passes.
			assert.equal(routeOf(message, true), "task", message);
		}
		// The first of these was sorted as a question and answered with no tool; the second was read as a search of the media.
		assert.equal(before("what does the deepwiki say about react hooks").intent, "question");
		assert.equal(before("where does deepwiki say hooks are documented").find, "hooks are documented");
		assert.equal(routeOf("where does deepwiki say hooks are documented"), "first");
		// A description-only match waits for the flows, then is a task.
		assert.equal(routeOf("show me the github documentation topics for this repository"), "task");
		// Ordinary messages: no route of this kind, and the router's own rules read them as they did.
		for (const message of ORDINARY) assert.equal(routeOf(message), null, message);
		assert.deepEqual(ORDINARY.map(before), was);
		assert.equal(before("what is a keyframe?").intent, "question");
		assert.equal(before("how do I export?").intent, "question");
		assert.equal(before("add a text clip that says hello").intent, "edit");
		assert.equal(before("find the shot with the coffee cup").find, "coffee cup");
		setPluginToolsOff(ALL.map((t) => t.name));
		assert.equal(routeOf("what does the deepwiki say about react hooks"), null, "every switch is off");
	} finally {
		_resetPluginToolsForTests();
	}
	assert.equal(pluginOfferRoute(null, false), null);
	assert.equal(pluginOfferRoute({ names: [], strength: "named" }, false), null);

	// The wiring: one match per message, asked before anything else; every other branch is as it was.
	const runtime = src("lib/ai-director/director-runtime.ts");
	const offerAt = runtime.indexOf("const offer = pluginToolOfferNow(request);");
	const firstAt = runtime.indexOf('if (offerRoute === "first" && (isBrowserDirectorChoice(await resolveDirectorModelChoice()) || (await directorDeckProfile()) !== "box")) {');
	const lookAt = runtime.indexOf("detectLookRequest(request, opts.files)");
	const storyboardAt = runtime.indexOf("await runStoryboardTurn({");
	const taskAt = runtime.indexOf("if (offerRoute) return offeredTurn();");
	const intentAt = runtime.indexOf("await detectIntent(");
	assert.ok(offerAt > 0 && firstAt > offerAt && lookAt > firstAt, "a named tool is routed before the look");
	assert.ok(taskAt > storyboardAt && intentAt > taskAt, "any match skips the question-or-task sort, after the flows");
	assert.equal((runtime.match(/pluginToolOfferNow\(/g) ?? []).length, 1);
	// Only a model in this browser takes it: the box's loop is reached as before.
	assert.ok(runtime.indexOf("const browserTurn = async (request: string, isAnswer = false): Promise<DirectorAgentTurn> => {\n\t\tif (offerRoute) return offeredTurn();") > 0);

	// The one-tool turn: a named match is the whole list the model picks from; a described one is a line above the old list.
	const loop = src("lib/ai-director/agent-loop.ts");
	assert.match(loop, /const named = opts\.offer\?\.strength === "named" && offered\.length > 0;\s*(?:\/\/[^\n]*\n\s*)?const allow = named \? offered : /);
	assert.match(loop, /prompt: named\s*\? `\$\{begin\}\$\{offeredToolsNote\(allow\)\}/);
	assert.match(loop, /\$\{offeredToolsNote\(allow\)\}TOOLS: \$\{allow\.join\(", "\)\}\\nPick the one tool/);
	assert.match(loop, /\$\{pluginToolsNote\(\)\}\$\{likely\}TOOLS: \$\{allow\.join\(", "\)\}\\n\$\{tab \? await artifactToolLines\(allow\) : ""\}\$\{NEW_VIDEO_RULE\}/);
	assert.match(loop, /schema: pickSchemaOf\(allow\),/);
	// With a video open, the plugins' tools stand with the others in what every question begins with.
	assert.match(loop, /const desk = videoOpen \? openVideoDesk\(all, pluginToolsNote\(\)\) : "";/);
	// A plugin tool's fields are read on this page: its name is in no request.
	assert.match(loop, /async function fetchToolInputSchema\(tool: string\)[^{]*\{\s*\/\/[^\n]*\n\s*if \(looksLikePluginTool\(tool\)\) \{/);
	// The matcher is word matching alone.
	const matcher = src("lib/desktop/plugin-tool-match.ts");
	assert.ok(!/^import /m.test(matcher) && !/\b(window\.|document\.|fetch\(|await |require\()/.test(matcher));
});
