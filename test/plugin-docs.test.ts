/**
 * The guide for plugin authors (docs/PLUGINS.md) against the code it
 * describes, so the two cannot drift apart: every call, permission, manifest
 * field, editor tool, sample and limit the code has must be in the guide, and
 * the numbers in its limits table must be the code's own.
 *
 * Also the copy of the types that goes to npm
 * (packages/plugin-sdk-types/v1.d.ts), which must be the file the app ships
 * (public/sdk/v1.d.ts), byte for byte.
 *
 * When this fails, change the guide (or copy the types again). Do not loosen
 * the check.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { PLUGIN_FILE_EXTENSIONS, PLUGIN_PACKAGE_LIMITS } from "../lib/desktop/node/plugin-package";
import { TOOL_SERVER_CLIENT_LIMITS } from "../lib/desktop/node/tool-server-client";
import { TOOL_SERVER_MAX_LISTED, TOOL_SERVER_RETRY_MS } from "../lib/desktop/node/tool-servers";
import { PLUGIN_BLOCK_REASON_MAX, PLUGIN_BLOCKLIST_EVERY_MS, PLUGIN_BLOCKLIST_MAX_BYTES, PLUGIN_BLOCKLIST_MAX_ENTRIES, PLUGIN_BLOCKLIST_PATH } from "../lib/desktop/plugin-blocklist";
import { PLUGIN_FETCH_LIMITS, PLUGIN_FETCH_METHODS } from "../lib/desktop/plugin-fetch";
import {
	PLUGIN_API_VERSIONS,
	PLUGIN_DESCRIPTION_MAX,
	PLUGIN_FIXED_PERMISSIONS,
	PLUGIN_ID_MAX,
	PLUGIN_MANIFEST_MAX_BYTES,
	PLUGIN_MAX_COMMANDS,
	PLUGIN_MAX_EXPORT_DESTINATIONS,
	PLUGIN_MAX_MCP_SERVERS,
	PLUGIN_MAX_PERMISSIONS,
	PLUGIN_MAX_SECRETS,
	PLUGIN_MAX_SEND_TO,
	PLUGIN_MAX_TOOLS,
	PLUGIN_MAX_TOOLS_TOTAL,
	PLUGIN_RESERVED_ID_PREFIXES,
	PLUGIN_RESERVED_PORTS,
	PLUGIN_TEXT_MAX,
	PLUGIN_TOOL_MAX_BYTES,
	PLUGIN_URL_MAX,
	parsePluginManifest,
} from "../lib/desktop/plugin-manifest";
import { PLUGIN_STORAGE_KEY_MAX, PLUGIN_STORAGE_MAX_BYTES, PLUGIN_STORAGE_MAX_KEYS } from "../lib/desktop/plugin-storage";
import { PLUGIN_TOOL_ARGS_MAX_BYTES, PLUGIN_TOOL_CALL_MS, PLUGIN_TOOL_MAX_FIELDS, PLUGIN_TOOL_OUTPUT_MAX } from "../lib/desktop/plugin-tools";
import { PLUGIN_CALL_LIMITS, PLUGIN_CALL_TABLE, PLUGIN_METHODS, pluginCallSpec } from "../packages/actioneditor-editor/services/plugins/call-table";
import { PLUGIN_EDITOR_CALLS_WAITING_MAX, PLUGIN_EDITOR_TOOLS, PLUGIN_LIBRARY_MEDIA_ARGS } from "../packages/actioneditor-editor/services/plugins/editor-tools";
import { PLUGIN_LLM_LIMITS } from "../packages/actioneditor-editor/services/plugins/handlers-ai";
import { PLUGIN_MEDIA_ADD_MAX_BYTES, PLUGIN_MEDIA_HANDLES_MAX, PLUGIN_MEDIA_TYPES } from "../packages/actioneditor-editor/services/plugins/media";
import { PLUGIN_EXPORT_SEND_MS } from "../packages/actioneditor-editor/services/plugins/network";
import { PLUGIN_COMMANDS_MAX, PLUGIN_HEALTH, PLUGIN_TOAST_MAX } from "../packages/actioneditor-editor/services/plugins/rules";
import { PLUGIN_LOG_LINE_MAX, PLUGIN_LOG_MAX_LINES } from "../packages/actioneditor-editor/services/plugins/status";

const ROOT = path.resolve(import.meta.dirname, "..");
const DOC_PATH = "docs/PLUGINS.md";
const DOC = fs.readFileSync(path.join(ROOT, DOC_PATH), "utf8");

const MB = 1024 * 1024;
const GB = 1024 * MB;

/** 2000 as the guide writes it: "2,000". */
const n = (value: number): string => value.toLocaleString("en-US");

/** The text of one numbered section, from its "## N." heading to the next. */
function section(number: number): string {
	const start = DOC.search(new RegExp(`^## ${number}\\. `, "m"));
	assert.ok(start >= 0, `${DOC_PATH} has no section "## ${number}."`);
	const rest = DOC.slice(start + 4);
	const end = rest.search(/^## \d+\. /m);
	return end < 0 ? DOC.slice(start) : DOC.slice(start, start + 4 + end);
}

/** Whether the guide names something as code: `name`. */
function inCode(text: string, name: string): boolean {
	return text.includes(`\`${name}\``);
}

function missing(what: string, names: readonly string[], hint: string): void {
	assert.deepEqual(names, [], `${DOC_PATH} does not mention ${what}: ${names.join(", ")}. ${hint}`);
}

// ---------------------------------------------------------------- the calls

test("every method in the call table has an entry in the guide", () => {
	// The table's `ui.toast` is the SDK's `actionEditor.ui.toast(…)`; `info`, `log` and `fetch` sit on `actionEditor` itself.
	const calls = section(4);
	const absent = PLUGIN_METHODS.filter((method) => !calls.includes(`#### \`actionEditor.${method}(`));
	missing(
		"these calls",
		absent.map((method) => `actionEditor.${method}(…)`),
		'Add a "#### `actionEditor.<method>(…)`" heading for each in section 4, with its permission, what it returns, its limits and an example.',
	);
});

test("each call is filed under the permission the call table gives it", () => {
	const calls = section(4);
	const headings = [...calls.matchAll(/^### (.+)$/gm)].map((match) => ({ at: match.index ?? 0, title: match[1] }));
	for (const method of PLUGIN_METHODS) {
		const at = calls.indexOf(`#### \`actionEditor.${method}(`);
		if (at < 0) continue; // The test above says so.
		const under = headings.filter((heading) => heading.at < at).pop();
		const { permission } = pluginCallSpec(method);
		const expected =
			permission === null ? "No permission needed" : permission === "network" ? "`network:` permissions" : permission === "account" ? "`account.*` permissions" : `\`${permission}\``;
		assert.equal(under?.title, expected, `${DOC_PATH}: actionEditor.${method} is under "### ${under?.title}", and the call table says it needs ${permission ?? "no permission"}.`);
	}
});

test("a call's own time limit is the one the guide gives", () => {
	const calls = section(4);
	const entry = (method: string): string => {
		const start = calls.indexOf(`#### \`actionEditor.${method}(`);
		assert.ok(start >= 0, `no entry for ${method}`);
		const end = calls.indexOf("\n#### ", start + 5);
		return calls.slice(start, end < 0 ? undefined : end);
	};
	assert.ok(entry("editor.call").includes(`${PLUGIN_CALL_TABLE["editor.call"].timeoutMs / 1000} seconds`), "editor.call's time limit");
	assert.ok(entry("secrets.ask").includes(`${PLUGIN_CALL_TABLE["secrets.ask"].timeoutMs / 60_000} minutes`), "secrets.ask's time limit");
	assert.ok(entry("exports.onSend").includes(`${PLUGIN_EXPORT_SEND_MS / 60_000} minutes`), "exports.onSend's time limit");
	assert.ok(entry("tools.register").includes(`${PLUGIN_TOOL_CALL_MS / 1000} seconds`), "a tool's time limit");
	assert.ok(entry("llm.chat").includes(`${PLUGIN_LLM_LIMITS.timeoutMs / 1000} seconds`), "llm.chat's time limit");
	assert.ok(entry("ui.toast").includes(`${PLUGIN_TOAST_MAX} characters`), "a toast's length");
	assert.ok(entry("media.open").includes(`${PLUGIN_MEDIA_HANDLES_MAX} newest handles`), "handles kept");
	for (const method of PLUGIN_FETCH_METHODS) assert.ok(entry("fetch").includes(method), `fetch's entry does not list the method ${method}`);
	missing(
		"these file endings for media.add",
		Object.keys(PLUGIN_MEDIA_TYPES).filter((ending) => !new RegExp(`\\b${ending}\\b`).test(entry("media.add"))),
		"List every ending media.add takes.",
	);
});

// ---------------------------------------------------------------- permissions

test("every permission the manifest validator knows is in the guide", () => {
	const manifest = section(3);
	missing(
		"these permissions",
		PLUGIN_FIXED_PERMISSIONS.filter((permission) => !inCode(manifest, permission)),
		"Add a row for each to the permissions table in section 3.",
	);
	// The three `network:` forms take a parameter, so the validator has no list of them: each is shown to be accepted, and must be in the guide.
	const forms: [string, string][] = [
		["network:<host>", "network:hooks.example.com"],
		["network:local:<port>", "network:local:8188"],
		["network:lan:<address>:<port>", "network:lan:192.168.1.20:8188"],
	];
	for (const [form, example] of forms) {
		const parsed = parsePluginManifest({ id: CODE_PLUGIN.id, name: "Probe", version: "1.0.0", apiVersion: CODE_PLUGIN.apiVersion, author: "Example Co", main: "index.html", permissions: [example] });
		assert.ok(parsed.ok, `the validator no longer accepts ${example}`);
		assert.ok(inCode(manifest, form), `${DOC_PATH} section 3 does not explain \`${form}\`.`);
		assert.ok(inCode(manifest, example), `${DOC_PATH} section 3 has no example of ${form} (\`${example}\`).`);
	}
	for (const port of PLUGIN_RESERVED_PORTS) assert.ok(manifest.includes(String(port)), `${DOC_PATH} section 3 does not name the app's own port ${port}.`);
	for (const prefix of PLUGIN_RESERVED_ID_PREFIXES) assert.ok(inCode(manifest, prefix), `${DOC_PATH} section 3 does not name the reserved id prefix ${prefix}`);
});

// ---------------------------------------------------------------- manifest fields

/** A plugin with code that uses every field such a manifest may have. */
const CODE_PLUGIN = {
	id: "com.example.every-field",
	name: "Every field",
	version: "1.0.0",
	apiVersion: PLUGIN_API_VERSIONS[PLUGIN_API_VERSIONS.length - 1],
	author: "Example Co",
	description: "Uses every field.",
	icon: "icon.png",
	main: "index.html",
	permissions: ["export.receive", "ui.panel", "ui.builtins", "secrets", "network:hooks.example.com", "clips.kinds", "editor.presets", "ai.backend"],
	secrets: [{ name: "token", label: "Token", sendTo: ["hooks.example.com"] }],
	contributes: {
		exportDestinations: [{ id: "webhook", label: "Send to my webhook" }],
		commands: [{ id: "show", label: "Show" }],
		panel: { label: "Panel", replaces: "panel.history" },
		hides: ["rail.training", "settings.shortcuts"],
		clipKinds: [
			{
				id: "meter",
				label: "Meter",
				version: 2,
				fields: [
					{ key: "seconds", type: "number", label: "Seconds", default: 5, min: 1, max: 60, step: 1, unit: "s" },
					{ key: "title", type: "text", label: "Title", default: "", maxLength: 40 },
					{ key: "fill", type: "color", label: "Fill", default: "#ff8800", allowNone: true },
					{ key: "shape", type: "choice", label: "Shape", default: "bar", options: [{ value: "bar", label: "Bar" }, { value: "ring", label: "Ring" }] },
					{ key: "glow", type: "boolean", label: "Glow", default: false },
				],
				defaultDuration: 5,
				defaultScale: { x: 0.5, y: 0.1 },
			},
		],
		captionStyles: [{ name: "neon", label: "Neon", style: { fontFamily: "Inter", color: "#39ff14" } }],
		presets: { filterLooks: [{ id: "warm", name: "Warm", category: "cinematic", effects: [{ type: "brightness", params: { value: 0.1 } }] }] },
		fonts: [{ family: "Example Sans", src: "https://fonts.example.com/example-sans.woff2" }],
		streamDestinations: [
			{
				name: "studio",
				label: "Studio server",
				ingest: { url: "rtmps://live.example.com:443/app", protocol: "rtmps", requiresTls: true },
				keyHelp: { label: "Stream key", whereToFindUrl: "https://example.com/live/key", placeholder: "sk_…" },
				limits: { maxBitrateKbps: 6000, maxResolution: "1920x1080", keyframeSeconds: 2 },
			},
		],
		textAnimations: [{ name: "rise", label: "Rise", spec: { in: { tracks: { opacity: [{ at: 0, value: 0 }, { at: 1, value: 1 }] } } } }],
		captionAnimations: [{ name: "glow", label: "Glow", spec: { states: { active: { scale: 1.2 } } } }],
		transitions: [{ name: "swipe", label: "Swipe", spec: { layers: [{ source: "outgoing" }, { source: "incoming", x: [[0, 1], [1, 0]] }] } }],
		llmBackends: [{ name: "main", label: "Example Brain", models: [{ id: "fast-1", label: "Fast", contextTokens: 32000 }] }],
	},
};

/** A tool server: the one kind of manifest that has `mcpServers`, and so no `main`. */
const TOOL_SERVER = {
	id: "com.example.tool-server",
	name: "Tools",
	version: "1.0.0",
	apiVersion: CODE_PLUGIN.apiVersion,
	author: "Example Co",
	permissions: ["network:mcp.example.com", "director.tools", "secrets"],
	secrets: [{ name: "key", label: "Key", sendTo: ["mcp.example.com"] }],
	contributes: { mcpServers: [{ url: "https://mcp.example.com/mcp", secret: "key" }] },
};

/**
 * The field lists the validator checks against, read from its source: it
 * keeps them inside `onlyFields(value, [ … ], where)` and exports none.
 * `where` says which object the list is for.
 */
function validatorFieldLists(): Map<string, string[]> {
	const source = fs.readFileSync(path.join(ROOT, "lib/desktop/plugin-manifest.ts"), "utf8");
	const lists = new Map<string, string[]>();
	for (const match of source.matchAll(/\bonlyFields\(\s*[\w.]+,\s*\[([^\]]*)\],\s*(`[^`]*`|"[^"]*"|'[^']*')\s*,?\s*\)/g)) {
		const fields = [...match[1].matchAll(/"([^"]+)"/g)].map((field) => field[1]);
		lists.set(match[2].slice(1, -1), fields);
	}
	return lists;
}

/** Which object each of the validator's lists is for, by the words it refuses with. */
const WHERE = {
	top: "plugin.json",
	secret: "A secret",
	contributes: '"contributes"',
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the validator's source text, as written there
	labelled: "An entry of ${what}",
	panel: "The panel",
	server: "A tool server",
	clipKind: "A clip kind",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the validator's source text, as written there
	setting: "The setting ${at}",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the validator's source text, as written there
	choice: "A choice of ${at}",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the validator's source text, as written there
	scale: "The defaultScale of ${where}",
	captionStyle: "A caption look",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the validator's source text, as written there
	described: "A described entry of ${what}",
	font: "A font",
	destination: "A stream destination",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the validator's source text, as written there
	ingest: "The ingest of ${at}",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the validator's source text, as written there
	keyHelp: "The keyHelp of ${at}",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the validator's source text, as written there
	limits: "The limits of ${at}",
	llmBackend: "An AI backend",
	// biome-ignore lint/suspicious/noTemplateCurlyInString: the validator's source text, as written there
	llmModel: "A model of ${where}",
} as const;

/** The list each kind under `contributes` is checked against. A kind that is not here fails the test until it is described. */
const CONTRIBUTES_KIND: Record<string, keyof typeof WHERE | null> = {
	exportDestinations: "labelled",
	commands: "labelled",
	panel: "panel",
	mcpServers: "server",
	clipKinds: "clipKind",
	// A list of plain part ids, not of objects: it has no fields of its own.
	hides: null,
	captionStyles: "captionStyle",
	// Lists of presets by family: the families and a preset's fields are the pack's own (lib/presets/pack.ts).
	presets: null,
	fonts: "font",
	streamDestinations: "destination",
	textAnimations: "described",
	captionAnimations: "described",
	transitions: "described",
	llmBackends: "llmBackend",
};

test("the validator's field lists are where this test expects them", () => {
	const lists = validatorFieldLists();
	assert.deepEqual(
		[...lists.keys()].sort(),
		Object.values(WHERE).sort(),
		"lib/desktop/plugin-manifest.ts checks an object's fields somewhere this test does not know. Describe the new object in docs/PLUGINS.md section 3 and add it to WHERE here.",
	);
	const source = fs.readFileSync(path.join(ROOT, "lib/desktop/plugin-manifest.ts"), "utf8");
	assert.equal(source.match(/\bonlyFields\(/g)?.length, Object.keys(WHERE).length + 1, "every onlyFields(…) call in the validator must be read by this test (one more is the function itself)");
});

test("every manifest field the validator accepts is in the guide", () => {
	const lists = validatorFieldLists();
	const manifest = section(3);
	const fields = (where: keyof typeof WHERE): string[] => lists.get(WHERE[where]) ?? [];

	missing(
		"these top-level fields",
		fields("top").filter((field) => !manifest.includes(`| \`${field}\` |`)),
		'Add a row "| `field` | …" for each to the top-level table in section 3.',
	);
	missing(
		"these fields of a secret",
		fields("secret").map((field) => `secrets[].${field}`).filter((name) => !inCode(manifest, name)),
		"Add a row for each to the secrets table in section 3.",
	);
	const kinds = fields("contributes");
	missing(
		"these kinds under contributes",
		kinds.map((kind) => `contributes.${kind}`).filter((name) => !inCode(manifest, name)),
		"Add a row for each to the contributes table in section 3.",
	);
	for (const kind of kinds) {
		const where = CONTRIBUTES_KIND[kind];
		assert.ok(where !== undefined, `The validator accepts contributes.${kind}, which this test does not know. Describe it in ${DOC_PATH} section 3 and add it to CONTRIBUTES_KIND here.`);
		if (where === null) continue;
		const sample = ({ ...CODE_PLUGIN.contributes, ...TOOL_SERVER.contributes } as Record<string, unknown>)[kind];
		const prefix = Array.isArray(sample) ? `contributes.${kind}[].` : `contributes.${kind}.`;
		missing(
			`these fields of contributes.${kind}`,
			fields(where).map((field) => prefix + field).filter((name) => !inCode(manifest, name)),
			"Add a row for each to the fields table under contributes in section 3.",
		);
	}
	// A clip kind's settings, their choices and its default box.
	for (const [where, prefix] of [
		["setting", "contributes.clipKinds[].fields[]."],
		["choice", "contributes.clipKinds[].fields[].options[]."],
		["scale", "contributes.clipKinds[].defaultScale."],
	] as const) {
		missing(`these fields of ${prefix.slice(0, -1)}`, fields(where).map((field) => prefix + field).filter((name) => !inCode(manifest, name)), "Add a row for each to the fields table under contributes in section 3.");
	}
	// A stream destination's three objects.
	for (const [where, prefix] of [
		["ingest", "contributes.streamDestinations[].ingest."],
		["keyHelp", "contributes.streamDestinations[].keyHelp."],
		["limits", "contributes.streamDestinations[].limits."],
	] as const) {
		missing(`these fields of ${prefix.slice(0, -1)}`, fields(where).map((field) => prefix + field).filter((name) => !inCode(manifest, name)), "Add a row for each to the fields table under contributes in section 3.");
	}
	// A model of an AI backend.
	missing(
		"these fields of contributes.llmBackends[].models[]",
		fields("llmModel").map((field) => `contributes.llmBackends[].models[].${field}`).filter((name) => !inCode(manifest, name)),
		"Add a row for each to the fields table under contributes in section 3.",
	);
});

test("the field lists are the validator's real behaviour: each field is accepted, an unknown one beside it is refused", () => {
	const lists = validatorFieldLists();
	const fields = (where: keyof typeof WHERE): string[] => lists.get(WHERE[where]) ?? [];
	const accepts = (json: unknown) => parsePluginManifest(json);
	const refusesUnknown = (json: unknown, what: string) => {
		const parsed = accepts(json);
		assert.ok(!parsed.ok && /does not know/.test(parsed.error), `an unknown field in ${what} should be refused: ${JSON.stringify(parsed).slice(0, 200)}`);
	};

	// Both samples pass, and between them they use every field of every list.
	const code = accepts(CODE_PLUGIN);
	const server = accepts(TOOL_SERVER);
	assert.ok(code.ok, code.ok ? "" : code.error);
	assert.ok(server.ok, server.ok ? "" : server.error);
	const used = (sample: Record<string, unknown>, other: Record<string, unknown>, list: string[], what: string) => {
		for (const field of list) assert.ok(field in sample || field in other, `the samples in this test do not use ${what} "${field}", so it is not shown to be accepted`);
	};
	used(CODE_PLUGIN, TOOL_SERVER, fields("top"), "the top-level field");
	used(CODE_PLUGIN.secrets[0], {}, fields("secret"), "the secret field");
	used(CODE_PLUGIN.contributes, TOOL_SERVER.contributes, fields("contributes"), "the contributes kind");
	used(CODE_PLUGIN.contributes.commands[0], {}, fields("labelled"), "the command field");
	used(CODE_PLUGIN.contributes.exportDestinations[0], {}, fields("labelled"), "the export destination field");
	used(CODE_PLUGIN.contributes.panel, {}, fields("panel"), "the panel field");
	used(TOOL_SERVER.contributes.mcpServers[0], {}, fields("server"), "the tool server field");
	const kind = CODE_PLUGIN.contributes.clipKinds[0];
	used(kind, {}, fields("clipKind"), "the clip kind field");
	used(Object.assign({}, ...kind.fields), {}, fields("setting"), "the clip kind setting field");
	used(kind.fields[3].options?.[0] ?? {}, {}, fields("choice"), "the choice field");
	used(kind.defaultScale, {}, fields("scale"), "the default scale field");
	used(CODE_PLUGIN.contributes.captionStyles[0], {}, fields("captionStyle"), "the caption look field");
	used(CODE_PLUGIN.contributes.fonts[0], {}, fields("font"), "the font field");
	for (const list of [CODE_PLUGIN.contributes.textAnimations, CODE_PLUGIN.contributes.captionAnimations, CODE_PLUGIN.contributes.transitions]) used(list[0], {}, fields("described"), "the animation or transition field");
	const destination = CODE_PLUGIN.contributes.streamDestinations[0];
	used(destination, {}, fields("destination"), "the stream destination field");
	used(destination.ingest, {}, fields("ingest"), "the stream destination's ingest field");
	used(destination.keyHelp, {}, fields("keyHelp"), "the stream destination's keyHelp field");
	used(destination.limits, {}, fields("limits"), "the stream destination's limits field");
	const llmBackend = CODE_PLUGIN.contributes.llmBackends[0];
	used(llmBackend, {}, fields("llmBackend"), "the AI backend field");
	used(llmBackend.models[0], {}, fields("llmModel"), "the AI backend's model field");
	// What comes out still has every optional field that went in.
	if (code.ok) {
		assert.equal(code.manifest.description, CODE_PLUGIN.description);
		assert.equal(code.manifest.icon, CODE_PLUGIN.icon);
		assert.equal(code.manifest.main, CODE_PLUGIN.main);
		assert.deepEqual(code.manifest.secrets, CODE_PLUGIN.secrets);
		assert.deepEqual(code.manifest.contributes, CODE_PLUGIN.contributes);
	}
	if (server.ok) assert.deepEqual(server.manifest.contributes, TOOL_SERVER.contributes);

	// And a field that is not in a list is refused, at every level the guide says so.
	refusesUnknown({ ...CODE_PLUGIN, zzUnknown: 1 }, "plugin.json");
	refusesUnknown({ ...CODE_PLUGIN, secrets: [{ ...CODE_PLUGIN.secrets[0], zzUnknown: 1 }] }, "a secret");
	refusesUnknown({ ...CODE_PLUGIN, contributes: { ...CODE_PLUGIN.contributes, zzUnknown: [] } }, "contributes");
	refusesUnknown({ ...CODE_PLUGIN, contributes: { ...CODE_PLUGIN.contributes, commands: [{ id: "show", label: "Show", zzUnknown: 1 }] } }, "a command");
	refusesUnknown({ ...CODE_PLUGIN, contributes: { ...CODE_PLUGIN.contributes, exportDestinations: [{ id: "webhook", label: "Send", zzUnknown: 1 }] } }, "an export destination");
	refusesUnknown({ ...CODE_PLUGIN, contributes: { ...CODE_PLUGIN.contributes, panel: { label: "Panel", zzUnknown: 1 } } }, "the panel");
	refusesUnknown({ ...TOOL_SERVER, contributes: { mcpServers: [{ ...TOOL_SERVER.contributes.mcpServers[0], zzUnknown: 1 }] } }, "a tool server");
	const withKind = (change: Record<string, unknown>) => ({ ...CODE_PLUGIN, contributes: { ...CODE_PLUGIN.contributes, clipKinds: [{ ...kind, ...change }] } });
	refusesUnknown(withKind({ zzUnknown: 1 }), "a clip kind");
	refusesUnknown(withKind({ fields: [{ ...kind.fields[0], zzUnknown: 1 }] }), "a clip kind's setting");
	refusesUnknown(withKind({ fields: [{ ...kind.fields[3], options: [{ value: "bar", label: "Bar", zzUnknown: 1 }] }] }), "a setting's choice");
	refusesUnknown(withKind({ defaultScale: { x: 0.5, y: 0.5, zzUnknown: 1 } }), "a clip kind's default box");
	const withData = (key: string, value: unknown) => ({ ...CODE_PLUGIN, contributes: { ...CODE_PLUGIN.contributes, [key]: [value] } });
	refusesUnknown(withData("captionStyles", { ...CODE_PLUGIN.contributes.captionStyles[0], zzUnknown: 1 }), "a caption look");
	refusesUnknown(withData("fonts", { ...CODE_PLUGIN.contributes.fonts[0], zzUnknown: 1 }), "a font");
	refusesUnknown(withData("textAnimations", { ...CODE_PLUGIN.contributes.textAnimations[0], zzUnknown: 1 }), "a text animation");
	refusesUnknown(withData("captionAnimations", { ...CODE_PLUGIN.contributes.captionAnimations[0], zzUnknown: 1 }), "a caption animation");
	refusesUnknown(withData("transitions", { ...CODE_PLUGIN.contributes.transitions[0], zzUnknown: 1 }), "a transition");
	refusesUnknown(withData("streamDestinations", { ...destination, zzUnknown: 1 }), "a stream destination");
	refusesUnknown(withData("streamDestinations", { ...destination, ingest: { ...destination.ingest, zzUnknown: 1 } }), "a stream destination's ingest");
	refusesUnknown(withData("streamDestinations", { ...destination, keyHelp: { ...destination.keyHelp, zzUnknown: 1 } }), "a stream destination's keyHelp");
	refusesUnknown(withData("streamDestinations", { ...destination, limits: { ...destination.limits, zzUnknown: 1 } }), "a stream destination's limits");
	refusesUnknown(withData("llmBackends", { ...llmBackend, zzUnknown: 1 }), "an AI backend");
	refusesUnknown(withData("llmBackends", { ...llmBackend, models: [{ ...llmBackend.models[0], zzUnknown: 1 }] }), "an AI backend's model");
});

test("every plugin.json written out in the guide passes the validator", () => {
	const blocks = [...DOC.matchAll(/```json\n([\s\S]*?)```/g)].map((match) => match[1]).filter((block) => block.includes('"apiVersion"'));
	assert.ok(blocks.length >= 2, "the guide should hold a whole plugin.json for a plugin and one for a tool server");
	for (const block of blocks) {
		const parsed = parsePluginManifest(JSON.parse(block));
		assert.ok(parsed.ok, `a plugin.json in ${DOC_PATH} is refused: ${parsed.ok ? "" : parsed.error}\n${block}`);
	}
});

// ---------------------------------------------------------------- editor.call

test("every tool editor.call may run is in the guide", () => {
	const tools = section(5);
	missing(
		"these editor tools",
		Object.keys(PLUGIN_EDITOR_TOOLS).filter((tool) => !inCode(tools, tool)),
		"Add each to the list of tools in section 5.",
	);
	// And none that the code no longer allows.
	const named = [...new Set([...tools.matchAll(/^- (.+)$/gm)].flatMap((line) => [...line[1].matchAll(/`((?:editor|template)_[a-z0-9_]+)`/g)].map((match) => match[1])))];
	assert.deepEqual(
		named.filter((tool) => !Object.hasOwn(PLUGIN_EDITOR_TOOLS, tool)),
		[],
		`${DOC_PATH} section 5 lists tools that editor.call does not run.`,
	);
	missing(
		"these arguments of editor_add_media",
		PLUGIN_LIBRARY_MEDIA_ARGS.filter((argument) => !inCode(tools, argument)),
		'Name each in "Placing a file" in section 5.',
	);
	assert.ok(tools.includes(`${PLUGIN_EDITOR_CALLS_WAITING_MAX} calls waiting`), "how many editor.call calls may wait");
});

// ---------------------------------------------------------------- the samples

test("every sample folder is in the guide", () => {
	const folders = fs
		.readdirSync(path.join(ROOT, "desktop/examples"), { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => entry.name);
	assert.ok(folders.length >= 5, "desktop/examples should hold the samples");
	const samples = section(10);
	missing(
		"these samples",
		folders.map((folder) => `desktop/examples/${folder}`).filter((name) => !inCode(samples, name)),
		"Add a paragraph for each to section 10: what it shows and how to run it.",
	);
	// A helper a sample needs beside it (a stand-in server) is named too.
	const helpers = folders.flatMap((folder) =>
		fs
			.readdirSync(path.join(ROOT, "desktop/examples", folder))
			.filter((file) => file.endsWith(".mjs"))
			.map((file) => `desktop/examples/${folder}/${file}`),
	);
	missing(
		"these helper programs",
		helpers.filter((helper) => !samples.includes(helper)),
		"Say how to run each in section 10.",
	);
});

// ---------------------------------------------------------------- the limits

/** The cell of the limits table in the row that starts with `label`. */
function limit(label: string): string {
	const row = section(6)
		.split("\n")
		.find((line) => line.startsWith(`| ${label} |`));
	assert.ok(row, `${DOC_PATH} section 6 has no row "| ${label} | …"`);
	return row.slice(`| ${label} |`.length);
}

function limitIs(label: string, ...values: string[]): void {
	const cell = limit(label);
	for (const value of values) {
		// Not a part of a longer number: "8" must not pass for "80", "1,008" or "0.8".
		const found = new RegExp(`(?<!\\d)(?<!\\d[,.])${value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\d|,\\d)`).test(cell);
		assert.ok(found, `${DOC_PATH} section 6, "${label}": the code says ${value}, the guide says "${cell.trim()}".`);
	}
}

test("the limits table agrees with the code", () => {
	// The package.
	limitIs("Package file (`.aeplugin`)", `${PLUGIN_PACKAGE_LIMITS.maxPackedBytes / MB} MB`);
	limitIs("Unpacked, all files together", `${PLUGIN_PACKAGE_LIMITS.maxUnpackedBytes / MB} MB`);
	limitIs("Files in a package", n(PLUGIN_PACKAGE_LIMITS.maxFiles));
	assert.deepEqual(
		limit("File types")
			.replace(/\|\s*$/, "")
			.split(",")
			.map((type) => type.trim())
			.sort(),
		[...PLUGIN_FILE_EXTENSIONS].sort(),
		`${DOC_PATH} section 6, "File types" is not the list in lib/desktop/node/plugin-package.ts`,
	);
	limitIs("`plugin.json`", `${PLUGIN_MANIFEST_MAX_BYTES / 1024} KB`);

	// The manifest.
	limitIs("Permissions", String(PLUGIN_MAX_PERMISSIONS));
	limitIs("Secrets", String(PLUGIN_MAX_SECRETS), `${PLUGIN_MAX_SEND_TO} places`);
	limitIs("Commands in the manifest", String(PLUGIN_MAX_COMMANDS));
	limitIs("Export destinations", String(PLUGIN_MAX_EXPORT_DESTINATIONS));
	limitIs("Tool servers in one manifest", String(PLUGIN_MAX_MCP_SERVERS));

	// The message line.
	limitIs("One call's parameters", `${PLUGIN_CALL_LIMITS.maxCallBytes / MB} MB`);
	limitIs("Time for a call", `${PLUGIN_CALL_LIMITS.callMs / 1000} seconds`);
	limitIs("Calls in a burst", String(PLUGIN_CALL_LIMITS.burst), `${PLUGIN_CALL_LIMITS.perSecond} a second`);
	limitIs("Calls being answered at once", String(PLUGIN_CALL_LIMITS.maxInFlight));
	limitIs("`editor.call` waiting in line", String(PLUGIN_EDITOR_CALLS_WAITING_MAX));
	limitIs("Log", `${PLUGIN_LOG_MAX_LINES} lines`, `${n(PLUGIN_LOG_LINE_MAX)} characters`);
	limitIs("Commands registered", String(PLUGIN_COMMANDS_MAX));

	// Storage.
	limitIs("Storage", `${PLUGIN_STORAGE_MAX_BYTES / MB} MB`, `${n(PLUGIN_STORAGE_MAX_KEYS)} values`, `${PLUGIN_STORAGE_KEY_MAX} characters`);

	// Requests.
	limitIs("Time for a request", `${PLUGIN_FETCH_LIMITS.timeoutMs / 1000} seconds`);
	limitIs("Time for a request that sends a file, or a download", `${PLUGIN_FETCH_LIMITS.timeoutMs / 1000} seconds`, `${PLUGIN_FETCH_LIMITS.streamTotalMs / 60_000} minutes`);
	limitIs("Answer to `fetch`", `${PLUGIN_FETCH_LIMITS.maxResponseBytes / MB} MB`);
	limitIs("Redirects", String(PLUGIN_FETCH_LIMITS.maxRedirects));
	limitIs("Headers", String(PLUGIN_FETCH_LIMITS.maxHeaders), `${PLUGIN_FETCH_LIMITS.maxHeaderValueBytes / 1024} KB`);
	limitIs("Body sent as text or JSON", `${PLUGIN_CALL_LIMITS.maxCallBytes / MB} MB`, `${PLUGIN_FETCH_LIMITS.maxInlineBodyBytes / MB} MB`);
	limitIs("Body sent as a Blob, bytes or a file", `${PLUGIN_FETCH_LIMITS.maxFileBodyBytes / GB} GB`);
	limitIs("File fetched by `media.add({ url })`", `${PLUGIN_FETCH_LIMITS.maxDownloadBytes / GB} GB`);
	limitIs("File added by `media.add({ blob })`", `${PLUGIN_MEDIA_ADD_MAX_BYTES / GB} GB`);
	limitIs("Files being sent at once", String(PLUGIN_FETCH_LIMITS.maxHeldFiles));

	// Tools for the AI.
	limitIs("Tools per plugin", String(PLUGIN_MAX_TOOLS));
	limitIs("Plugin tools in the app", String(PLUGIN_MAX_TOOLS_TOTAL));
	limitIs("Description and schema of one tool", `${PLUGIN_TOOL_MAX_BYTES / 1024} KB`, `${n(PLUGIN_TOOL_MAX_BYTES)} bytes`);
	limitIs("Fields in a tool's schema", String(PLUGIN_TOOL_MAX_FIELDS));
	limitIs("Time for a tool to answer", `${PLUGIN_TOOL_CALL_MS / 1000} seconds`);
	limitIs("Arguments of one tool call", `${PLUGIN_TOOL_ARGS_MAX_BYTES / 1024} KB`);
	limitIs("Answer shown to the AI", `${n(PLUGIN_TOOL_OUTPUT_MAX)} characters`);
	limitIs(
		"`llm.chat`",
		`${PLUGIN_LLM_LIMITS.maxMessages} messages`,
		`${n(PLUGIN_LLM_LIMITS.maxChars)} characters`,
		`${n(PLUGIN_LLM_LIMITS.maxTokens)} tokens`,
		`${PLUGIN_LLM_LIMITS.timeoutMs / 1000} seconds`,
	);

	// Tool servers.
	limitIs("Time to list a server's tools", `${TOOL_SERVER_CLIENT_LIMITS.listMs / 1000} seconds`);
	limitIs("Time for one tool call", `${TOOL_SERVER_CLIENT_LIMITS.callMs / 1000} seconds`);
	limitIs("One answer from a server", `${TOOL_SERVER_CLIENT_LIMITS.maxResponseBytes / MB} MB`);
	limitIs("Tools kept per server", String(TOOL_SERVER_MAX_LISTED));
	limitIs("Tools folded in per server", String(PLUGIN_MAX_TOOLS));
});

test("the sizes the manifest section gives are the validator's", () => {
	const manifest = section(3);
	for (const [what, value] of [
		["an id's length", `${PLUGIN_ID_MAX} characters`],
		["a name's length", `${PLUGIN_TEXT_MAX} characters`],
		["a description's length", `${PLUGIN_DESCRIPTION_MAX} characters`],
		["a tool server's address", `${n(PLUGIN_URL_MAX)} characters`],
		["the manifest's size", `${PLUGIN_MANIFEST_MAX_BYTES / 1024} KB`],
		["the permission count", `up to ${PLUGIN_MAX_PERMISSIONS} permission`],
		["the secret count", `up to ${PLUGIN_MAX_SECRETS} keys`],
	] as const) {
		assert.ok(manifest.includes(value), `${DOC_PATH} section 3 should give ${what} as "${value}".`);
	}
});

test("the health checks, the tool servers' waits and the block list are as the guide says", () => {
	const calls = section(4);
	assert.ok(calls.includes(`every ${PLUGIN_HEALTH.pingEveryMs / 1000} seconds`), "how often a plugin is pinged");
	assert.ok(calls.includes(`| ${PLUGIN_HEALTH.pingTimeoutMs / 1000} seconds |`), "how long a ping may take");
	assert.ok(calls.includes(`within ${PLUGIN_HEALTH.hangWindowMs / 60_000} minutes`), "the window for a second hang");
	assert.equal(PLUGIN_HEALTH.missesToStop, 2, 'the guide says "misses two of those checks in a row"');
	assert.ok(section(2).includes(`within ${PLUGIN_HEALTH.startMs / 1000} seconds`), "how long a page has to start");

	// "after 5 s, 15 s, 45 s, 2 min, then every 5 min"
	const wait = (ms: number): string => (ms < 60_000 ? `${ms / 1000} s` : `${ms / 60_000} min`);
	const waits = TOOL_SERVER_RETRY_MS.map(wait);
	const sentence = `after ${waits.slice(0, -1).join(", ")}, then every ${waits[waits.length - 1]}`;
	assert.ok(section(8).includes(sentence), `${DOC_PATH} section 8 should say a server is asked again "${sentence}".`);

	const blocks = section(11);
	assert.ok(blocks.includes(`https://www.actioneditor.com${PLUGIN_BLOCKLIST_PATH}`), "the block list's address");
	assert.equal(PLUGIN_BLOCKLIST_EVERY_MS, 6 * 60 * 60 * 1000, 'the guide says "every six hours"');
	assert.ok(blocks.includes("every six hours"), "how often the block list is read");
	assert.ok(blocks.includes(`${PLUGIN_BLOCK_REASON_MAX} characters`), "a reason's length");
	assert.ok(blocks.includes(`${n(PLUGIN_BLOCKLIST_MAX_ENTRIES)} entries`) && blocks.includes(`${PLUGIN_BLOCKLIST_MAX_BYTES / 1024} KB`), "the block list's size");
});

// ---------------------------------------------------------------- the types on npm

test("the types in the npm package are the file the app ships", () => {
	const shipped = fs.readFileSync(path.join(ROOT, "public/sdk/v1.d.ts"));
	const packaged = fs.readFileSync(path.join(ROOT, "packages/plugin-sdk-types/v1.d.ts"));
	assert.ok(
		shipped.equals(packaged),
		"packages/plugin-sdk-types/v1.d.ts differs from public/sdk/v1.d.ts. Copy it again: cp public/sdk/v1.d.ts packages/plugin-sdk-types/v1.d.ts",
	);
	const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "packages/plugin-sdk-types/package.json"), "utf8")) as { name: string; version: string; files: string[]; dependencies?: unknown; scripts?: unknown };
	assert.ok(inCode(section(12), pkg.name) || section(12).includes(`**\`${pkg.name}\`**`), `${DOC_PATH} section 12 does not name the package ${pkg.name}`);
	// Version 1.x of the package is plugin API version 1.
	assert.ok(PLUGIN_API_VERSIONS.includes(Number(pkg.version.split(".")[0])), "the package's major version is a plugin API version the app runs");
	assert.ok(pkg.files.includes("v1.d.ts"), "the package ships v1.d.ts");
	assert.equal(pkg.dependencies, undefined, "the types package has no dependencies");
	assert.equal(pkg.scripts, undefined, "the types package runs nothing on install");
});
