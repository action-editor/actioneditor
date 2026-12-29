/**
 * Stage P5: a plugin next to
 * a signed-in account. `account.call`, `account.files.list`,
 * `account.files.open` and `account.files.save`, spread into the handlers of
 * ./handlers.ts.
 *
 * - Only in an editor signed in to an account (the host's `accountTools`);
 *   a guest's editor, and the desktop app's bundled copy, refuse.
 * - `account.call` runs only the tools of `PLUGIN_ACCOUNT_TOOLS`
 *   (lib/desktop/plugin-account.ts), each under its own permission; one that
 *   edits the open project (`editor_*`) needs `project.write` as well. No
 *   argument may name an address, nor start with `__`.
 * - `account.files.open` fetches only an address a list this frame was given
 *   named: a plugin cannot name a file it was not shown.
 * - Before a call, the person confirms when the site's owner asks for it
 *   (`plugins.accountConfirm` in the site manifest, D40). The question is the
 *   app's own, drawn in this page (lib/desktop/page-dialog.ts), one at a time.
 *
 * Everything heavy is imported when first asked for.
 */
import { askInPage } from "@/lib/desktop/page-dialog";
import {
	addressesIn,
	type PluginAccountConfirm,
	PLUGIN_ACCOUNT_CONFIRM_DEFAULT,
	type PluginAccountPermission,
	pluginAccountArgs,
	pluginAccountConfirmFromManifest,
	pluginAccountNeedsConfirm,
	pluginAccountToolPermission,
} from "@/lib/desktop/plugin-account";
import { pluginAccountConfirmText } from "@/lib/desktop/plugin-prompt";
import { DEFAULT_LOCALE, isLocale, type Locale } from "@/lib/i18n/locales";
import { getEditorHost } from "@/packages/editor-host";
import { argumentReachingOut, pluginArgumentClosed } from "./editor-tools";
import type { PluginHandlerContext } from "./handlers";
import { PluginCallFailure, type PluginCallHandlers } from "./line";
import { PLUGIN_MEDIA_ADD_MAX_BYTES, PLUGIN_MEDIA_NAME_MAX, type PluginMediaHandles } from "./media";

function refuse(message: string): never {
	throw new PluginCallFailure("refused", message);
}

function fail(message: string): never {
	throw new PluginCallFailure("failed", message);
}

const NOT_SIGNED_IN = "This editor is not signed in to an account: account calls work only where someone is signed in.";
const NOT_ALLOWED = "The person did not allow it.";
/** How long the site's choice is kept before it is read again. */
const CONFIRM_MODE_MS = 10 * 60_000;

let confirmMode: { mode: PluginAccountConfirm; at: number } | null = null;

/** The owner's choice, from this site's manifest. A manifest that cannot be read gives the default. */
async function siteConfirmMode(): Promise<PluginAccountConfirm> {
	if (confirmMode && Date.now() - confirmMode.at < CONFIRM_MODE_MS) return confirmMode.mode;
	let mode = PLUGIN_ACCOUNT_CONFIRM_DEFAULT;
	try {
		const res = await fetch(`${location.origin}/.well-known/action-editor`, { credentials: "omit", cache: "no-store" });
		if (res.ok) mode = pluginAccountConfirmFromManifest(await res.text()) ?? PLUGIN_ACCOUNT_CONFIRM_DEFAULT;
	} catch {
		/* the default stands */
	}
	confirmMode = { mode, at: Date.now() };
	return mode;
}

/** For a test: forget the site's choice. */
export function forgetPluginAccountConfirmMode(): void {
	confirmMode = null;
}

function pageLocale(): Locale {
	const lang = (document.documentElement.lang || navigator.language || "").slice(0, 2).toLowerCase();
	return isLocale(lang) ? lang : DEFAULT_LOCALE;
}

/** One question on screen at a time, whichever plugin asks. */
let asking: Promise<unknown> = Promise.resolve();

function accountParams(params: unknown): Record<string, unknown> {
	if (!params || typeof params !== "object" || Array.isArray(params)) refuse("The call's parameters must be an object.");
	return params as Record<string, unknown>;
}

function argsOf(value: unknown, what: string): Record<string, unknown> {
	if (value === undefined) return {};
	if (!value || typeof value !== "object" || Array.isArray(value)) refuse(`${what}'s arguments must be an object.`);
	return value as Record<string, unknown>;
}

export function makePluginAccountHandlers(
	ctx: PluginHandlerContext,
	deps: { handles: PluginMediaHandles<Blob>; stillGranted(permission: string): void },
): PluginCallHandlers {
	/** Addresses the account's file lists showed this frame. Gone with the frame. */
	const shown = new Set<string>();
	ctx.onClose(() => shown.clear());

	const signedIn = (): void => {
		if (!getEditorHost().director.accountTools) refuse(NOT_SIGNED_IN);
	};

	const confirm = async (permission: PluginAccountPermission, extra: { tool?: string; file?: string } = {}): Promise<void> => {
		if (!pluginAccountNeedsConfirm(await siteConfirmMode(), permission)) return;
		const text = pluginAccountConfirmText(pageLocale(), { name: ctx.info()?.name ?? ctx.id, permission, ...extra });
		const turn = asking.then(() => askInPage(text));
		asking = turn.catch(() => undefined);
		if (!(await turn)) refuse(NOT_ALLOWED);
		// Taken back while the question was open: nothing runs.
		deps.stillGranted(permission);
	};

	const runTool = async (tool: string, args: Record<string, unknown>): Promise<unknown> => {
		const { runDirectorMcpTool, rawToolResult } = await import("@/lib/ai-director/run-mcp-tool");
		const run = await runDirectorMcpTool(tool, args);
		if (!run.ok) {
			const text = run.detail || run.summary;
			const prefix = `Couldn't run ${tool}: `;
			fail(text.startsWith(prefix) ? text.slice(prefix.length) : text);
		}
		const raw = rawToolResult(run);
		// Through JSON: what goes to the plugin is data, with nothing a message cannot carry.
		return JSON.parse(JSON.stringify(raw === undefined ? { note: run.summary } : raw));
	};

	return {
		"account.call": async (params) => {
			const p = accountParams(params);
			const tool = typeof p.tool === "string" ? p.tool : "";
			if (!tool || tool.length > 80) refuse("account.call needs the name of a tool.");
			const args = argsOf(p.args, tool);
			const permission = pluginAccountToolPermission(tool);
			if (!permission) refuse(`${tool} is not one of the account tools a plugin may run.`);
			const grants = ctx.info()?.grants ?? [];
			if (!grants.includes(permission)) refuse(`This plugin does not have the "${permission}" permission, which ${tool} needs.`);
			// A tool that edits the open project needs the permission that says so too.
			if (tool.startsWith("editor_") && !grants.includes("project.write")) refuse(`This plugin does not have the "project.write" permission, which ${tool} needs.`);
			const reaching = argumentReachingOut(args);
			if (reaching) refuse(pluginArgumentClosed(tool, reaching));
			signedIn();
			await confirm(permission, { tool });
			const out = await runTool(tool, pluginAccountArgs(tool, args));
			if (permission === "account.files.read") addressesIn(out, shown);
			return out;
		},

		"account.files.list": async (params) => {
			const args = argsOf(accountParams(params).args, "account.files.list");
			const reaching = argumentReachingOut(args);
			if (reaching) refuse(pluginArgumentClosed("folder_browse", reaching));
			signedIn();
			await confirm("account.files.read");
			// folder_browse has one place to look, the account's library, and asks for it by name.
			const out = await runTool("folder_browse", { provider: "project", ...args });
			addressesIn(out, shown);
			return out;
		},

		"account.files.open": async (params) => {
			const url = accountParams(params).url;
			if (typeof url !== "string" || !shown.has(url)) refuse("That is not the address of a file this plugin was shown. List the files first.");
			signedIn();
			await confirm("account.files.read");
			let res: Response;
			try {
				res = await fetch(url, { credentials: "omit", redirect: "follow" });
			} catch {
				fail("The file could not be fetched.");
			}
			if (!res.ok) fail(`The file could not be fetched (${res.status}).`);
			const length = Number(res.headers.get("content-length") ?? "0");
			if (length > PLUGIN_MEDIA_ADD_MAX_BYTES) fail("The file is too large to open.");
			const blob = await res.blob();
			if (blob.size > PLUGIN_MEDIA_ADD_MAX_BYTES) fail("The file is too large to open.");
			const name = decodeURIComponent(new URL(url).pathname.split("/").pop() || "file");
			return { name, type: blob.type, size: blob.size, blob, handle: deps.handles.give(blob) };
		},

		"account.files.save": async (params) => {
			const p = accountParams(params);
			if (p.url !== undefined) refuse("account.files.save takes a blob or a handle, not an address.");
			const name = typeof p.name === "string" ? p.name.trim() : "";
			if (!name || name.length > PLUGIN_MEDIA_NAME_MAX || /[\\/]/.test(name) || [...name].some((c) => c.charCodeAt(0) < 32)) refuse("account.files.save needs a file name, without folders.");
			const given = [p.blob, p.handle].filter((v) => v !== undefined && v !== null).length;
			if (given !== 1) refuse("account.files.save takes one of blob or handle.");
			const blob = p.handle !== undefined && p.handle !== null ? deps.handles.take(String(p.handle)) : (p.blob as Blob);
			if (!blob || typeof (blob as Blob).size !== "number" || typeof (blob as Blob).arrayBuffer !== "function") refuse("That is not a file.");
			if (!(blob.size > 0)) refuse("The file is empty.");
			if (blob.size > PLUGIN_MEDIA_ADD_MAX_BYTES) refuse("The file is too large to save.");
			const type = blob.type;
			signedIn();
			if (!getEditorHost().storage.account) refuse(NOT_SIGNED_IN);
			await confirm("account.files.write", { file: name });
			const { uploadToAppStorage } = await import("@/lib/storage/app-upload");
			try {
				const saved = await uploadToAppStorage({ blob, filename: name, contentType: type || blob.type, kind: "plugin" });
				return { url: saved.url, mediaId: saved.mediaId ?? null };
			} catch (err) {
				fail(err instanceof Error ? err.message : "The file could not be saved.");
			}
		},
	};
}
