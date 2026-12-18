/**
 * The words of the app's own prompt for switching a plugin on
 * (desktop/src/plugins.ts, `askToEnable`), in the language the editor is
 * shown in.
 *
 * The prompt is a native dialog, drawn by the app and not by a page, so it
 * has no use-intl. It reads the same message files the Plugins tab does
 * (`lib/i18n/messages/<locale>/plugins.json`): each permission's sentence
 * comes from the one table in ./plugin-permission-text.ts, and the lines
 * around them from the `prompt` group. A message a language lacks is shown
 * in English, as on the page.
 *
 * For the app's main process only: it holds every language's file, which a
 * page must not bundle. Pure, and tested in test/plugin-permission-text.test.ts.
 */
import en from "../i18n/messages/en/plugins.json";
import es from "../i18n/messages/es/plugins.json";
import fr from "../i18n/messages/fr/plugins.json";
import hi from "../i18n/messages/hi/plugins.json";
import it from "../i18n/messages/it/plugins.json";
import ja from "../i18n/messages/ja/plugins.json";
import pt from "../i18n/messages/pt/plugins.json";
import zh from "../i18n/messages/zh/plugins.json";
import { DEFAULT_LOCALE, type Locale } from "../i18n/locales";
import { fillPluginText, pluginPermissionText, pluginTargetText } from "./plugin-permission-text";

type PluginMessages = typeof en;

const MESSAGES: Record<Locale, Partial<PluginMessages>> = { en, es, fr, it, pt, hi, ja, zh };

type Group = "prompt" | "permissions" | "secretPrompt" | "targets" | "dialogs" | "accountConfirm";

/** One message, in this language or else in English. */
function message<G extends Group>(locale: Locale, group: G, key: keyof PluginMessages[G]): string {
	const own = (MESSAGES[locale]?.[group] as Record<string, unknown> | undefined)?.[key as string];
	if (typeof own === "string" && own) return own;
	return (MESSAGES[DEFAULT_LOCALE] as PluginMessages)[group][key] as string;
}

export interface PluginPromptInput {
	name: string;
	author: string;
	version: string;
	/** Loaded from a developer's folder: its code can change without a new prompt. */
	folder: boolean;
	/** A tool server: the address it is reached at. It has no code, and the prompt says so. */
	server?: string | null;
	/** Its files are not the ones last approved. */
	filesChanged: boolean;
	/**
	 * Downloaded from a link or a directory (D38): the address, and the site
	 * whose directory approved it (null for a plain link). `actionEditor` is
	 * true when that site is ours, which reviews by hand (D31); any other
	 * site gets the warning (D33).
	 */
	origin?: { url: string; site: string | null; actionEditor: boolean } | null;
	/** What it asks for now, and whether each was approved before (lib/desktop/plugin-registry.ts, `permissionsToApprove`). */
	asks: readonly { permission: string; approvedBefore: boolean }[];
}

export interface PluginPromptText {
	message: string;
	detail: string;
	/** In the dialog's order: refusing comes first and is the default. */
	buttons: [dontAllow: string, allow: string];
}

/** One permission as the prompt and the Plugins tab word it. */
export function pluginPermissionSentence(locale: Locale, permission: string): string {
	const text = pluginPermissionText(permission);
	return fillPluginText(message(locale, "permissions", text.key), text.values);
}

export function pluginPromptText(locale: Locale, input: PluginPromptInput): PluginPromptText {
	const say = (key: keyof PluginMessages["prompt"], values: Record<string, string> = {}) => fillPluginText(message(locale, "prompt", key), values);
	const lines = [input.server ? say("serverByline", { url: input.server }) : say("byline", { author: input.author, version: input.version })];
	if (input.origin) {
		lines.push(say("downloadedFrom", { url: input.origin.url }));
		if (!input.origin.site) lines.push(say("notReviewed"));
		else if (input.origin.actionEditor) lines.push(say("actionEditorApproved"));
		else lines.push(say("siteApproved", { site: new URL(input.origin.site).host }));
	}
	if (input.folder) lines.push(say("folder"));
	if (input.filesChanged) lines.push(say("changed"));
	lines.push("");
	if (input.asks.length === 0) {
		const none = MESSAGES[locale]?.permissionsNone;
		lines.push(typeof none === "string" && none ? none : en.permissionsNone);
	} else {
		// "(new)" only when the list mixes old and new: on a first approval everything is new.
		const anyBefore = input.asks.some((ask) => ask.approvedBefore);
		lines.push(say("willBeAbleTo"));
		for (const ask of input.asks) {
			const sentence = pluginPermissionSentence(locale, ask.permission);
			lines.push(`  •  ${anyBefore && !ask.approvedBefore ? say("newPermission", { permission: sentence }) : sentence}`);
		}
		// D42: in a signed-in editor these write the account's template and storage.
		if (input.asks.some((ask) => ask.permission === "project.write" || ask.permission === "media.import")) lines.push("", say("accountSaves"));
	}
	lines.push("", say(input.server ? "serverFooter" : "footer"));
	return {
		message: say(input.server ? "serverTitle" : "title", { name: input.name }),
		detail: lines.join("\n"),
		buttons: [say("dontAllow"), say("allow")],
	};
}

export interface PluginAccountConfirmInput {
	/** The plugin's name. */
	name: string;
	permission: "account.files.read" | "account.files.write" | "account.credits" | "account.post";
	/** The account tool it runs, or the name of the file it saves. */
	tool?: string;
	file?: string;
}

/**
 * The words of the confirm before a plugin's account call (stage P5, D40),
 * when the site asks for one: what it wants to do, in the app's own words.
 */
export function pluginAccountConfirmText(locale: Locale, input: PluginAccountConfirmInput): PluginPromptText {
	const say = (key: keyof PluginMessages["accountConfirm"], values: Record<string, string> = {}) =>
		fillPluginText(message(locale, "accountConfirm", key), values);
	const what =
		input.permission === "account.files.read"
			? say("filesRead")
			: input.permission === "account.files.write"
				? say("filesWrite", { file: input.file ?? "" })
				: say(input.permission === "account.credits" ? "credits" : "post", { tool: input.tool ?? "" });
	return {
		message: say("title", { name: input.name }),
		detail: `${what}\n\n${say("why")}`,
		buttons: [say("dontAllow"), say("allow")],
	};
}

export interface SecretPromptInput {
	/** The plugin's name, from its manifest. */
	name: string;
	/** What the manifest calls the key ("Webhook token"). */
	label: string;
	/** Where the key may be sent, as the manifest writes it: `hooks.example.com`, `local:8188`. */
	sendTo: readonly string[];
	/** A value is already saved under this name. */
	replaces: boolean;
	/** The key is a tool server's: it has no code that could "ask", and the window says whose key it is. */
	server?: boolean;
}

export interface SecretPromptText {
	windowTitle: string;
	/** The field's label: the manifest's own. */
	label: string;
	asks: string;
	note: string;
	/** Null when nothing is saved yet. */
	replaces: string | null;
	save: string;
	cancel: string;
}

/** A place a key may be sent, worded as the Plugins tab words it. */
export function pluginTargetSentence(locale: Locale, target: string): string {
	const text = pluginTargetText(`network:${target}`);
	return text ? fillPluginText(message(locale, "targets", text.key), text.values) : target;
}

/**
 * The words of the app's own window for typing a key in
 * (desktop/src/secret-prompt.ts): who asks, what for, and where the key may
 * go. The label is the plugin's; every other word is the app's.
 */
export function secretPromptText(locale: Locale, input: SecretPromptInput): SecretPromptText {
	const say = (key: keyof PluginMessages["secretPrompt"], values: Record<string, string> = {}) => fillPluginText(message(locale, "secretPrompt", key), values);
	return {
		windowTitle: say("windowTitle"),
		label: input.label,
		asks: say(input.server ? "asksServer" : "asks", { name: input.name }),
		note: say(input.server ? "noteServer" : "note", { places: input.sendTo.map((target) => pluginTargetSentence(locale, target)).join(", ") }),
		replaces: input.replaces ? say("replaces") : null,
		save: say("save"),
		cancel: say("cancel"),
	};
}

/**
 * A line of the app's other native dialogs about plugins: the title of the
 * "Add plugin…" and "Load a folder" file dialogs and the name of their
 * filter, and the message shown when an `.aeplugin` file is opened while the
 * window is not on the editor on this computer (desktop/src/plugins.ts).
 */
export function pluginDialogText(locale: Locale, key: keyof PluginMessages["dialogs"], values: Record<string, string> = {}): string {
	return fillPluginText(message(locale, "dialogs", key), values);
}
