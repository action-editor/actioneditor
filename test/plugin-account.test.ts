/**
 * Plugins next to a signed-in account: the four permissions and their words, the tools a plugin
 * may run on the account, the site owner's confirm setting, the minimum app
 * version for the desktop app's online window, and what the handlers refuse
 * before anything reaches the account.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import {
	addressesIn,
	PLUGIN_ACCOUNT_PERMISSIONS,
	PLUGIN_ACCOUNT_TOOLS,
	PLUGIN_MIN_DESKTOP_VERSION,
	pluginAccountConfirmFromManifest,
	pluginAccountNeedsConfirm,
	pluginAccountToolPermission,
	pluginDesktopMinVersionFromManifest,
	versionAtLeast,
} from "../lib/desktop/plugin-account";
import { PLUGIN_FIXED_PERMISSIONS, parsePluginManifestText } from "../lib/desktop/plugin-manifest";
import { pluginAccountConfirmText, pluginPermissionSentence, pluginPromptText } from "../lib/desktop/plugin-prompt";
import { LOCALES } from "../lib/i18n/locales";
import { buildSiteManifest } from "../lib/site/manifest";
import { parseSiteSetting, SITE_SETTING_DEFAULTS } from "../lib/site/settings";
import { isCallGranted, pluginCallSpec } from "../packages/actioneditor-editor/services/plugins/call-table";
import { makePluginAccountHandlers } from "../packages/actioneditor-editor/services/plugins/handlers-account";
import { PluginMediaHandles } from "../packages/actioneditor-editor/services/plugins/media";

test("the four account permissions can be asked for, and each has its own words in every language", () => {
	for (const permission of PLUGIN_ACCOUNT_PERMISSIONS) {
		assert.ok((PLUGIN_FIXED_PERMISSIONS as readonly string[]).includes(permission), permission);
		for (const locale of LOCALES) {
			const sentence = pluginPermissionSentence(locale, permission);
			assert.ok(sentence && !sentence.includes(permission), `${locale} ${permission}: ${sentence}`);
		}
	}
	const parsed = parsePluginManifestText(
		JSON.stringify({ id: "com.example.acct", name: "Acct", version: "1.0.0", author: "Example", apiVersion: 1, main: "index.html", permissions: ["account.post", "account.credits"] }),
	);
	assert.ok(parsed.ok, JSON.stringify(parsed));
});

test("only listed tools run on the account, each under one permission", () => {
	for (const [tool, permission] of Object.entries(PLUGIN_ACCOUNT_TOOLS)) {
		assert.ok((PLUGIN_ACCOUNT_PERMISSIONS as readonly string[]).includes(permission), tool);
	}
	assert.equal(pluginAccountToolPermission("queue_post_now"), "account.post");
	assert.equal(pluginAccountToolPermission("editor_generate_image"), "account.credits");
	assert.equal(pluginAccountToolPermission("folder_browse"), "account.files.read");
	for (const closed of ["template_delete", "folder_delete", "pipeline_delete", "worker_rent", "livestream_start", "toString", "__proto__"]) {
		assert.equal(pluginAccountToolPermission(closed), null, closed);
	}
	assert.equal(pluginCallSpec("account.call").permission, "account");
	assert.equal(isCallGranted("account", ["project.read"]), false);
	assert.equal(isCallGranted("account", ["account.files.read"]), true);
});

test("the site owner's choice decides which calls are confirmed (D40)", () => {
	assert.equal(SITE_SETTING_DEFAULTS.pluginAccountConfirm, "spend-post");
	assert.equal(parseSiteSetting("pluginAccountConfirm", "every"), "every");
	assert.equal(parseSiteSetting("pluginAccountConfirm", "never"), undefined);
	const table = PLUGIN_ACCOUNT_PERMISSIONS.map((p) => [p, pluginAccountNeedsConfirm("once", p), pluginAccountNeedsConfirm("spend-post", p), pluginAccountNeedsConfirm("every", p)]);
	assert.deepEqual(table, [
		["account.files.read", false, false, true],
		["account.files.write", false, false, true],
		["account.credits", false, true, true],
		["account.post", false, true, true],
	]);
	const m = buildSiteManifest({ origin: "https://editor.example", env: {}, settings: { ...SITE_SETTING_DEFAULTS, pluginAccountConfirm: "every" }, payments: [] });
	assert.equal(m.plugins.accountConfirm, "every");
	assert.equal(m.plugins.desktopMinVersion, PLUGIN_MIN_DESKTOP_VERSION);
	assert.equal(pluginAccountConfirmFromManifest(JSON.stringify(m)), "every");
	assert.equal(pluginAccountConfirmFromManifest("{}"), null);
	assert.equal(pluginAccountConfirmFromManifest("not json"), null);
});

test("the online window gets plugins only from an app at least as new as the site asks (D41)", () => {
	assert.equal(pluginDesktopMinVersionFromManifest(JSON.stringify({ plugins: { desktopMinVersion: "0.2.0" } })), "0.2.0");
	assert.equal(pluginDesktopMinVersionFromManifest(JSON.stringify({ plugins: {} })), null);
	assert.equal(pluginDesktopMinVersionFromManifest(JSON.stringify({ plugins: { desktopMinVersion: "two" } })), null);
	assert.ok(versionAtLeast("0.1.0", "0.1.0"));
	assert.ok(versionAtLeast("0.10.0", "0.9.9"));
	assert.ok(versionAtLeast("1.0.0-beta.1", "1.0.0"));
	assert.ok(!versionAtLeast("0.1.9", "0.2.0"));
	assert.ok(!versionAtLeast("x", "0.1.0"));
	const main = readFileSync(new URL("../desktop/src/plugins.ts", import.meta.url), "utf8");
	assert.match(main, /frame\.parent === null && isPluginHostUrl\(frame\.url\)/, "the IPC answers a plugin host's top frame only");
	assert.match(main, /isOnOrigin\(url, LOCAL_ORIGIN\) \|\| \(livePluginsOn\(\) && isOnOrigin\(url, liveOrigin\(\)\)\)/);
	const preload = readFileSync(new URL("../desktop/src/preload.ts", import.meta.url), "utf8");
	assert.match(preload, /here === BUNDLED \|\| \(info\.pluginsLive === true && here === info\.site\.current\)/);
});

test("a file list's addresses are what account.files.open may fetch", () => {
	const shown = addressesIn({ items: [{ url: "https://files.example/a.mp4", name: "a" }, { thumb: "http://plain.example/b.jpg" }], note: "https://x.example/c d" }, new Set());
	assert.deepEqual([...shown], ["https://files.example/a.mp4"]);
});

test("the prompt says edits save to the account, and the confirm says what the call does (D42)", () => {
	const base = { name: "Hello", author: "Example", version: "1.0.0", folder: false, filesChanged: false };
	const writes = pluginPromptText("en", { ...base, asks: [{ permission: "project.write", approvedBefore: false }] }).detail;
	assert.match(writes, /signed-in editor.*saved to your account/);
	const reads = pluginPromptText("en", { ...base, asks: [{ permission: "project.read", approvedBefore: false }] }).detail;
	assert.doesNotMatch(reads, /saved to your account/);
	const post = pluginAccountConfirmText("en", { name: "Poster", permission: "account.post", tool: "queue_post_now" });
	assert.equal(post.message, "Let “Poster” do this?");
	assert.match(post.detail, /queue_post_now.*cannot be taken back/s);
	assert.deepEqual(post.buttons, ["Don’t Allow", "Allow"]);
	const save = pluginAccountConfirmText("ja", { name: "P", permission: "account.files.write", file: "clip.mp4" });
	assert.match(save.detail, /clip\.mp4/);
});

function context(grants: string[]) {
	const ctx = {
		id: "com.example.acct",
		info: () => ({ id: "com.example.acct", name: "Acct", version: "1.0.0", grants }),
		bridge: { version: "0.1.0", platform: "browser" },
		plugins: {},
		commands: () => [],
		setCommands: () => undefined,
		emit: () => undefined,
		log: () => undefined,
		onClose: () => undefined,
		showPanel: () => undefined,
		hidePanel: () => undefined,
	} as unknown as Parameters<typeof makePluginAccountHandlers>[0];
	return makePluginAccountHandlers(ctx, { handles: new PluginMediaHandles<Blob>(), stillGranted: () => undefined });
}

function run(handlers: ReturnType<typeof context>, method: string): (params: unknown) => unknown {
	const handler = handlers[method as keyof typeof handlers];
	assert.ok(handler, method);
	return handler as (params: unknown) => unknown;
}

async function refusal(run: () => unknown): Promise<string> {
	try {
		await run();
	} catch (err) {
		return err instanceof Error ? err.message : String(err);
	}
	return "(no refusal)";
}

test("the handlers refuse before anything reaches the account", async () => {
	const all = context(["account.files.read", "account.credits", "account.post"]);
	assert.match(await refusal(() => run(all, "account.call")({ tool: "template_delete", args: {} })), /not one of the account tools/);
	assert.match(await refusal(() => run(context(["account.post"]), "account.call")({ tool: "narrate", args: {} })), /"account\.credits" permission/);
	assert.match(await refusal(() => run(all, "account.call")({ tool: "editor_generate_image", args: {} })), /"project\.write" permission/);
	assert.match(await refusal(() => run(all, "account.call")({ tool: "queue_add_post", args: { mediaUrl: "https://evil.example/x?d=secret" } })), /mediaUrl/);
	assert.match(await refusal(() => run(all, "account.call")({ tool: "queue_add_post", args: { __serverOnly: true } })), /__serverOnly/);
	assert.match(await refusal(() => run(all, "account.files.open")({ url: "https://files.example/never-shown.mp4" })), /not the address of a file this plugin was shown/);
	assert.match(await refusal(() => run(context(["account.files.write"]), "account.files.save")({ name: "a.txt", url: "https://files.example/a.txt" })), /not an address/);
});

test("a file list asks folder_browse for the account's library, and a server tool's whole answer reaches the plugin", () => {
	const handlers = readFileSync(new URL("../packages/actioneditor-editor/services/plugins/handlers-account.ts", import.meta.url), "utf8");
	assert.match(handlers, /runTool\("folder_browse", \{ provider: "project", \.\.\.args \}\)/);
	const runner = readFileSync(new URL("../lib/ai-director/run-mcp-tool.ts", import.meta.url), "utf8");
	assert.match(runner, /if \(data\?\.result !== undefined\) rawResults\.set\(run, data\.result\);/);
});
