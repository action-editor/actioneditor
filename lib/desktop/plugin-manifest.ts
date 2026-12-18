/**
 * PLUGGABLE SEAM: editor plugins, the manifest (index: docs/PLUGGABLE-SEAMS.md)
 *
 * A desktop plugin's `plugin.json`: what it is, what it asks to do, and the
 * rules that decide whether the app will have it at all.
 *
 * The app reads a manifest when a plugin is added and again on every start.
 * Anything it does not recognise is refused, so a plugin written for a newer
 * app fails with one sentence and never runs half-working. The same file
 * answers the question the main process asks before every request a plugin
 * makes: is this address one the user approved (`hostAllowed`)?
 *
 * A place a plugin may reach is written one way everywhere (`networkTargetString`):
 * `hooks.example.com`, `local:8188` for a program on this computer,
 * `lan:192.168.1.20:8188` for a device on the home network. A permission is
 * that with `network:` in front; a secret's `sendTo` is that alone.
 *
 * Pure, and safe in the page and in Node: no imports, nothing but `URL`.
 * Tested in test/plugin-manifest.test.ts.
 *
 * What plugs in: an editor plugin, through its plugin.json and nothing else.
 * `permissions` is what it asks to do. `contributes` is what it adds
 * (`commands`, the one `panel`, `exportDestinations`, `mcpServers`,
 * `clipKinds`), the data it adds to the editor's registries
 * (PLUGIN_DATA_CONTRIBUTIONS: `captionStyles`, `presets`, `fonts`,
 * `streamDestinations`, `textAnimations`, `captionAnimations`, `transitions`),
 * the AI models it answers (`llmBackends`, under its own permission
 * `ai.backend`: its page is sent what the person asks the AI)
 * and what it takes away (`hides`, `panel.replaces`). Anyone may
 * write one; the person approves its permissions, and a site may narrow which
 * plugins run (./plugin-allow.ts).
 *
 * To add a permission: add it to PLUGIN_FIXED_PERMISSIONS. Keep in step:
 * - PLUGIN_PERMISSION_MESSAGES in ./plugin-permission-text.ts (it does not
 *   compile without the entry), and the sentence under `permissions` in
 *   lib/i18n/messages/<locale>/plugins.json, in all eight locales;
 * - `FixedPermission` in public/sdk/v1.d.ts, then copy that file over
 *   packages/plugin-sdk-types/v1.d.ts (the two must be the same bytes);
 * - the permissions table in docs/PLUGINS.md, section 3;
 * - the rows it opens in packages/actioneditor-editor/services/plugins/
 *   call-table.ts. A permission that opens no call (as `ui.builtins` and
 *   `editor.presets`) must be named as such in test/plugin-call-table.test.ts;
 * - BROWSER_PLUGIN_PERMISSIONS in ./plugin-permission-sets.ts when a plugin kept by a
 *   browser page may hold it (left out, such a plugin is refused there as
 *   needing the desktop app), and TOOL_SERVER_PERMISSIONS below when a tool
 *   server may.
 *
 * To add a key under `contributes`: add it to PluginContributes, to the field
 * list `readContributes` checks, and read every value of it there (refuse
 * what is not known; require the permission it needs). Keep in step:
 * - the tool-server branch of `read` below, which lists what a manifest with
 *   no code cannot add;
 * - the manifest types in public/sdk/v1.d.ts (and its copy):
 *   `ManifestInterface` there holds `panel` and `hides`, `ManifestData` the
 *   data keys;
 * - the `contributes` tables in docs/PLUGINS.md, section 3, and
 *   CONTRIBUTES_KIND and the two sample manifests in test/plugin-docs.test.ts;
 * - the "what it adds" list in packages/actioneditor-editor/editor/settings/
 *   PluginsPanel.tsx;
 * - `clipKindsOnly` in packages/actioneditor-editor/services/plugins/broker.ts,
 *   which hands a livestream player `contributes.clipKinds` and the data keys
 *   in PLAYER_DATA_CONTRIBUTIONS (./contributions.ts there): a key a player
 *   needs must be passed on there. `llmBackends` is never passed on: a player
 *   has nobody to pick a model (./llm-backends.ts there registers them, in the
 *   editor only).
 *
 * To add a key that is data for one of the editor's registries (a list a
 * plugin fills from plugin.json, with no code): all of the above, and
 * - add it to PLUGIN_DATA_CONTRIBUTIONS, with its reader, its limit and its
 *   row in `pluginDataContributionCounts` and `pluginDataRows`. It needs
 *   `editor.presets` (the check at the end of `readContributes` covers every
 *   key of that list). This file imports nothing, so the reader checks shape,
 *   count and size only: do not copy a registry's rules here;
 * - register it in packages/actioneditor-editor/services/plugins/
 *   contributions.ts, which runs the registry's own parser and takes the
 *   entries out when the plugin is switched off, and name it there in
 *   PLAYER_DATA_CONTRIBUTIONS if a saved template can name it;
 * - give its count a sentence under `adds` in lib/i18n/messages/<locale>/
 *   plugins.json (all eight), keyed by the `contributes` key;
 * - `ManifestData` in public/sdk/v1.d.ts (and its copy), and the section
 *   "Adding looks, animations, …" in docs/PLUGINS.md;
 * - the "who can add one" lines of the registry's own PLUGGABLE SEAM header;
 * - if a saved template names its entries by id, `registeredIdsIn` in
 *   lib/template/requires.ts, so the editor can say what is missing. Such an
 *   id is never a reason to refuse a render.
 *
 * Do not: read `plugin.json` anywhere else, or accept a key or a permission
 * in a reader that this validator does not know. The app's main process
 * (desktop/src/plugins.ts), the package reader (./node/plugin-package.ts),
 * the browser store (./browser-plugins.ts) and a tool server's entry
 * (./tool-server-entry.ts) all take what `parsePluginManifest` answers.
 *
 * Not pluggable yet: a plugin has one side panel, and it cannot add a rail
 * section, a Settings tab or a toolbar button. What is inside a `style`, a
 * `spec` or `presets` is not checked when a plugin is added, only when it is
 * switched on (a refusal is then a line in the plugin's log, not a refusal
 * to add it). A font is an https address, never a file inside the plugin. The
 * part ids `hides` names are not checked against a list here (an id this
 * editor has no part for is accepted and does nothing); the list is
 * packages/actioneditor-editor/editor/builtin-parts.ts.
 *
 * Tests: test/plugin-manifest.test.ts, test/plugin-builtins.test.ts (hides,
 * replaces), test/plugin-clip-kinds.test.ts, test/plugin-contributions.test.ts
 * (the data keys), test/plugin-llm-contribution.test.ts (`llmBackends`),
 * test/plugin-permission-text.test.ts
 * (a sentence per permission, per locale), test/plugin-call-table.test.ts and
 * test/plugin-docs.test.ts (the guide and the types against this file).
 */

/** The plugin interface versions this app can run. */
export const PLUGIN_API_VERSIONS: readonly number[] = [1];

export const PLUGIN_MANIFEST_FILE = "plugin.json";
/** Ends the name of a plugin handed around as one file (the folder, zipped). */
export const PLUGIN_PACKAGE_SUFFIX = ".aeplugin";
/** A `plugin.json` larger than this is not parsed. */
export const PLUGIN_MANIFEST_MAX_BYTES = 64 * 1024;

/**
 * The permissions that take no parameter. `network:` ones are below.
 * Adding one: the header's "To add a permission" lists what changes with it.
 */
export const PLUGIN_FIXED_PERMISSIONS = [
	"project.read",
	"project.write",
	"media.read",
	"media.import",
	"export.receive",
	"director.tools",
	"ui.panel",
	"secrets",
	"llm.local",
	"clips.kinds",
	// Hide or replace built-in parts of the editor (owner ruling, 2026-12-15). Worded as a warning in the prompt.
	"ui.builtins",
	// Data a plugin adds to the editor's menus from plugin.json alone: looks, animations, transitions, fonts, presets, stream destinations.
	"editor.presets",
	// Answer the editor's AI requests as a model the person picks (`contributes.llmBackends`). Apart from
	// `editor.presets` on purpose: the plugin's page is sent what the person asks. Worded as a warning in the prompt.
	"ai.backend",
	// Stage P5 (lib/desktop/plugin-account.ts): what reaches a signed-in account.
	"account.files.read",
	"account.files.write",
	"account.credits",
	"account.post",
] as const;

export type PluginFixedPermission = (typeof PLUGIN_FIXED_PERMISSIONS)[number];
/**
 * `network:<host>` (https to one named host), `network:local:<port>` (a
 * program on this computer) or `network:lan:<IPv4>:<port>` (a device on the
 * home network).
 */
export type PluginNetworkPermission = `network:${string}`;
export type PluginPermission = PluginFixedPermission | PluginNetworkPermission;

/** Where a network permission, or an address, points. */
export type PluginNetworkTarget =
	| { kind: "host"; host: string }
	| { kind: "local"; port: number }
	| { kind: "lan"; host: string; port: number };

/**
 * The ports Action Editor itself listens on, on this computer: the bundled
 * editor (47615), the browser bridge (47631) and the desktop agent bridge
 * (47632). No plugin may name one, in a `local:` or a `lan:` permission: what
 * answers there is the app, with the user's library behind it. The main
 * process adds the ports it picks when it starts (the asset server's) through
 * `hostAllowed`'s last argument.
 */
export const PLUGIN_RESERVED_PORTS: readonly number[] = [47615, 47631, 47632];

/** Ids that start with one of these are the app's own bundled plugins. */
export const PLUGIN_RESERVED_ID_PREFIXES: readonly string[] = ["com.actioneditor.", "com.contentrewardsai."];

/**
 * Every tool server added by its address has an id the app made that starts
 * with this (lib/desktop/tool-server-entry.ts). No plugin may take one: the
 * app tells a tool server's row by it.
 */
export const TOOL_SERVER_ID_PREFIX = "toolserver.";

export interface PluginManifestOptions {
	/** The manifest is one of the app's own plugins, shipped inside it, so it may use a reserved id. */
	bundled?: boolean;
	/** The manifest is one the app made for a tool server added by its address, so its id must start with `toolserver.`. */
	toolServer?: boolean;
}

export interface PluginSecretSpec {
	/** What the plugin calls it: `{{secret:<name>}}`. */
	name: string;
	/** What the app's own field is labelled when it asks the user for the value. */
	label: string;
	/**
	 * Where the value may be sent: a host name, `local:<port>` or
	 * `lan:<IPv4>:<port>` (`networkTargetString`). Each is also one of the
	 * plugin's `network:` permissions.
	 */
	sendTo: string[];
}

export interface PluginLabelledId {
	id: string;
	label: string;
}

export interface PluginMcpServer {
	url: string;
	/** The declared secret sent to this server as its bearer key, when it needs one. */
	secret?: string;
}

/** One setting of a plugin's clip kind: the inspector draws it, and a clip's data is checked against it. */
export type PluginClipKindField =
	| { key: string; type: "number"; label: string; default: number; min?: number; max?: number; step?: number; unit?: string }
	| { key: string; type: "text"; label: string; default: string; maxLength?: number }
	| { key: string; type: "boolean"; label: string; default: boolean }
	| { key: string; type: "color"; label: string; default: string; allowNone?: boolean }
	| { key: string; type: "choice"; label: string; default: string; options: PluginLabelledValue[] };

export interface PluginLabelledValue {
	value: string;
	label: string;
}

/**
 * A kind of timeline clip the plugin draws. The
 * editor places, times, saves and undoes the clip; the plugin's page draws
 * each frame (`clips.onRender`). Needs `clips.kinds`.
 */
export interface PluginClipKindSpec {
	/** Lower-case letters, digits and "-": the part after the slash of the clip's kind (`pluginClipKindId`). */
	id: string;
	label: string;
	/** Bump when the shape of the settings changes. A whole number, 1 when left out. */
	version: number;
	fields: PluginClipKindField[];
	/** A new clip's length in seconds. */
	defaultDuration?: number;
	/** A new clip's box as a share of the frame, each side above 0 and at most 1. Whole frame when left out. */
	defaultScale?: { x: number; y: number };
}

/**
 * A caption look a plugin adds (`contributes.captionStyles`): data only. `style` is a caption style as
 * the caption-look registry takes it (packages/actioneditor-core/src/text/caption-style-registry.ts),
 * checked there when the plugin is switched on; here it is only known to be an object of plain data.
 */
export interface PluginCaptionStyleSpec {
	/** Lower-case letters, digits and "-": the part after the slash of the look's id (`pluginContributionId`). */
	name: string;
	label: string;
	style: Record<string, unknown>;
}

/**
 * A text animation, a caption animation or a transition a plugin adds as data
 * (`contributes.textAnimations`, `captionAnimations`, `transitions`). `spec` is read by the family's own
 * parser in @actioneditor/core when the plugin is switched on; no code of the plugin runs per frame.
 */
export interface PluginDeclaredSpec {
	name: string;
	label: string;
	spec: Record<string, unknown>;
}

/** A font a plugin adds (`contributes.fonts`): a family and the https address of its file. */
export interface PluginFontSpec {
	family: string;
	src: string;
}

/**
 * A livestream destination a plugin adds (`contributes.streamDestinations`): the data fields of a
 * preset in lib/livestream/destinations.ts, whose own checks run when the plugin is switched on.
 */
export interface PluginStreamDestinationSpec {
	name: string;
	label: string;
	ingest: { url: string; protocol: string; requiresTls: boolean };
	keyHelp: { label: string; whereToFindUrl: string; placeholder: string };
	limits?: { maxBitrateKbps?: number; maxResolution?: string; keyframeSeconds?: number };
}

/**
 * An AI backend a plugin answers (`contributes.llmBackends`): the models the model picker lists under
 * `label`. Registered as `plugin-<id, dots as dashes>/<name>` while the plugin is on and holds
 * `ai.backend`; the plugin's page answers each request (`ai.onComplete` in the SDK). What a model's id
 * and label may hold is checked by lib/llm/backends/plugin-backend.ts when the plugin is switched on.
 */
export interface PluginLLMBackendSpec {
	name: string;
	label: string;
	models: Array<{ id: string; label: string; contextTokens?: number }>;
}

/** The `contributes` keys that are data for the editor's registries. All need `editor.presets`. */
export const PLUGIN_DATA_CONTRIBUTIONS = [
	"captionStyles",
	"presets",
	"fonts",
	"streamDestinations",
	"textAnimations",
	"captionAnimations",
	"transitions",
] as const;
export type PluginDataContribution = (typeof PLUGIN_DATA_CONTRIBUTIONS)[number];

export interface PluginContributes {
	/** "Send to…" rows in the export-complete dialog. Needs `export.receive`. */
	exportDestinations?: PluginLabelledId[];
	commands?: PluginLabelledId[];
	/**
	 * The one side panel. Needs `ui.panel`. `replaces` names one built-in side
	 * panel (`panel.<id>`) that is left out while this panel is open; it also
	 * needs `ui.builtins`.
	 */
	panel?: { label: string; replaces?: string };
	/**
	 * Built-in parts of the editor that are left out while the plugin is on:
	 * `panel.<id>`, `rail.<id>` or `settings.<id>`. Needs `ui.builtins`.
	 */
	hides?: string[];
	/** A tool server: an MCP address and no code. */
	mcpServers?: PluginMcpServer[];
	/** Kinds of timeline clip the plugin draws. Needs `clips.kinds`. */
	clipKinds?: PluginClipKindSpec[];
	// The seven below are data for the editor's registries (PLUGIN_DATA_CONTRIBUTIONS). Each needs
	// `editor.presets`. Here they are checked for shape, count and size; what is inside a `style`, a
	// `spec` or `presets` is checked by its registry's own parser when the plugin is switched on
	// (packages/actioneditor-editor/services/plugins/contributions.ts), because this file imports nothing.
	/** Caption looks. */
	captionStyles?: PluginCaptionStyleSpec[];
	/**
	 * One preset pack (lib/presets/pack.ts) without `packVersion`, `id`, `name`, `author` and `version`:
	 * the plugin is the pack. Each key is a family of the pack, each value its list of presets.
	 */
	presets?: Record<string, unknown[]>;
	/** Font families, each with the https address of its file. */
	fonts?: PluginFontSpec[];
	/** Livestream destinations. */
	streamDestinations?: PluginStreamDestinationSpec[];
	/** Text animations, as data. */
	textAnimations?: PluginDeclaredSpec[];
	/** Caption animations, as data. */
	captionAnimations?: PluginDeclaredSpec[];
	/** Transitions between two clips, as data. */
	transitions?: PluginDeclaredSpec[];
	/**
	 * AI backends the plugin's page answers. Needs `ai.backend`, not `editor.presets`: this is not data
	 * the host reads, the plugin is sent what the person asks the AI. Two at most.
	 */
	llmBackends?: PluginLLMBackendSpec[];
}

export interface PluginManifest {
	/** Reverse-DNS, lower case. Also the plugin's folder name. */
	id: string;
	name: string;
	version: string;
	apiVersion: number;
	author: string;
	description?: string;
	/** An image inside the package, for the Plugins tab. */
	icon?: string;
	/** The page the plugin's frame loads. Absent for a tool server. */
	main?: string;
	permissions: PluginPermission[];
	secrets: PluginSecretSpec[];
	contributes: PluginContributes;
}

export type PluginSource = "package" | "folder" | "tool-server";

/** One row of `<userData>/plugins.json`. */
export interface PluginRecord {
	id: string;
	version: string;
	/** SHA-256 the grants were given against: every file, or the manifest alone for a developer folder. */
	hash: string;
	enabled: boolean;
	/** The permissions the user approved. Never more than the manifest asks for. */
	grants: PluginPermission[];
	source: PluginSource;
	/** Where a developer folder lives. Only when `source` is "folder". */
	folder?: string;
	/** ISO time. */
	installedAt: string;
}

export type PluginManifestResult = { ok: true; manifest: PluginManifest } | { ok: false; error: string };

/** What a UI needs to word one permission: a stable key, and the host or port it names. */
export type PluginPermissionDescription =
	| { key: PluginFixedPermission }
	| { key: "network.host"; host: string }
	| { key: "network.local"; port: number }
	/** "A device on your home network", with its address and port. */
	| { key: "network.lan"; host: string; port: number };

// Sizes. A manifest is read by a person in a prompt, so none of these is large.
export const PLUGIN_ID_MAX = 100;
export const PLUGIN_TEXT_MAX = 80;
export const PLUGIN_DESCRIPTION_MAX = 500;
export const PLUGIN_PATH_MAX = 200;
export const PLUGIN_URL_MAX = 2048;
export const PLUGIN_MAX_PERMISSIONS = 32;
export const PLUGIN_MAX_SECRETS = 8;
export const PLUGIN_MAX_SEND_TO = 8;
export const PLUGIN_MAX_EXPORT_DESTINATIONS = 8;
export const PLUGIN_MAX_COMMANDS = 32;
export const PLUGIN_MAX_MCP_SERVERS = 4;
/** Tools for the AI: per plugin, in all, and the size of one description with its schema. */
export const PLUGIN_MAX_TOOLS = 8;
export const PLUGIN_MAX_TOOLS_TOTAL = 32;
export const PLUGIN_TOOL_MAX_BYTES = 2048;
/** Clip kinds per plugin, settings per kind, choices per setting. */
export const PLUGIN_MAX_CLIP_KINDS = 8;
export const PLUGIN_MAX_CLIP_KIND_FIELDS = 24;
export const PLUGIN_MAX_CLIP_KIND_OPTIONS = 32;
/** Built-in parts of the editor one plugin may hide (`contributes.hides`). */
export const PLUGIN_MAX_HIDES = 16;
/** The families a built-in part's id starts with: a side panel, a section of the rail, a tab of Settings. */
export const PLUGIN_BUILTIN_FAMILIES = ["panel", "rail", "settings"] as const;
/** A built-in part's id: `<family>.<id>`, such as `panel.history` or `rail.training`. */
export const PLUGIN_BUILTIN_PART = /^(panel|rail|settings)\.[a-zA-Z][a-zA-Z0-9-]{0,31}$/;
/**
 * Parts no plugin may hide: the tab where a person switches a plugin off, so that "switching it off puts them back" stays true.
 * Not on the seam yet: a second copy of this list, keep in step with UNHIDEABLE_PARTS in
 * packages/actioneditor-editor/editor/builtin-parts.ts (the layout's own gate, which also keeps `panel.plugin`).
 */
export const PLUGIN_UNHIDEABLE_PARTS: readonly string[] = ["settings.plugins"];
/** The permission that lets a plugin hide or replace built-in parts of the editor. */
export const PLUGIN_BUILTINS_PERMISSION = "ui.builtins";
/** The longest a clip kind's id may be (the core registry's limit). */
const CLIP_KIND_ID_MAX = 80;
/** The permission that lets a plugin's plugin.json add data to the editor's menus (PLUGIN_DATA_CONTRIBUTIONS). */
export const PLUGIN_PRESETS_PERMISSION = "editor.presets";
/** The permission that lets a plugin answer the editor's AI requests (`contributes.llmBackends`). */
export const PLUGIN_AI_BACKEND_PERMISSION = "ai.backend";
/** AI backends per plugin, and models in one (a second copy of PLUGIN_LLM_MAX_MODELS in lib/llm/backends/plugin-backend.ts). */
export const PLUGIN_MAX_LLM_BACKENDS = 2;
export const PLUGIN_MAX_LLM_MODELS = 8;
/** A backend's or a model's label (a second copy of PLUGIN_LLM_MAX_LABEL there): what the model picker has room for. */
export const PLUGIN_MAX_LLM_LABEL = 60;
/** Entries per plugin in each list of data it adds. */
export const PLUGIN_MAX_CAPTION_STYLES = 16;
export const PLUGIN_MAX_FONTS = 16;
export const PLUGIN_MAX_STREAM_DESTINATIONS = 8;
export const PLUGIN_MAX_TEXT_ANIMATIONS = 16;
export const PLUGIN_MAX_CAPTION_ANIMATIONS = 16;
export const PLUGIN_MAX_TRANSITIONS = 16;
/** Families under `contributes.presets`, and presets in one family. The pack's own parser has the limit per family. */
export const PLUGIN_MAX_PRESET_FAMILIES = 16;
export const PLUGIN_MAX_PRESETS_PER_FAMILY = 100;
/** One `style` or `spec`, written as JSON, in characters. The registries' own limit is the same number of bytes. */
export const PLUGIN_CONTRIBUTION_MAX_CHARS = 8 * 1024;
/** Everything in PLUGIN_DATA_CONTRIBUTIONS together, written as JSON, in characters. plugin.json itself may be 64 KB. */
export const PLUGIN_CONTRIBUTIONS_MAX_CHARS = 48 * 1024;
/**
 * The longest plugin id that may add `contributes.presets`. The pack is installed as
 * `plugin-<id, dots as dashes>.presets`, and a pack's id may be 60 characters (lib/presets/pack.ts).
 * A second copy of that number: test/plugin-contributions.test.ts installs a pack at this length.
 */
export const PLUGIN_PRESETS_ID_MAX = 45;
/** A font family's name (the font registry's own limit, lib/fonts/font-packs.ts `isSafeFontFamilyName`). */
const FONT_FAMILY_MAX = 64;

const NEWER = "It may need a newer Action Editor.";

const LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
/** Names Windows keeps for devices, with or without an extension. */
const DEVICE_NAME = /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;
const SEMVER = /^(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})\.(0|[1-9]\d{0,8})(?:-([0-9a-z-]+(?:\.[0-9a-z-]+)*))?$/;
const PATH_SEGMENT = /^[A-Za-z0-9_@-][A-Za-z0-9._@-]*$/;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,31}$/;
const ITEM_ID = /^[a-z][a-z0-9_-]{0,31}$/;
const TOOL_NAME = /^[a-z][a-z0-9_]{0,31}$/;
const CLIP_KIND_NAME = /^[a-z][a-z0-9-]{0,31}$/;
const FIELD_KEY = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const HEX_COLOR = /^#(?:[0-9a-fA-F]{3,4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

/**
 * The kind id a plugin's clip carries in a project: `plugin-<id, dots as
 * dashes>/<kind>`, e.g. `plugin-com-example-meter/progress`. A project that
 * has one opens anywhere; where the plugin is not running the clip is a
 * locked, labelled box and export refuses it.
 */
export function pluginClipKindId(pluginId: string, kind: string): string {
	return `plugin-${pluginId.replace(/\./g, "-")}/${kind}`;
}

/**
 * The id anything else a plugin adds carries: a caption look, an animation, a transition, a stream
 * destination, a preset. The same rule as a clip kind's, so one prefix (`pluginContributionOwner`)
 * says whose it is: `plugin-com-example-looks/neon`.
 */
export function pluginContributionId(pluginId: string, name: string): string {
	return pluginClipKindId(pluginId, name);
}

/** The owner part of those ids: `plugin-com-example-looks`. Also the owner of the plugin's preset pack. */
export function pluginContributionOwner(pluginId: string): string {
	return `plugin-${pluginId.replace(/\./g, "-")}`;
}

/** How many entries a plugin's manifest adds to each registry: for a row that says what it adds. */
export function pluginDataContributionCounts(contributes: PluginContributes | null | undefined): Record<PluginDataContribution, number> {
	const presets = Object.values(contributes?.presets ?? {}).reduce((sum, list) => sum + (Array.isArray(list) ? list.length : 0), 0);
	return {
		captionStyles: contributes?.captionStyles?.length ?? 0,
		presets,
		fonts: contributes?.fonts?.length ?? 0,
		streamDestinations: contributes?.streamDestinations?.length ?? 0,
		textAnimations: contributes?.textAnimations?.length ?? 0,
		captionAnimations: contributes?.captionAnimations?.length ?? 0,
		transitions: contributes?.transitions?.length ?? 0,
	};
}

/**
 * What a plugin's manifest adds as data, one row per kind that has any, in PLUGIN_DATA_CONTRIBUTIONS'
 * order: the names a person would know them by. A font is named with the host its file is loaded
 * from, since that is a place the editor will contact.
 */
export function pluginDataRows(contributes: PluginContributes | null | undefined): Array<{ kind: PluginDataContribution; names: string[] }> {
	const host = (src: string): string => {
		try {
			return new URL(src).host;
		} catch {
			return src;
		}
	};
	const presetName = (preset: unknown): string => {
		const value = preset as { name?: unknown; label?: unknown; id?: unknown } | null;
		const name = [value?.name, value?.label, value?.id].find((candidate) => typeof candidate === "string" && candidate.trim() !== "");
		return typeof name === "string" ? name.trim().slice(0, PLUGIN_TEXT_MAX) : "?";
	};
	const names: Record<PluginDataContribution, string[]> = {
		captionStyles: (contributes?.captionStyles ?? []).map((item) => item.label),
		presets: Object.values(contributes?.presets ?? {}).flatMap((list) => (Array.isArray(list) ? list.map(presetName) : [])),
		fonts: (contributes?.fonts ?? []).map((font) => `${font.family} (${host(font.src)})`),
		streamDestinations: (contributes?.streamDestinations ?? []).map((item) => item.label),
		textAnimations: (contributes?.textAnimations ?? []).map((item) => item.label),
		captionAnimations: (contributes?.captionAnimations ?? []).map((item) => item.label),
		transitions: (contributes?.transitions ?? []).map((item) => item.label),
	};
	return PLUGIN_DATA_CONTRIBUTIONS.filter((kind) => names[kind].length > 0).map((kind) => ({ kind, names: names[kind] }));
}

/** The id a plugin's AI backend is registered under: `plugin-com-example-brain/main`. The same rule as every contribution. */
export function pluginLLMBackendId(pluginId: string, name: string): string {
	return pluginContributionId(pluginId, name);
}

/**
 * Whether a plugin's AI backends are offered in the model picker now: it is switched on, not blocked,
 * has a page to answer with, holds `ai.backend` and its manifest lists some. The one rule, for the
 * broker and for a row that says so.
 */
export function pluginAddsLLMBackends(info: {
	enabled: boolean;
	grants: readonly string[];
	contributes?: PluginContributes | null;
	blocked?: unknown;
	hasPage?: boolean;
}): boolean {
	if (!info.enabled || info.blocked || info.hasPage === false || !info.grants.includes(PLUGIN_AI_BACKEND_PERMISSION)) return false;
	return (info.contributes?.llmBackends?.length ?? 0) > 0;
}

/**
 * Whether a plugin's data is in the editor's registries now: it is switched on, not blocked, holds
 * `editor.presets` and its manifest adds some. Switching it off, or taking the grant back, takes the
 * data out. The one rule, for the broker and for a row that says so.
 */
export function pluginAddsData(info: { enabled: boolean; grants: readonly string[]; contributes?: PluginContributes | null; blocked?: unknown }): boolean {
	if (!info.enabled || info.blocked || !info.grants.includes(PLUGIN_PRESETS_PERMISSION)) return false;
	return Object.values(pluginDataContributionCounts(info.contributes)).some((count) => count > 0);
}
const PORT = /^[1-9]\d{0,4}$/;
const IPV4 = /^(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})\.(0|[1-9]\d{0,2})$/;

/**
 * A plugin id: reverse-DNS in lower case (`com.example.webhook-export`). It
 * names a folder, so it must be a name Windows, Mac and Linux all accept and
 * that cannot differ from another id by case alone.
 */
export function isPluginId(value: unknown): value is string {
	if (typeof value !== "string" || value.length > PLUGIN_ID_MAX) return false;
	const labels = value.split(".");
	if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return false;
	return !DEVICE_NAME.test(labels[0]);
}

/** Whether an id is kept for the app's own plugins: `com.actioneditor.…`, `com.contentrewardsai.…`. */
export function isReservedPluginId(id: string): boolean {
	return PLUGIN_RESERVED_ID_PREFIXES.some((prefix) => id.startsWith(prefix) || id === prefix.slice(0, -1));
}

/** Whether a port is one the app itself listens on. `extra` is for the ports it picked at start. */
export function isReservedPluginPort(port: number, extra: readonly number[] = []): boolean {
	return PLUGIN_RESERVED_PORTS.includes(port) || extra.includes(port);
}

/**
 * An address on a home or office network, written the one usual way
 * (`192.168.1.20`): four numbers, no leading zeros, in 10.x.x.x,
 * 172.16–31.x.x or 192.168.x.x. Nothing else: not 169.254.x.x (where cloud
 * machines keep their own keys), not 100.64.x.x, not this computer
 * (127.x.x.x), not IPv6.
 */
export function isPrivateLanAddress(value: unknown): value is string {
	if (typeof value !== "string") return false;
	const parts = IPV4.exec(value);
	if (!parts) return false;
	const [a, b, c, d] = parts.slice(1).map(Number);
	if (a > 255 || b > 255 || c > 255 || d > 255) return false;
	return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

/**
 * A version the app can compare and use as a folder name: `1.2.3` or
 * `1.2.3-beta.1`, lower case, no build part (two builds of one version would
 * be two folders for the same thing).
 */
export function isPluginVersion(value: unknown): value is string {
	return typeof value === "string" && value.length <= 64 && SEMVER.test(value);
}

/** Semver order: below zero when `a` is the older. An update must be a higher version. */
export function comparePluginVersions(a: string, b: string): number {
	const pa = SEMVER.exec(a);
	const pb = SEMVER.exec(b);
	if (!pa || !pb) return a < b ? -1 : a > b ? 1 : 0;
	for (let i = 1; i <= 3; i++) {
		const diff = Number(pa[i]) - Number(pb[i]);
		if (diff !== 0) return diff;
	}
	// A pre-release comes before the release it leads to.
	if (pa[4] === undefined || pb[4] === undefined) return pa[4] === pb[4] ? 0 : pa[4] === undefined ? 1 : -1;
	const ia = pa[4].split(".");
	const ib = pb[4].split(".");
	for (let i = 0; i < Math.max(ia.length, ib.length); i++) {
		if (ia[i] === undefined) return -1;
		if (ib[i] === undefined) return 1;
		const na = /^\d+$/.test(ia[i]);
		const nb = /^\d+$/.test(ib[i]);
		if (na && nb) {
			const diff = Number(ia[i]) - Number(ib[i]);
			if (diff !== 0) return diff;
		} else if (na !== nb) return na ? -1 : 1;
		else if (ia[i] !== ib[i]) return ia[i] < ib[i] ? -1 : 1;
	}
	return 0;
}

/**
 * A file's place inside a plugin: forward slashes, plain ASCII names, nothing
 * hidden, nothing that climbs out, nothing Windows cannot hold. One rule for
 * the manifest's `main`, for every entry of a package and for what the app
 * serves to the plugin's frame.
 */
export function isSafePluginPath(value: unknown): value is string {
	if (typeof value !== "string" || value.length === 0 || value.length > PLUGIN_PATH_MAX) return false;
	const segments = value.split("/");
	if (segments.length > 8) return false;
	return segments.every(
		(segment) =>
			segment.length <= 100 &&
			PATH_SEGMENT.test(segment) &&
			!segment.endsWith(".") &&
			!DEVICE_NAME.test(segment.split(".")[0]),
	);
}

/** `png` for `img/Logo.PNG`; empty when the name has none. */
export function pluginPathExtension(path: string): string {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	return dot <= 0 ? "" : name.slice(dot + 1).toLowerCase();
}

/**
 * A host a plugin may name: a full DNS name in lower case, as it would appear
 * in an address. No wildcard, scheme, port or path; no IP address in any
 * spelling (the last label must start with a letter, which also rules out
 * `0x7f.1`); no single-label name such as `localhost`. A name in another
 * script is written the way the network sees it (`xn--…`), which is also what
 * the prompt shows, so a look-alike letter cannot pass as a known site.
 */
export function isPluginHostName(value: unknown): value is string {
	if (typeof value !== "string" || value.length > 253) return false;
	const labels = value.split(".");
	if (labels.length < 2 || !labels.every((label) => LABEL.test(label))) return false;
	return /^[a-z]/.test(labels[labels.length - 1]);
}

function parsePort(text: string): number | null {
	const port = PORT.test(text) ? Number(text) : 0;
	return port >= 1 && port <= 65535 ? port : null;
}

/** The target a string spells, one of the app's own ports included: the callers say why they refuse it. */
function parseTargetAnyPort(text: string): PluginNetworkTarget | null {
	if (text.startsWith("local:")) {
		const port = parsePort(text.slice("local:".length));
		return port === null ? null : { kind: "local", port };
	}
	if (text.startsWith("lan:")) {
		const rest = text.slice("lan:".length);
		const colon = rest.lastIndexOf(":");
		if (colon < 0) return null;
		const host = rest.slice(0, colon);
		const port = parsePort(rest.slice(colon + 1));
		return port !== null && isPrivateLanAddress(host) ? { kind: "lan", host, port } : null;
	}
	return isPluginHostName(text) ? { kind: "host", host: text } : null;
}

/** The port a target names, when it is one of the app's own; null otherwise. */
function reservedPortOf(target: PluginNetworkTarget): number | null {
	return target.kind !== "host" && isReservedPluginPort(target.port) ? target.port : null;
}

/**
 * The target a string spells, or null when it is not one the app accepts:
 * `hooks.example.com`, `local:8188`, `lan:192.168.1.20:8188`. This is how a
 * secret's `sendTo` is written, and a permission after `network:`. One of the
 * app's own ports is not accepted.
 */
export function parseNetworkTarget(text: string): PluginNetworkTarget | null {
	const target = typeof text === "string" ? parseTargetAnyPort(text) : null;
	return target && reservedPortOf(target) === null ? target : null;
}

/**
 * The one spelling of a target: `hooks.example.com`, `local:8188`,
 * `lan:192.168.1.20:8188`. The manifest, the grants and the secret filler all
 * compare these strings, so none of them keeps a rule of its own.
 */
export function networkTargetString(target: PluginNetworkTarget): string {
	if (target.kind === "local") return `local:${target.port}`;
	if (target.kind === "lan") return `lan:${target.host}:${target.port}`;
	return target.host;
}

/** Where a `network:` permission points, or null when it is not one the app accepts. */
export function parseNetworkPermission(permission: string): PluginNetworkTarget | null {
	return typeof permission === "string" && permission.startsWith("network:")
		? parseNetworkTarget(permission.slice("network:".length))
		: null;
}

/** The permission that covers a target: `network:hooks.example.com`, `network:local:8188`, `network:lan:192.168.1.20:8188`. */
export function networkPermissionFor(target: PluginNetworkTarget): PluginNetworkPermission {
	return `network:${networkTargetString(target)}`;
}

export function isPluginPermission(value: unknown): value is PluginPermission {
	if (typeof value !== "string") return false;
	return (PLUGIN_FIXED_PERMISSIONS as readonly string[]).includes(value) || parseNetworkPermission(value) !== null;
}

/**
 * The key a UI words a permission by, with the host or port it names. The
 * sentences live with the UI's other strings, in every language; this only
 * says which sentence. Null for a permission the app does not know.
 */
export function describePermission(permission: string): PluginPermissionDescription | null {
	if ((PLUGIN_FIXED_PERMISSIONS as readonly string[]).includes(permission)) return { key: permission as PluginFixedPermission };
	const target = parseNetworkPermission(permission);
	if (!target) return null;
	if (target.kind === "local") return { key: "network.local", port: target.port };
	if (target.kind === "lan") return { key: "network.lan", host: target.host, port: target.port };
	return { key: "network.host", host: target.host };
}

/**
 * An update: the permissions the new manifest asks for that the user has not
 * approved before. These are asked; the rest carry over (`permissionsKept`).
 */
export function permissionsAdded(oldGrants: readonly string[], manifest: Pick<PluginManifest, "permissions">): PluginPermission[] {
	return manifest.permissions.filter((permission) => !oldGrants.includes(permission));
}

/** An update: the earlier grants the new manifest still asks for. One it dropped is not kept. */
export function permissionsKept(oldGrants: readonly string[], manifest: Pick<PluginManifest, "permissions">): PluginPermission[] {
	return manifest.permissions.filter((permission) => oldGrants.includes(permission));
}

/**
 * Where an address points, in the terms a permission uses, or null when no
 * permission could cover it:
 *
 * - `https://<host>/…` on the default port, for a named host;
 * - `http://127.0.0.1:<port>/…` (or `localhost`, `[::1]`) for a program on
 *   this computer;
 * - `http://<private IPv4>:<port>/…` for a device on the home network
 *   (`isPrivateLanAddress`). http only: home programs rarely have certificates.
 *
 * Anything else is null: another scheme, a name and password in the address,
 * https on another port, http to a named host, a public IP address, IPv6
 * other than `[::1]`, a host with a trailing dot, and one of the app's own
 * ports (`PLUGIN_RESERVED_PORTS`). `URL` has already lower-cased the host,
 * turned other scripts into `xn--` and folded every spelling of an IPv4
 * address into dotted form, so `LOCALHOST`, `127.1` and `2130706433` are the
 * loopback they reach, `192.168.276` and `0xc0a80114` are the `192.168.1.20`
 * they reach, and `localhost.evil.com` is a named host like any other.
 */
export function networkTargetOf(url: string | URL): PluginNetworkTarget | null {
	const target = targetOfAnyPort(url);
	return target && reservedPortOf(target) === null ? target : null;
}

function targetOfAnyPort(url: string | URL): PluginNetworkTarget | null {
	let parsed: URL;
	try {
		parsed = new URL(String(url));
	} catch {
		return null;
	}
	if (parsed.username !== "" || parsed.password !== "") return null;
	const host = parsed.hostname;
	if (parsed.protocol === "https:") {
		return parsed.port === "" && isPluginHostName(host) ? { kind: "host", host } : null;
	}
	if (parsed.protocol === "http:") {
		const port = parsed.port === "" ? 80 : Number(parsed.port);
		if (host === "127.0.0.1" || host === "localhost" || host === "[::1]") return { kind: "local", port };
		return isPrivateLanAddress(host) ? { kind: "lan", host, port } : null;
	}
	return null;
}

/**
 * An address as the one string a permission or a `sendTo` would name it by
 * (`networkTargetString`), or null when nothing could cover it.
 * `http://localhost:8188/prompt` is `local:8188`.
 */
export function networkTargetStringOf(url: string | URL): string | null {
	const target = networkTargetOf(url);
	return target ? networkTargetString(target) : null;
}

/**
 * Whether a plugin may send a request to this address: the manifest asks for
 * the host, and the user approved it. The main process asks this before the
 * first request and again for every redirect.
 *
 * The app's own fixed ports are never allowed, whatever the manifest and the
 * grants say. `reservedPorts` adds the ports the app picked when it started
 * (the asset server's), on this computer and at any home-network address.
 */
export function hostAllowed(
	manifest: Pick<PluginManifest, "permissions">,
	grants: readonly string[],
	url: string | URL,
	reservedPorts: readonly number[] = [],
): boolean {
	const target = networkTargetOf(url);
	if (!target) return false;
	if (target.kind !== "host" && reservedPorts.includes(target.port)) return false;
	const permission = networkPermissionFor(target);
	return manifest.permissions.includes(permission) && grants.includes(permission);
}

/** Whether a secret may be put into a request to this address: the address is in its `sendTo`. */
export function secretMaySendTo(secret: { sendTo: readonly string[] }, url: string | URL): boolean {
	const target = networkTargetStringOf(url);
	return target !== null && secret.sendTo.includes(target);
}

/**
 * A short stand-in for a plugin id inside a tool name: `[a-z0-9_]`, at most
 * 16 characters, the same every time. The end of the id is kept so a person
 * can tell whose tool it is, and a hash of the whole id keeps two plugins
 * with the same last word apart. Thirty-two bits is enough to avoid an
 * accident and not a determined copy, so the registry refuses a plugin whose
 * short id is already taken by another id.
 */
export function shortPluginId(id: string): string {
	let hash = 0x811c9dc5;
	for (let i = 0; i < id.length; i++) {
		hash ^= id.charCodeAt(i);
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	const word = id
		.slice(id.lastIndexOf(".") + 1)
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "_")
		.slice(0, 8)
		.replace(/^_+|_+$/g, "");
	const tail = hash.toString(36).padStart(7, "0");
	return word ? `${word}_${tail}` : `p${tail}`;
}

/** The name a plugin gives one of its tools: lower case, digits and `_`, 32 characters at most. */
export function isPluginToolName(value: unknown): value is string {
	return typeof value === "string" && TOOL_NAME.test(value);
}

/** Whether a value names a built-in part of the editor the way a manifest must: `panel.history`, `rail.training`, `settings.shortcuts`. */
export function isPluginBuiltinPart(value: unknown): value is string {
	return typeof value === "string" && PLUGIN_BUILTIN_PART.test(value);
}

/**
 * The built-in parts of the editor one plugin hides now.
 *
 * - `contributes.hides` count while the plugin is switched on, is not blocked
 *   and holds the `ui.builtins` grant.
 * - `contributes.panel.replaces` counts only while that plugin's own panel is
 *   open (`panelOpen`) and it also holds `ui.panel`: closing the plugin's
 *   panel always brings the built-in one back, so a person is never left
 *   without, say, an inspector.
 *
 * Switching the plugin off, or taking the grant back, empties the list. An id
 * this editor has no part for is passed on: the layout simply never asks for it.
 */
export function pluginHiddenParts(
	info: { enabled: boolean; grants: readonly string[]; contributes?: PluginContributes | null; blocked?: unknown },
	panelOpen: boolean,
): string[] {
	if (!info.enabled || info.blocked || !info.grants.includes(PLUGIN_BUILTINS_PERMISSION)) return [];
	const parts = new Set<string>();
	for (const part of info.contributes?.hides ?? []) if (isPluginBuiltinPart(part) && !PLUGIN_UNHIDEABLE_PARTS.includes(part)) parts.add(part);
	const replaces = info.contributes?.panel?.replaces;
	if (panelOpen && replaces && info.grants.includes("ui.panel") && isPluginBuiltinPart(replaces) && replaces.startsWith("panel.")) parts.add(replaces);
	return [...parts];
}

/** Every built-in part a plugin's manifest names, hidden now or not: for a row that says what it changes. */
export function pluginBuiltinParts(contributes: PluginContributes | null | undefined): { hides: string[]; replaces: string | null } {
	return { hides: [...(contributes?.hides ?? [])], replaces: contributes?.panel?.replaces ?? null };
}

/** A plugin tool as the AI sees it: `plugin_<short id>_<tool>`, 56 characters at most. */
export function pluginToolName(pluginId: string, tool: string): string {
	return `plugin_${shortPluginId(pluginId)}_${tool}`;
}

class Refusal extends Error {}

function refuse(sentence: string): never {
	throw new Refusal(sentence);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function onlyFields(value: Record<string, unknown>, known: readonly string[], where: string): void {
	for (const key of Object.keys(value)) {
		if (!known.includes(key)) refuse(`${where} has "${shown(key)}", which this version of Action Editor does not know. ${NEWER}`);
	}
}

/** A value quoted inside a sentence: short, and with nothing that could break the line. */
function shown(value: unknown): string {
	const text = typeof value === "string" ? value : JSON.stringify(value) ?? String(value);
	let clean = "";
	for (const char of text.slice(0, 60)) clean += plainCharacter(char) ? char : "?";
	return text.length > 60 ? `${clean}…` : clean;
}

/**
 * Text that will be shown in a prompt must stay on its line and read in the
 * order it was written: no control characters, no line breaks, and none of
 * the marks that reorder text (a name could otherwise add its own "verified"
 * line under the real one).
 */
function plainCharacter(char: string): boolean {
	const code = char.codePointAt(0) ?? 0;
	if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) return false;
	if (code === 0x2028 || code === 0x2029 || code === 0x200e || code === 0x200f || code === 0x061c) return false;
	if ((code >= 0x202a && code <= 0x202e) || (code >= 0x2066 && code <= 0x2069)) return false;
	return true;
}

function text(value: unknown, what: string, max: number): string {
	if (typeof value !== "string") refuse(`${what} must be text.`);
	const trimmed = value.trim();
	if (trimmed === "") refuse(`${what} is empty.`);
	if (trimmed.length > max) refuse(`${what} is longer than ${max} characters.`);
	for (const char of trimmed) {
		if (!plainCharacter(char)) refuse(`${what} has a line break or a hidden character in it.`);
	}
	return trimmed;
}

function list(value: unknown, what: string, max: number): unknown[] {
	const subject = what.charAt(0).toUpperCase() + what.slice(1);
	if (!Array.isArray(value)) refuse(`${subject} must be a list.`);
	if (value.length > max) refuse(`${subject} has more than ${max} entries.`);
	return value;
}

function labelledIds(value: unknown, what: string, max: number): PluginLabelledId[] {
	const seen = new Set<string>();
	return list(value, what, max).map((item) => {
		if (!isRecord(item)) refuse(`Each entry of ${what} must have an id and a label.`);
		onlyFields(item, ["id", "label"], `An entry of ${what}`);
		if (typeof item.id !== "string" || !ITEM_ID.test(item.id)) {
			refuse(`"${shown(item.id)}" in ${what} is not a usable id: use lower-case letters, digits, "-" and "_", starting with a letter.`);
		}
		if (seen.has(item.id)) refuse(`"${item.id}" is listed twice in ${what}.`);
		seen.add(item.id);
		return { id: item.id, label: text(item.label, `The label of "${item.id}" in ${what}`, PLUGIN_TEXT_MAX) };
	});
}

function readPermissions(value: unknown): PluginPermission[] {
	const out: PluginPermission[] = [];
	for (const item of list(value, "The permission list", PLUGIN_MAX_PERMISSIONS)) {
		if (typeof item !== "string") refuse("Each permission must be text.");
		if (item.startsWith("network:")) {
			const target = parseTargetAnyPort(item.slice("network:".length));
			if (!target && item.startsWith("network:lan:")) {
				refuse(
					`"${shown(item)}" does not name a device on a home network: write its address and port (network:lan:192.168.1.20:8188); the address must start with 10., 172.16. to 172.31. or 192.168.`,
				);
			}
			if (!target) {
				refuse(
					`"${shown(item)}" does not name one site: write the exact host in lower case (network:hooks.example.com), network:local:<port> for this computer, or network:lan:<address>:<port> for a device on your home network.`,
				);
			}
			const ownPort = reservedPortOf(target);
			if (ownPort !== null) refuse(`"${shown(item)}" names port ${ownPort}, which Action Editor itself uses, so a plugin cannot ask for it.`);
		} else if (!(PLUGIN_FIXED_PERMISSIONS as readonly string[]).includes(item)) {
			refuse(`This plugin asks for "${shown(item)}", which this version of Action Editor does not know. ${NEWER}`);
		}
		if (out.includes(item as PluginPermission)) refuse(`The permission "${item}" is listed twice.`);
		out.push(item as PluginPermission);
	}
	return out;
}

function readSecrets(value: unknown, permissions: readonly PluginPermission[]): PluginSecretSpec[] {
	const secrets = list(value, "The list of secrets", PLUGIN_MAX_SECRETS).map((item) => {
		if (!isRecord(item)) refuse("Each secret must have a name, a label and the hosts it is sent to.");
		onlyFields(item, ["name", "label", "sendTo"], "A secret");
		if (typeof item.name !== "string" || !SECRET_NAME.test(item.name)) {
			refuse(`"${shown(item.name)}" is not a usable name for a secret: use letters, digits and "_", starting with a letter.`);
		}
		const name = item.name;
		const label = text(item.label, `The label of the secret "${name}"`, PLUGIN_TEXT_MAX);
		const sendTo = list(item.sendTo, `The hosts the secret "${name}" is sent to`, PLUGIN_MAX_SEND_TO).map((host) => {
			if (typeof host !== "string" || !parseTargetAnyPort(host)) {
				refuse(
					`The secret "${name}" would be sent to "${shown(host)}", which is not an exact host name, local:<port> or lan:<address>:<port>.`,
				);
			}
			if (!permissions.includes(`network:${host}`)) {
				refuse(`The secret "${name}" would be sent to ${host}, which the plugin has not asked to contact (network:${host}).`);
			}
			return host;
		});
		if (sendTo.length === 0) refuse(`The secret "${name}" does not say where it is sent.`);
		if (new Set(sendTo).size !== sendTo.length) refuse(`The secret "${name}" lists a host twice.`);
		return { name, label, sendTo };
	});
	const names = secrets.map((secret) => secret.name.toLowerCase());
	if (new Set(names).size !== names.length) refuse("Two secrets have the same name.");
	if (secrets.length > 0 && !permissions.includes("secrets")) {
		refuse('This plugin lists secrets and has not asked for the "secrets" permission.');
	}
	return secrets;
}

function readMcpServers(value: unknown, permissions: readonly PluginPermission[], secrets: readonly PluginSecretSpec[]): PluginMcpServer[] {
	const servers = list(value, "The list of tool servers", PLUGIN_MAX_MCP_SERVERS).map((item) => {
		if (!isRecord(item)) refuse("Each tool server must have an address.");
		onlyFields(item, ["url", "secret"], "A tool server");
		const url = item.url;
		if (typeof url !== "string" || url.length > PLUGIN_URL_MAX) refuse("A tool server's address must be text, at most 2,048 characters.");
		let parsed: URL;
		try {
			parsed = new URL(url);
		} catch {
			return refuse(`"${shown(url)}" is not an address.`);
		}
		if (parsed.hash !== "" || /\s/.test(url)) refuse(`"${shown(url)}" is not a plain address: leave out spaces and anything after "#".`);
		const target = targetOfAnyPort(parsed);
		if (!target) {
			refuse(
				`A tool server's address must be https to a named host on the usual port, or http to a program on this computer or a device on your home network; "${shown(url)}" is none of these.`,
			);
		}
		const ownPort = reservedPortOf(target);
		if (ownPort !== null) refuse(`The tool server at ${parsed.host} is on port ${ownPort}, which Action Editor itself uses, so a plugin cannot reach it.`);
		const permission = networkPermissionFor(target);
		if (!permissions.includes(permission)) {
			refuse(`The tool server at ${parsed.host} is not in the permission list (${permission}).`);
		}
		const server: PluginMcpServer = { url };
		if (item.secret !== undefined) {
			const secret = secrets.find((candidate) => candidate.name === item.secret);
			if (!secret) refuse(`The tool server at ${parsed.host} names the secret "${shown(item.secret)}", which the plugin does not list.`);
			if (!secretMaySendTo(secret, parsed)) refuse(`The secret "${secret.name}" is not allowed to be sent to the tool server at ${parsed.host}.`);
			server.secret = secret.name;
		}
		return server;
	});
	if (servers.length === 0) refuse("The list of tool servers is empty.");
	if (new Set(servers.map((server) => server.url)).size !== servers.length) refuse("A tool server is listed twice.");
	return servers;
}

function finite(value: unknown, what: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) refuse(`${what} must be a number.`);
	return value;
}

/** What each type of setting takes besides its key, type, label and default. */
const CLIP_KIND_FIELD_TAKES: Record<string, readonly string[]> = {
	number: ["min", "max", "step", "unit"],
	text: ["maxLength"],
	boolean: [],
	color: ["allowNone"],
	choice: ["options"],
};

function readClipKindField(item: unknown, where: string): PluginClipKindField {
	if (!isRecord(item)) refuse(`Each setting of ${where} must have a key, a type and a label.`);
	const key = item.key;
	if (typeof key !== "string" || !FIELD_KEY.test(key)) {
		refuse(`"${shown(key)}" in ${where} is not a usable key: use letters, digits and "_", starting with a letter, at most 32.`);
	}
	const label = text(item.label, `The label of "${key}" in ${where}`, PLUGIN_TEXT_MAX);
	const at = `"${key}" in ${where}`;
	onlyFields(item, ["key", "type", "label", "default", "min", "max", "step", "unit", "maxLength", "allowNone", "options"], `The setting ${at}`);
	const takes = CLIP_KIND_FIELD_TAKES[String(item.type)];
	const stray = takes ? Object.keys(item).find((name) => !["key", "type", "label", "default", ...takes].includes(name)) : undefined;
	if (stray) refuse(`The setting ${at} has "${stray}", which a ${String(item.type)} setting does not take.`);
	switch (item.type) {
		case "number": {
			const field: PluginClipKindField = { key, type: "number", label, default: finite(item.default, `The default of ${at}`) };
			if (item.min !== undefined) field.min = finite(item.min, `The min of ${at}`);
			if (item.max !== undefined) field.max = finite(item.max, `The max of ${at}`);
			if (item.step !== undefined) {
				field.step = finite(item.step, `The step of ${at}`);
				if (field.step <= 0) refuse(`The step of ${at} must be above 0.`);
			}
			if (item.unit !== undefined) field.unit = text(item.unit, `The unit of ${at}`, 8);
			if (field.min !== undefined && field.max !== undefined && field.min > field.max) refuse(`The min of ${at} is above its max.`);
			if ((field.min !== undefined && field.default < field.min) || (field.max !== undefined && field.default > field.max)) {
				refuse(`The default of ${at} is outside its min and max.`);
			}
			return field;
		}
		case "text": {
			if (typeof item.default !== "string") refuse(`The default of ${at} must be text.`);
			const field: PluginClipKindField = { key, type: "text", label, default: item.default };
			if (item.maxLength !== undefined) {
				const max = item.maxLength;
				if (typeof max !== "number" || !Number.isInteger(max) || max < 1 || max > 2000) refuse(`The maxLength of ${at} must be a whole number from 1 to 2000.`);
				field.maxLength = max;
			}
			if (item.default.length > (field.maxLength ?? 2000)) refuse(`The default of ${at} is longer than it may be.`);
			return field;
		}
		case "boolean":
			if (typeof item.default !== "boolean") refuse(`The default of ${at} must be true or false.`);
			return { key, type: "boolean", label, default: item.default };
		case "color": {
			if (typeof item.default !== "string" || !HEX_COLOR.test(item.default)) refuse(`The default of ${at} must be a colour such as "#ff8800".`);
			const field: PluginClipKindField = { key, type: "color", label, default: item.default };
			if (item.allowNone !== undefined) {
				if (typeof item.allowNone !== "boolean") refuse(`allowNone of ${at} must be true or false.`);
				field.allowNone = item.allowNone;
			}
			return field;
		}
		case "choice": {
			const seen = new Set<string>();
			const options = list(item.options, `the choices of ${at}`, PLUGIN_MAX_CLIP_KIND_OPTIONS).map((option) => {
				if (!isRecord(option)) refuse(`Each choice of ${at} must have a value and a label.`);
				onlyFields(option, ["value", "label"], `A choice of ${at}`);
				const value = text(option.value, `A choice's value in ${at}`, PLUGIN_TEXT_MAX);
				if (seen.has(value)) refuse(`"${value}" is a choice of ${at} twice.`);
				seen.add(value);
				return { value, label: text(option.label, `The label of the choice "${value}" in ${at}`, PLUGIN_TEXT_MAX) };
			});
			if (options.length === 0) refuse(`${at} has no choices.`);
			if (typeof item.default !== "string" || !seen.has(item.default)) refuse(`The default of ${at} must be one of its choices.`);
			return { key, type: "choice", label, default: item.default, options };
		}
		default:
			return refuse(`The setting ${at} has the type "${shown(item.type)}"; use number, text, boolean, color or choice.`);
	}
}

function readClipKinds(value: unknown, pluginId: string): PluginClipKindSpec[] {
	const seen = new Set<string>();
	return list(value, "the clip kinds", PLUGIN_MAX_CLIP_KINDS).map((item) => {
		if (!isRecord(item)) refuse("Each clip kind must have an id, a label and its settings.");
		onlyFields(item, ["id", "label", "version", "fields", "defaultDuration", "defaultScale"], "A clip kind");
		const id = item.id;
		if (typeof id !== "string" || !CLIP_KIND_NAME.test(id)) {
			refuse(`"${shown(id)}" is not a usable clip kind id: use lower-case letters, digits and "-", starting with a letter, at most 32.`);
		}
		if (seen.has(id)) refuse(`The clip kind "${id}" is listed twice.`);
		seen.add(id);
		if (pluginClipKindId(pluginId, id).length > CLIP_KIND_ID_MAX) {
			refuse(`The plugin's id and the clip kind "${id}" are too long together: the two may take ${CLIP_KIND_ID_MAX - 8} characters.`);
		}
		const where = `the clip kind "${id}"`;
		const spec: PluginClipKindSpec = { id, label: text(item.label, `The label of ${where}`, PLUGIN_TEXT_MAX), version: 1, fields: [] };
		if (item.version !== undefined) {
			const v = item.version;
			if (typeof v !== "number" || !Number.isInteger(v) || v < 1 || v > 1_000_000) refuse(`The version of ${where} must be a whole number of 1 or more.`);
			spec.version = v;
		}
		const keys = new Set<string>();
		spec.fields = list(item.fields ?? [], `the settings of ${where}`, PLUGIN_MAX_CLIP_KIND_FIELDS).map((field) => {
			const read = readClipKindField(field, where);
			if (keys.has(read.key)) refuse(`The setting "${read.key}" is listed twice in ${where}.`);
			keys.add(read.key);
			return read;
		});
		if (item.defaultDuration !== undefined) {
			const d = finite(item.defaultDuration, `The defaultDuration of ${where}`);
			if (d < 0.1 || d > 3600) refuse(`The defaultDuration of ${where} must be from 0.1 to 3600 seconds.`);
			spec.defaultDuration = d;
		}
		if (item.defaultScale !== undefined) {
			const scale = item.defaultScale;
			if (!isRecord(scale)) refuse(`The defaultScale of ${where} must be { "x": …, "y": … }.`);
			onlyFields(scale, ["x", "y"], `The defaultScale of ${where}`);
			const x = finite(scale.x, `defaultScale.x of ${where}`);
			const y = finite(scale.y, `defaultScale.y of ${where}`);
			if (x <= 0 || x > 1 || y <= 0 || y > 1) refuse(`Each side of the defaultScale of ${where} must be above 0 and at most 1.`);
			spec.defaultScale = { x, y };
		}
		return spec;
	});
}

/** A value that is an object of plain data and small: a look's `style`, an animation's `spec`. A copy is answered. */
function plainData(value: unknown, what: string, maxChars: number): Record<string, unknown> {
	if (!isRecord(value)) refuse(`${what} must be an object.`);
	let json: string | undefined;
	try {
		json = JSON.stringify(value);
	} catch {
		json = undefined;
	}
	if (json === undefined) refuse(`${what} must be plain data.`);
	if (json.length > maxChars) refuse(`${what} is larger than ${maxChars} characters.`);
	return JSON.parse(json) as Record<string, unknown>;
}

/** The `name` and `label` every named entry of a data list has. The name is checked like a clip kind's id. */
function namedEntry(item: Record<string, unknown>, what: string, seen: Set<string>, pluginId: string): { name: string; label: string } {
	const name = item.name;
	if (typeof name !== "string" || !CLIP_KIND_NAME.test(name)) {
		refuse(`"${shown(name)}" in ${what} is not a usable name: use lower-case letters, digits and "-", starting with a letter, at most 32.`);
	}
	if (seen.has(name)) refuse(`"${name}" is listed twice in ${what}.`);
	seen.add(name);
	if (pluginContributionId(pluginId, name).length > CLIP_KIND_ID_MAX) {
		refuse(`The plugin's id and the name "${name}" in ${what} are too long together: the two may take ${CLIP_KIND_ID_MAX - 8} characters.`);
	}
	return { name, label: text(item.label, `The label of "${name}" in ${what}`, PLUGIN_TEXT_MAX) };
}

function readCaptionStyles(value: unknown, pluginId: string): PluginCaptionStyleSpec[] {
	const seen = new Set<string>();
	return list(value, "the caption looks", PLUGIN_MAX_CAPTION_STYLES).map((item) => {
		if (!isRecord(item)) refuse("Each caption look must have a name, a label and a style.");
		onlyFields(item, ["name", "label", "style"], "A caption look");
		const named = namedEntry(item, "the caption looks", seen, pluginId);
		return { ...named, style: plainData(item.style, `The style of the caption look "${named.name}"`, PLUGIN_CONTRIBUTION_MAX_CHARS) };
	});
}

function readDeclaredSpecs(value: unknown, what: string, max: number, pluginId: string): PluginDeclaredSpec[] {
	const seen = new Set<string>();
	return list(value, what, max).map((item) => {
		if (!isRecord(item)) refuse(`Each entry of ${what} must have a name, a label and a spec.`);
		onlyFields(item, ["name", "label", "spec"], `A described entry of ${what}`);
		const named = namedEntry(item, what, seen, pluginId);
		return { ...named, spec: plainData(item.spec, `The spec of "${named.name}" in ${what}`, PLUGIN_CONTRIBUTION_MAX_CHARS) };
	});
}

/**
 * `contributes.llmBackends`: shape, count and size. What a model's id and label may hold is
 * `parsePluginLLMBackend`'s to say (lib/llm/backends/plugin-backend.ts), when the plugin is switched on.
 */
function readLLMBackends(value: unknown, pluginId: string): PluginLLMBackendSpec[] {
	const what = "the AI backends";
	const seen = new Set<string>();
	return list(value, what, PLUGIN_MAX_LLM_BACKENDS).map((item) => {
		if (!isRecord(item)) refuse("Each AI backend must have a name, a label and its models.");
		onlyFields(item, ["name", "label", "models"], "An AI backend");
		const named = namedEntry(item, what, seen, pluginId);
		if (named.label.length > PLUGIN_MAX_LLM_LABEL) refuse(`The label of "${named.name}" in ${what} is longer than ${PLUGIN_MAX_LLM_LABEL} characters.`);
		const where = `the AI backend "${named.name}"`;
		const ids = new Set<string>();
		const models = list(item.models, `the models of ${where}`, PLUGIN_MAX_LLM_MODELS).map((model) => {
			if (!isRecord(model)) refuse(`Each model of ${where} must have an id and a label.`);
			onlyFields(model, ["id", "label", "contextTokens"], `A model of ${where}`);
			const id = model.id;
			if (typeof id !== "string" || id === "" || id.length > 40) refuse(`"${shown(id)}" is not a usable model id in ${where}: text, at most 40 characters.`);
			if (ids.has(id)) refuse(`The model "${shown(id)}" is listed twice in ${where}.`);
			ids.add(id);
			const read: PluginLLMBackendSpec["models"][number] = { id, label: text(model.label, `The label of the model "${shown(id)}" in ${where}`, PLUGIN_MAX_LLM_LABEL) };
			if (model.contextTokens !== undefined) {
				const tokens = model.contextTokens;
				if (typeof tokens !== "number" || !Number.isInteger(tokens) || tokens < 1) refuse(`The contextTokens of the model "${shown(id)}" in ${where} must be a whole number.`);
				read.contextTokens = tokens;
			}
			return read;
		});
		if (models.length === 0) refuse(`${where.charAt(0).toUpperCase()}${where.slice(1)} lists no models.`);
		return { ...named, models };
	});
}

function readFonts(value: unknown): PluginFontSpec[] {
	const seen = new Set<string>();
	return list(value, "the fonts", PLUGIN_MAX_FONTS).map((item) => {
		if (!isRecord(item)) refuse("Each font must have a family and the address of its file.");
		onlyFields(item, ["family", "src"], "A font");
		const family = text(item.family, "A font's family", FONT_FAMILY_MAX);
		if (seen.has(family.toLowerCase())) refuse(`The font "${family}" is listed twice.`);
		seen.add(family.toLowerCase());
		const src = item.src;
		if (typeof src !== "string" || src.length > PLUGIN_URL_MAX) refuse(`The address of the font "${family}" must be text, at most 2,048 characters.`);
		let parsed: URL | null = null;
		try {
			parsed = new URL(src);
		} catch {
			parsed = null;
		}
		// https and nothing else: a file any renderer can fetch, never one inside the plugin or on this computer.
		if (!parsed || parsed.protocol !== "https:" || parsed.username !== "" || parsed.password !== "" || /\s/.test(src)) {
			refuse(`The address of the font "${family}" must be a plain https address; "${shown(src)}" is not one.`);
		}
		return { family, src };
	});
}

/** Text a stream destination shows that may be empty (a key page, a placeholder). */
function optionalLine(value: unknown, what: string, max: number): string {
	if (typeof value !== "string") refuse(`${what} must be text.`);
	return value.trim() === "" ? "" : text(value, what, max);
}

function readStreamDestinations(value: unknown, pluginId: string): PluginStreamDestinationSpec[] {
	const seen = new Set<string>();
	const what = "the stream destinations";
	return list(value, what, PLUGIN_MAX_STREAM_DESTINATIONS).map((item) => {
		if (!isRecord(item)) refuse("Each stream destination must have a name, a label, its server and where its key is found.");
		onlyFields(item, ["name", "label", "ingest", "keyHelp", "limits"], "A stream destination");
		const named = namedEntry(item, what, seen, pluginId);
		const at = `the stream destination "${named.name}"`;
		const ingest = item.ingest;
		if (!isRecord(ingest)) refuse(`The ingest of ${at} must be { "url": …, "protocol": …, "requiresTls": … }.`);
		onlyFields(ingest, ["url", "protocol", "requiresTls"], `The ingest of ${at}`);
		if (typeof ingest.protocol !== "string" || ingest.protocol.length > 8) refuse(`The protocol of ${at} must be "rtmp" or "rtmps".`);
		if (typeof ingest.requiresTls !== "boolean") refuse(`requiresTls of ${at} must be true or false.`);
		const keyHelp = item.keyHelp;
		if (!isRecord(keyHelp)) refuse(`The keyHelp of ${at} must be { "label": …, "whereToFindUrl": …, "placeholder": … }.`);
		onlyFields(keyHelp, ["label", "whereToFindUrl", "placeholder"], `The keyHelp of ${at}`);
		const spec: PluginStreamDestinationSpec = {
			...named,
			ingest: { url: optionalLine(ingest.url, `The server address of ${at}`, PLUGIN_URL_MAX), protocol: ingest.protocol, requiresTls: ingest.requiresTls },
			keyHelp: {
				label: text(keyHelp.label, `The key's label in ${at}`, PLUGIN_TEXT_MAX),
				whereToFindUrl: optionalLine(keyHelp.whereToFindUrl, `The key page of ${at}`, PLUGIN_URL_MAX),
				placeholder: optionalLine(keyHelp.placeholder, `The key's placeholder in ${at}`, PLUGIN_TEXT_MAX),
			},
		};
		if (item.limits !== undefined) {
			const limits = item.limits;
			if (!isRecord(limits)) refuse(`The limits of ${at} must be an object.`);
			onlyFields(limits, ["maxBitrateKbps", "maxResolution", "keyframeSeconds"], `The limits of ${at}`);
			spec.limits = {};
			if (limits.maxBitrateKbps !== undefined) {
				spec.limits.maxBitrateKbps = finite(limits.maxBitrateKbps, `maxBitrateKbps of ${at}`);
				if (spec.limits.maxBitrateKbps <= 0 || spec.limits.maxBitrateKbps > 1_000_000) refuse(`maxBitrateKbps of ${at} must be above 0.`);
			}
			if (limits.maxResolution !== undefined) {
				if (typeof limits.maxResolution !== "string" || !/^[1-9]\d{1,4}x[1-9]\d{1,4}$/.test(limits.maxResolution)) refuse(`maxResolution of ${at} must be written like 1920x1080.`);
				spec.limits.maxResolution = limits.maxResolution;
			}
			if (limits.keyframeSeconds !== undefined) {
				spec.limits.keyframeSeconds = finite(limits.keyframeSeconds, `keyframeSeconds of ${at}`);
				if (spec.limits.keyframeSeconds <= 0 || spec.limits.keyframeSeconds > 60) refuse(`keyframeSeconds of ${at} must be above 0 and at most 60.`);
			}
		}
		return spec;
	});
}

/**
 * `contributes.presets`: lists of presets by family. Which families there are, and what a preset of
 * each holds, is the pack's own parser's to say (lib/presets/pack.ts) when the plugin is switched on.
 */
function readPresets(value: unknown, pluginId: string): Record<string, unknown[]> {
	if (!isRecord(value)) refuse("The presets must be an object with a list for each family, such as filterLooks.");
	if (pluginId.length > PLUGIN_PRESETS_ID_MAX) refuse(`The plugin's id is too long to add presets: it may take ${PLUGIN_PRESETS_ID_MAX} characters.`);
	const families = Object.keys(value);
	if (families.length > PLUGIN_MAX_PRESET_FAMILIES) refuse(`The presets have more than ${PLUGIN_MAX_PRESET_FAMILIES} families.`);
	const out: Record<string, unknown[]> = {};
	for (const family of families) {
		if (!FIELD_KEY.test(family)) refuse(`"${shown(family)}" is not a family of presets.`);
		const entries = list(value[family], `the presets in ${family}`, PLUGIN_MAX_PRESETS_PER_FAMILY);
		out[family] = entries.map((entry) => plainData(entry, `A preset in ${family}`, PLUGIN_CONTRIBUTIONS_MAX_CHARS));
	}
	return out;
}

function readContributes(
	value: unknown,
	permissions: readonly PluginPermission[],
	secrets: readonly PluginSecretSpec[],
	pluginId: string,
): PluginContributes {
	// The one list of keys `contributes` takes. A new key: the header's "To add a key under `contributes`".
	if (!isRecord(value)) refuse('"contributes" must be an object.');
	if ("tools" in value) refuse("Tools for the AI are registered by the plugin when it runs; they are not listed in plugin.json.");
	onlyFields(
		value,
		[
			"exportDestinations",
			"commands",
			"panel",
			"mcpServers",
			"clipKinds",
			"hides",
			"captionStyles",
			"presets",
			"fonts",
			"streamDestinations",
			"textAnimations",
			"captionAnimations",
			"transitions",
			"llmBackends",
		],
		'"contributes"',
	);
	const out: PluginContributes = {};
	if (value.exportDestinations !== undefined) {
		out.exportDestinations = labelledIds(value.exportDestinations, "the export destinations", PLUGIN_MAX_EXPORT_DESTINATIONS);
		if (out.exportDestinations.length > 0 && !permissions.includes("export.receive")) {
			refuse('This plugin adds an export destination and has not asked for the "export.receive" permission.');
		}
	}
	if (value.commands !== undefined) out.commands = labelledIds(value.commands, "the commands", PLUGIN_MAX_COMMANDS);
	if (value.panel !== undefined) {
		if (!isRecord(value.panel)) refuse("The panel must have a label.");
		onlyFields(value.panel, ["label", "replaces"], "The panel");
		out.panel = { label: text(value.panel.label, "The panel's label", PLUGIN_TEXT_MAX) };
		if (!permissions.includes("ui.panel")) refuse('This plugin adds a panel and has not asked for the "ui.panel" permission.');
		if (value.panel.replaces !== undefined) {
			const replaces = value.panel.replaces;
			if (!isPluginBuiltinPart(replaces) || !replaces.startsWith("panel.")) {
				refuse(`The panel cannot replace "${shown(replaces)}": name one of the editor's side panels, written like panel.history.`);
			}
			if (!permissions.includes(PLUGIN_BUILTINS_PERMISSION)) {
				refuse('This plugin\'s panel replaces a built-in panel and it has not asked for the "ui.builtins" permission.');
			}
			out.panel.replaces = replaces;
		}
	}
	if (value.hides !== undefined) {
		const hides = list(value.hides, "the list of hidden parts", PLUGIN_MAX_HIDES).map((part) => {
			if (!isPluginBuiltinPart(part)) {
				refuse(`"${shown(part)}" is not a part of the editor a plugin can hide: write it like panel.history, rail.training or settings.shortcuts.`);
			}
			if (PLUGIN_UNHIDEABLE_PARTS.includes(part)) refuse(`A plugin cannot hide ${part}: it is where a person switches the plugin off.`);
			return part;
		});
		if (new Set(hides).size !== hides.length) refuse("A part of the editor is listed twice in the list of hidden parts.");
		if (hides.length > 0 && !permissions.includes(PLUGIN_BUILTINS_PERMISSION)) {
			refuse('This plugin hides built-in parts of the editor and has not asked for the "ui.builtins" permission.');
		}
		out.hides = hides;
	}
	if (value.mcpServers !== undefined) out.mcpServers = readMcpServers(value.mcpServers, permissions, secrets);
	if (value.clipKinds !== undefined) {
		out.clipKinds = readClipKinds(value.clipKinds, pluginId);
		if (out.clipKinds.length > 0 && !permissions.includes("clips.kinds")) {
			refuse('This plugin adds a clip kind and has not asked for the "clips.kinds" permission.');
		}
	}
	// AI backends the plugin's page answers. Its own permission: the plugin is sent what the person asks.
	if (value.llmBackends !== undefined) {
		out.llmBackends = readLLMBackends(value.llmBackends, pluginId);
		if (out.llmBackends.length > 0 && !permissions.includes(PLUGIN_AI_BACKEND_PERMISSION)) {
			refuse(`This plugin adds an AI backend and has not asked for the "${PLUGIN_AI_BACKEND_PERMISSION}" permission.`);
		}
	}
	// Data for the editor's registries (PLUGIN_DATA_CONTRIBUTIONS). Shape, count and size here; the
	// registries' own parsers read what is inside when the plugin is switched on.
	if (value.captionStyles !== undefined) out.captionStyles = readCaptionStyles(value.captionStyles, pluginId);
	if (value.presets !== undefined) out.presets = readPresets(value.presets, pluginId);
	if (value.fonts !== undefined) out.fonts = readFonts(value.fonts);
	if (value.streamDestinations !== undefined) out.streamDestinations = readStreamDestinations(value.streamDestinations, pluginId);
	if (value.textAnimations !== undefined) out.textAnimations = readDeclaredSpecs(value.textAnimations, "the text animations", PLUGIN_MAX_TEXT_ANIMATIONS, pluginId);
	if (value.captionAnimations !== undefined) {
		out.captionAnimations = readDeclaredSpecs(value.captionAnimations, "the caption animations", PLUGIN_MAX_CAPTION_ANIMATIONS, pluginId);
	}
	if (value.transitions !== undefined) out.transitions = readDeclaredSpecs(value.transitions, "the transitions", PLUGIN_MAX_TRANSITIONS, pluginId);
	const data = PLUGIN_DATA_CONTRIBUTIONS.filter((key) => out[key] !== undefined);
	if (data.length > 0) {
		if (!permissions.includes(PLUGIN_PRESETS_PERMISSION)) {
			refuse(`This plugin adds to the editor's menus ("${data[0]}") and has not asked for the "${PLUGIN_PRESETS_PERMISSION}" permission.`);
		}
		const size = data.reduce((sum, key) => sum + JSON.stringify(out[key]).length, 0);
		if (size > PLUGIN_CONTRIBUTIONS_MAX_CHARS) {
			refuse(`What this plugin adds to the editor's menus is larger than ${PLUGIN_CONTRIBUTIONS_MAX_CHARS} characters in plugin.json.`);
		}
	}
	return out;
}

/** What a tool server may ask for. It has no code, so nothing else could be used. A subset of PLUGIN_FIXED_PERMISSIONS, kept by hand. */
const TOOL_SERVER_PERMISSIONS: readonly string[] = ["secrets", "director.tools"];

function read(json: unknown, options: PluginManifestOptions): PluginManifest {
	if (!isRecord(json)) refuse("plugin.json must be an object.");

	// First, so a plugin made for a later interface says so before anything
	// else about it looks wrong.
	const apiVersion = json.apiVersion;
	if (typeof apiVersion !== "number" || !Number.isInteger(apiVersion) || apiVersion < 1) {
		refuse('plugin.json must say which plugin interface it was written for ("apiVersion": 1).');
	}
	if (apiVersion > Math.max(...PLUGIN_API_VERSIONS)) refuse("This plugin needs a newer Action Editor.");
	if (!PLUGIN_API_VERSIONS.includes(apiVersion)) refuse(`This plugin was written for plugin interface ${apiVersion}, which this Action Editor no longer runs.`);

	onlyFields(
		json,
		["id", "name", "version", "apiVersion", "author", "description", "icon", "main", "permissions", "secrets", "contributes"],
		"plugin.json",
	);

	if (!isPluginId(json.id)) {
		refuse(
			`The plugin's id "${shown(json.id)}" is not usable: write it like com.example.my-plugin, in lower-case letters, digits and "-", with a dot between the parts.`,
		);
	}
	if (isReservedPluginId(json.id) && options.bundled !== true) {
		refuse(`The plugin's id "${shown(json.id)}" starts with a name kept for Action Editor's own plugins. Use a name of your own, such as com.example.my-plugin.`);
	}
	if (json.id.startsWith(TOOL_SERVER_ID_PREFIX) !== (options.toolServer === true)) {
		refuse(
			options.toolServer === true
				? `A tool server's id must start with ${TOOL_SERVER_ID_PREFIX}, and "${shown(json.id)}" does not.`
				: `The plugin's id "${shown(json.id)}" starts with ${TOOL_SERVER_ID_PREFIX}, which is kept for tool servers added by their address. Use a name of your own, such as com.example.my-plugin.`,
		);
	}
	const manifest: PluginManifest = {
		id: json.id,
		name: text(json.name, "The plugin's name", PLUGIN_TEXT_MAX),
		version: isPluginVersion(json.version)
			? json.version
			: refuse(`The plugin's version "${shown(json.version)}" is not usable: write it like 1.0.0 or 1.0.0-beta.1.`),
		apiVersion,
		author: text(json.author, "The plugin's author", PLUGIN_TEXT_MAX),
		permissions: json.permissions === undefined ? [] : readPermissions(json.permissions),
		secrets: [],
		contributes: {},
	};
	if (json.description !== undefined) manifest.description = text(json.description, "The plugin's description", PLUGIN_DESCRIPTION_MAX);
	manifest.secrets = json.secrets === undefined ? [] : readSecrets(json.secrets, manifest.permissions);
	manifest.contributes = json.contributes === undefined ? {} : readContributes(json.contributes, manifest.permissions, manifest.secrets, manifest.id);

	if (json.icon !== undefined) {
		if (!isSafePluginPath(json.icon) || !["png", "jpg", "jpeg", "webp", "svg"].includes(pluginPathExtension(json.icon))) {
			refuse(`The plugin's icon "${shown(json.icon)}" must be a PNG, JPEG, WebP or SVG file inside the plugin.`);
		}
		manifest.icon = json.icon;
	}

	if (manifest.contributes.mcpServers) {
		// A tool server: an address and no code.
		if (json.main !== undefined) refuse("A tool server has no code of its own, so plugin.json must not name a page to load.");
		const { exportDestinations, commands, panel, clipKinds, hides } = manifest.contributes;
		if (exportDestinations?.length || commands?.length || panel || clipKinds?.length) {
			refuse("A tool server has no code of its own, so it cannot add commands, a panel, export destinations or clip kinds.");
		}
		if (hides?.length) refuse("A tool server has no code of its own, so it cannot hide parts of the editor.");
		if (PLUGIN_DATA_CONTRIBUTIONS.some((key) => manifest.contributes[key] !== undefined)) {
			refuse("A tool server only brings tools: looks, animations, transitions, fonts, presets and stream destinations belong in a plugin.");
		}
		if (manifest.contributes.llmBackends !== undefined) {
			refuse("A tool server has no code of its own, so it cannot answer AI requests: an AI backend belongs in a plugin.");
		}
		const unusable = manifest.permissions.find((permission) => !permission.startsWith("network:") && !TOOL_SERVER_PERMISSIONS.includes(permission));
		if (unusable) refuse(`A tool server has no code of its own, so it cannot use the "${unusable}" permission.`);
	} else {
		if (json.main === undefined) refuse('plugin.json must name the page the plugin loads ("main": "index.html").');
		if (!isSafePluginPath(json.main) || !json.main.endsWith(".html")) {
			refuse(`The plugin's page "${shown(json.main)}" must be an .html file inside the plugin, written as a plain path such as index.html.`);
		}
		manifest.main = json.main;
	}
	return manifest;
}

/**
 * Checks a parsed `plugin.json`. The answer is the manifest with every
 * optional list filled in, or one sentence saying why the app will not have it.
 *
 * `options.bundled` is only for a plugin shipped inside the app: it lets the
 * id start with `com.actioneditor.` or `com.contentrewardsai.`. Never pass it
 * for a file or a folder the user picked. `options.toolServer` is only for the
 * entry the app wrote for a tool server added by its address: its id is the
 * only kind that may (and must) start with `toolserver.`.
 */
export function parsePluginManifest(json: unknown, options: PluginManifestOptions = {}): PluginManifestResult {
	try {
		return { ok: true, manifest: read(json, options) };
	} catch (error) {
		if (error instanceof Refusal) return { ok: false, error: error.message };
		throw error;
	}
}

/** The same, from the file's text: its size is checked before it is parsed. */
export function parsePluginManifestText(source: string, options: PluginManifestOptions = {}): PluginManifestResult {
	if (source.length > PLUGIN_MANIFEST_MAX_BYTES) return { ok: false, error: "plugin.json is too large to be a plugin's description." };
	let json: unknown;
	try {
		json = JSON.parse(source.charCodeAt(0) === 0xfeff ? source.slice(1) : source);
	} catch {
		return { ok: false, error: "plugin.json is not valid JSON." };
	}
	return parsePluginManifest(json, options);
}
