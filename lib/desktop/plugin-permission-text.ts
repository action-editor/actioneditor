/**
 * The one table of sentences a plugin's permissions are worded by.
 *
 * `describePermission` (plugin-manifest.ts) says which kind a permission is
 * and the host or port it names; this says which message words it, and with
 * which values. The messages are in `lib/i18n/messages/<locale>/plugins.json`
 * under `permissions` (the sentence) and `targets` (the place alone, for the
 * list of hosts a plugin contacts), in every language.
 *
 * Two readers:
 * - the Plugins tab, through use-intl: `t(text.key, text.values)` with
 *   `useTranslations("plugins.permissions")`;
 * - the app's native prompt (desktop/src/plugins.ts), which has no use-intl:
 *   `fillPluginText(messages.permissions[text.key], text.values)`.
 *
 * So these messages take plain `{name}` values only, never plurals or
 * selects, and every value is a string (a port given as a number would be
 * written "8,188" by ICU).
 *
 * Pure, and safe in the page and in Node. Tested in
 * test/plugin-permission-text.test.ts: no permission without a sentence, in
 * any language.
 */

import { describePermission, type PluginPermissionDescription } from "./plugin-manifest";

/** The area file the messages are in, and the groups inside it. */
export const PLUGIN_TEXT_AREA = "plugins";
export const PLUGIN_PERMISSION_GROUP = "permissions";
export const PLUGIN_TARGET_GROUP = "targets";

type PermissionKind = PluginPermissionDescription["key"];

/**
 * `describePermission` key → message key under `plugins.permissions`. Message
 * keys cannot hold a dot (use-intl reads one as a step into a group).
 *
 * One entry per permission in PLUGIN_FIXED_PERMISSIONS (plugin-manifest.ts,
 * whose header lists everything a new permission touches): this table does
 * not compile without it. The message itself then goes under `permissions`
 * in lib/i18n/messages/<locale>/plugins.json for every locale; the test
 * fails for a locale that lacks it, or that has one this table does not name.
 * Do not word a permission anywhere else (a prompt, a tab): read this table.
 */
export const PLUGIN_PERMISSION_MESSAGES = {
	"project.read": "projectRead",
	"project.write": "projectWrite",
	"media.read": "mediaRead",
	"media.import": "mediaImport",
	"export.receive": "exportReceive",
	"director.tools": "directorTools",
	"ui.panel": "uiPanel",
	secrets: "secrets",
	"llm.local": "llmLocal",
	"clips.kinds": "clipsKinds",
	"ui.builtins": "uiBuiltins",
	"editor.presets": "editorPresets",
	"ai.backend": "aiBackend",
	"account.files.read": "accountFilesRead",
	"account.files.write": "accountFilesWrite",
	"account.credits": "accountCredits",
	"account.post": "accountPost",
	"network.host": "networkHost",
	"network.local": "networkLocal",
	"network.lan": "networkLan",
} as const satisfies Record<PermissionKind, string>;

/** The sentence for a permission this app does not know. Takes `{permission}`. */
export const PLUGIN_PERMISSION_UNKNOWN = "unknown";

export type PluginPermissionMessageKey =
	| (typeof PLUGIN_PERMISSION_MESSAGES)[PermissionKind]
	| typeof PLUGIN_PERMISSION_UNKNOWN;

/** The values each sentence takes. A sentence with no entry takes none. */
export const PLUGIN_PERMISSION_VALUES: Partial<Record<PluginPermissionMessageKey, readonly string[]>> = {
	networkHost: ["host"],
	networkLocal: ["port"],
	networkLan: ["host", "port"],
	unknown: ["permission"],
};

/** `describePermission` key → message key under `plugins.targets`, for the network kinds. */
export const PLUGIN_TARGET_MESSAGES = {
	"network.host": "host",
	"network.local": "local",
	"network.lan": "lan",
} as const;

export type PluginTargetMessageKey = (typeof PLUGIN_TARGET_MESSAGES)[keyof typeof PLUGIN_TARGET_MESSAGES];

export const PLUGIN_TARGET_VALUES: Record<PluginTargetMessageKey, readonly string[]> = {
	host: ["host"],
	local: ["port"],
	lan: ["host", "port"],
};

export interface PluginText<Key extends string> {
	key: Key;
	values: Record<string, string>;
}

function valuesOf(described: PluginPermissionDescription): Record<string, string> {
	const values: Record<string, string> = {};
	if ("host" in described) values.host = described.host;
	if ("port" in described) values.port = String(described.port);
	return values;
}

/** Which sentence words this permission, and its values. Never null: an unknown one gets the `unknown` sentence. */
export function pluginPermissionText(permission: string): PluginText<PluginPermissionMessageKey> {
	const described = describePermission(permission);
	if (!described) return { key: PLUGIN_PERMISSION_UNKNOWN, values: { permission } };
	return { key: PLUGIN_PERMISSION_MESSAGES[described.key], values: valuesOf(described) };
}

/** The place a network permission reaches, worded alone; null for a permission that reaches nowhere. */
export function pluginTargetText(permission: string): PluginText<PluginTargetMessageKey> | null {
	const described = describePermission(permission);
	if (!described || !(described.key in PLUGIN_TARGET_MESSAGES)) return null;
	return { key: PLUGIN_TARGET_MESSAGES[described.key as keyof typeof PLUGIN_TARGET_MESSAGES], values: valuesOf(described) };
}

/**
 * Put the values into a message, for a reader without use-intl. Only plain
 * `{name}` places are filled, which is all these messages have.
 */
export function fillPluginText(message: string, values: Record<string, string>): string {
	return message.replace(/\{(\w+)\}/g, (whole, name: string) => (Object.hasOwn(values, name) ? values[name] : whole));
}
