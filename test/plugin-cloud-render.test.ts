/**
 * Plugins in cloud renders (lib/site/plugin-cloud-render.ts): the owner's
 * setting and approved list, the approval check, where a render request goes,
 * and the server's half of "every clip must render anywhere".
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { pluginClipKindId } from "../lib/desktop/plugin-manifest";
import { OPENREEL_EXT_MERGE_KEY } from "../lib/editor/extensions";
import { buildSiteManifest } from "../lib/site/manifest";
import {
	approvedForKindOwner,
	CLOUD_RENDER_OFF,
	CLOUD_RENDER_PLUGINS_MAX,
	type CloudRenderRule,
	cloudPluginDecision,
	cloudRenderRuleFromManifest,
	isApprovedForCloudRender,
	kindOwnerOfPlugin,
	parseCloudRenderPlugins,
	pluginDrawsUnderRenderAnywhere,
	RENDER_ANYWHERE_REQUIRED,
	renderAnywhereCheck,
	renderRoute,
} from "../lib/site/plugin-cloud-render";
import { siteRenderAnywhereCheck, siteRenderRoute, withRenderAnywhereFlag } from "../lib/site/plugin-cloud-render-server";
import { cloudRenderRule, devSiteSettingsOverride, parseSiteSetting, SITE_SETTING_DEFAULTS, SITE_SETTING_NAMES, type SiteSettings, siteSettingsFromRows } from "../lib/site/settings";
import { TEMPLATE_NEEDS_PLUGIN, TemplateNeedsPluginError } from "../lib/template/requires";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const METER = { id: "com.example.meter", version: "1.2.0", sha256: SHA_A };
const CLOCK = { id: "com.example.clock", version: "0.3.1", sha256: SHA_B };
const METER_KIND = pluginClipKindId(METER.id, "progress");
const CLOCK_KIND = pluginClipKindId(CLOCK.id, "face");

const on = (...plugins: (typeof METER)[]): CloudRenderRule => ({ on: true, plugins });
const needs = (...clipKinds: string[]) => ({ clipKinds });

function editWith(...kinds: string[]) {
	return {
		timeline: { tracks: [] },
		merge: [{ find: OPENREEL_EXT_MERGE_KEY, replace: JSON.stringify({ v: 1, pluginClips: kinds.map((kind, i) => ({ id: `c${i}`, trackId: "g1", startTime: 0, duration: 2, kind, v: 1, data: {} })) }) }],
	};
}

const settings = (over: Partial<SiteSettings>): SiteSettings => ({ ...SITE_SETTING_DEFAULTS, listedSites: [], ...over });

// ---------------------------------------------------------------- the settings

test("the setting is off and the list empty until the owner says otherwise", () => {
	assert.equal(SITE_SETTING_DEFAULTS.pluginCloudRender, false);
	assert.deepEqual(SITE_SETTING_DEFAULTS.pluginCloudRenderPlugins, []);
	assert.ok(SITE_SETTING_NAMES.includes("pluginCloudRender"));
	assert.ok(SITE_SETTING_NAMES.includes("pluginCloudRenderPlugins"));
	assert.equal(parseSiteSetting("pluginCloudRender", true), true);
	assert.equal(parseSiteSetting("pluginCloudRender", false), false);
	for (const bad of ["yes", "true", 1, 0, null, undefined, {}, []]) assert.equal(parseSiteSetting("pluginCloudRender", bad), undefined, `${JSON.stringify(bad)} is not a choice`);
});

test("the approved list: an id, an exact version and the file's sha256, one version per plugin", () => {
	assert.deepEqual(parseSiteSetting("pluginCloudRenderPlugins", []), []);
	assert.deepEqual(parseSiteSetting("pluginCloudRenderPlugins", [METER, CLOCK]), [CLOCK, METER], "kept sorted by id");
	// What is not part of an approval is dropped, not kept.
	assert.deepEqual(parseSiteSetting("pluginCloudRenderPlugins", [{ ...METER, name: "Meter", permissions: ["account.post"] }]), [METER]);
	const bad: unknown[] = [
		null,
		"x",
		{},
		[null],
		["com.example.meter"],
		[{ id: METER.id, version: METER.version }],
		[{ ...METER, sha256: "abc" }],
		[{ ...METER, sha256: SHA_A.toUpperCase() }],
		[{ ...METER, sha256: ` ${SHA_A}` }],
		[{ ...METER, version: "1.2" }],
		[{ ...METER, version: "^1.2.0" }],
		[{ ...METER, version: "latest" }],
		[{ ...METER, version: "*" }],
		[{ ...METER, id: "meter" }],
		[{ ...METER, id: "Com.Example.Meter" }],
		[{ ...METER, id: "../x.y" }],
		[METER, { ...METER, version: "1.3.0" }],
		[METER, METER],
		Array.from({ length: CLOUD_RENDER_PLUGINS_MAX + 1 }, (_, i) => ({ ...METER, id: `com.example.p${i}` })),
	];
	for (const raw of bad) assert.equal(parseSiteSetting("pluginCloudRenderPlugins", raw), undefined, JSON.stringify(raw)?.slice(0, 80));
	assert.equal(parseCloudRenderPlugins(Array.from({ length: CLOUD_RENDER_PLUGINS_MAX }, (_, i) => ({ ...METER, id: `com.example.p${i}` })))?.length, CLOUD_RENDER_PLUGINS_MAX);
});

test("stored rows and the development override carry both; a bad list leaves the default", () => {
	const kept = siteSettingsFromRows([
		{ key: "pluginCloudRender", value: true },
		{ key: "pluginCloudRenderPlugins", value: [METER] },
	]);
	assert.equal(kept.pluginCloudRender, true);
	assert.deepEqual(kept.pluginCloudRenderPlugins, [METER]);
	assert.deepEqual(siteSettingsFromRows([{ key: "pluginCloudRenderPlugins", value: [{ id: "x" }] }]).pluginCloudRenderPlugins, []);
	assert.equal(siteSettingsFromRows([{ key: "pluginCloudRender", value: "on" }]).pluginCloudRender, false);
	const dev = devSiteSettingsOverride(settings({}), { AE_DEV_SITE_SETTINGS: JSON.stringify({ pluginCloudRender: true, pluginCloudRenderPlugins: [CLOCK] }) });
	assert.equal(dev.pluginCloudRender, true);
	assert.deepEqual(dev.pluginCloudRenderPlugins, [CLOCK]);
});

test("nothing is approved while the switch is off, whatever the list holds", () => {
	assert.deepEqual(cloudRenderRule(settings({ pluginCloudRenderPlugins: [METER] })), { on: false, plugins: [] });
	assert.deepEqual(cloudRenderRule(settings({ pluginCloudRender: true, pluginCloudRenderPlugins: [METER] })), { on: true, plugins: [METER] });
	assert.equal(isApprovedForCloudRender({ on: false, plugins: [METER] }, METER), false);
});

test("the site manifest states the rule, and the editor reads it back", () => {
	const SITE = "https://clips.example";
	const off = buildSiteManifest({ origin: SITE, env: {}, settings: settings({ pluginCloudRenderPlugins: [METER] }), payments: [] });
	assert.deepEqual(off.plugins.cloudRender, { on: false, plugins: [] }, "an approved list is not told while the switch is off");
	const live = buildSiteManifest({ origin: SITE, env: {}, settings: settings({ pluginCloudRender: true, pluginCloudRenderPlugins: [METER, CLOCK] }), payments: [] });
	assert.deepEqual(live.plugins.cloudRender, { on: true, plugins: [METER, CLOCK] });
	assert.deepEqual(cloudRenderRuleFromManifest(JSON.stringify(live)), { on: true, plugins: [CLOCK, METER] });
	assert.deepEqual(cloudRenderRuleFromManifest(JSON.stringify(off)), { on: false, plugins: [] });
	// A manifest that does not say leaves the last answer (null); one that says it badly approves nothing.
	for (const text of [JSON.stringify({ plugins: { allow: "any" } }), JSON.stringify({}), "null", "<html>", JSON.stringify({ plugins: { cloudRender: true } }), JSON.stringify({ plugins: { cloudRender: { on: "yes" } } })]) {
		assert.equal(cloudRenderRuleFromManifest(text), null, text);
	}
	assert.deepEqual(cloudRenderRuleFromManifest(JSON.stringify({ plugins: { cloudRender: { on: true, plugins: [{ id: "x" }] } } })), { on: false, plugins: [] });
	assert.deepEqual(cloudRenderRuleFromManifest(JSON.stringify({ plugins: { cloudRender: { on: true } } })), { on: false, plugins: [] });
});

// ---------------------------------------------------------------- the approval check

test("an approval is for one version of one plugin, with one file", () => {
	const rule = on(METER);
	assert.equal(isApprovedForCloudRender(rule, METER), true);
	assert.equal(isApprovedForCloudRender(rule, { id: METER.id, version: METER.version }), true, "where the file's hash is not known, id and version decide");
	assert.equal(isApprovedForCloudRender(rule, { ...METER, version: "1.2.1" }), false);
	assert.equal(isApprovedForCloudRender(rule, { ...METER, sha256: SHA_B }), false, "the same version with another file is not the approved one");
	assert.equal(isApprovedForCloudRender(rule, CLOCK), false);
	assert.equal(isApprovedForCloudRender(CLOUD_RENDER_OFF, METER), false);
});

test("a clip kind names its plugin with dots as dashes, and the approval is found by that", () => {
	assert.equal(kindOwnerOfPlugin("com.example.meter"), "com-example-meter");
	assert.equal(METER_KIND, "plugin-com-example-meter/progress");
	assert.deepEqual(approvedForKindOwner(on(METER, CLOCK), "com-example-meter"), [METER]);
	assert.deepEqual(approvedForKindOwner(on(CLOCK), "com-example-meter"), []);
	assert.deepEqual(approvedForKindOwner({ on: false, plugins: [METER] }, "com-example-meter"), []);
});

test("the decision: every plugin the clips need must be approved, and what is missing is named", () => {
	assert.deepEqual(cloudPluginDecision(needs(), CLOUD_RENDER_OFF), { ok: true, plugins: [] }, "a template with no plugin clip needs no approval");
	assert.deepEqual(cloudPluginDecision(needs(METER_KIND), on(METER, CLOCK)), { ok: true, plugins: [METER] }, "only the plugins the template needs are loaded");
	assert.deepEqual(cloudPluginDecision(needs(CLOCK_KIND, METER_KIND), on(METER, CLOCK)), { ok: true, plugins: [CLOCK, METER] });

	const off = cloudPluginDecision(needs(METER_KIND), CLOUD_RENDER_OFF);
	assert.equal(off.ok, false);
	if (!off.ok) {
		assert.equal(off.reason, "off");
		assert.deepEqual(off.missing, ["com-example-meter"]);
		assert.match(off.message, /Cloud plugin render is off on this site/);
		assert.match(off.message, /plugin-com-example-meter\/progress/);
	}
	// On, with the list held while off: still off.
	assert.equal(cloudPluginDecision(needs(METER_KIND), { on: false, plugins: [METER] }).ok, false);

	const one = cloudPluginDecision(needs(CLOCK_KIND, METER_KIND), on(METER));
	assert.equal(one.ok, false);
	if (!one.ok) {
		assert.equal(one.reason, "not-approved");
		assert.deepEqual(one.missing, ["com-example-clock"], "one approved plugin does not carry another");
		assert.match(one.message, /com-example-clock/);
		assert.match(one.message, /not approved for cloud render/);
		assert.ok(!one.message.includes("com-example-meter"), "the approved one is not named as missing");
	}

	const unknown = cloudPluginDecision(needs("acme/thing", METER_KIND), on(METER));
	assert.equal(unknown.ok, false);
	if (!unknown.ok) {
		assert.equal(unknown.reason, "unknown-kind");
		assert.deepEqual(unknown.unknownKinds, ["acme/thing"]);
	}
});

// ---------------------------------------------------------------- where a render goes

test("routing: a template that needs no plugin goes where it was asked to go", () => {
	for (const rule of [CLOUD_RENDER_OFF, on(METER)]) {
		assert.deepEqual(renderRoute(needs(), rule, { target: "shotstack", cloudEditorPath: false }), { to: "shotstack" });
		assert.deepEqual(renderRoute(needs(), rule, { target: "cloud-editor", cloudEditorPath: true }), { to: "cloud-editor", plugins: [] });
	}
});

test("routing: a template that needs a plugin never goes to ShotStack", () => {
	const rules = [CLOUD_RENDER_OFF, { on: false, plugins: [METER] }, on(), on(CLOCK), on(METER), on(METER, CLOCK)];
	for (const rule of rules) {
		for (const cloudEditorPath of [false, true]) {
			for (const target of ["shotstack", "cloud-editor"] as const) {
				const route = renderRoute(needs(METER_KIND), rule, { target, cloudEditorPath });
				assert.notEqual(route.to, "shotstack", JSON.stringify({ rule, target, cloudEditorPath }));
			}
		}
	}
});

test("routing: with the setting off it is the same 422 as before, and says cloud plugin render is off", () => {
	const route = renderRoute(needs(METER_KIND), CLOUD_RENDER_OFF, { target: "shotstack", cloudEditorPath: true });
	assert.equal(route.to, "refuse");
	if (route.to === "refuse") {
		assert.equal(route.status, 422);
		assert.equal(route.code, TEMPLATE_NEEDS_PLUGIN);
		assert.equal(route.reason, "off");
		assert.match(route.message, /Cloud plugin render is off/);
	}
});

test("routing: on, with a needed plugin not approved, the 422 names it", () => {
	const route = renderRoute(needs(METER_KIND, CLOCK_KIND), on(METER), { target: "cloud-editor", cloudEditorPath: true });
	assert.equal(route.to, "refuse");
	if (route.to === "refuse") {
		assert.equal(route.status, 422);
		assert.equal(route.reason, "not-approved");
		assert.match(route.message, /com-example-clock/);
	}
});

test("routing: on and all approved, it goes to a cloud editor where the request has that path, with the approved plugins and only those", () => {
	assert.deepEqual(renderRoute(needs(METER_KIND), on(METER, CLOCK), { target: "cloud-editor", cloudEditorPath: true }), { to: "cloud-editor", plugins: [METER] });
	assert.deepEqual(renderRoute(needs(METER_KIND), on(METER), { target: "shotstack", cloudEditorPath: true }), { to: "cloud-editor", plugins: [METER] }, "a ShotStack request that has an editor path is sent down it");
	const none = renderRoute(needs(METER_KIND), on(METER), { target: "shotstack", cloudEditorPath: false });
	assert.equal(none.to, "refuse", "a ShotStack request with no editor path keeps the 422");
	if (none.to === "refuse") {
		assert.equal(none.status, 422);
		assert.equal(none.code, TEMPLATE_NEEDS_PLUGIN);
		assert.equal(none.reason, "shotstack-cannot");
		assert.match(none.message, /ShotStack cannot run plugins/);
	}
});

test("the ShotStack render asks the route, and refuses before anything is sent", async () => {
	const { renderShotStack } = await import("../integrations/shotstack/render");
	const { setSiteSettingsSnapshot } = await import("../lib/site/settings");
	const realFetch = globalThis.fetch;
	let sent = 0;
	globalThis.fetch = (async () => {
		sent++;
		return new Response(JSON.stringify({ response: { id: "r1", status: "queued" } }), { status: 200 });
	}) as typeof fetch;
	try {
		for (const site of [settings({}), settings({ pluginCloudRender: true }), settings({ pluginCloudRender: true, pluginCloudRenderPlugins: [METER] })]) {
			setSiteSettingsSnapshot(site);
			await assert.rejects(
				() => renderShotStack({ edit: editWith(METER_KIND), apiKey: "test-key", env: "stage" }),
				(err: unknown) => err instanceof TemplateNeedsPluginError && err.status === 422 && err.code === TEMPLATE_NEEDS_PLUGIN,
			);
		}
		assert.equal(sent, 0, "ShotStack was never called");
		setSiteSettingsSnapshot(settings({}));
		await assert.rejects(() => renderShotStack({ edit: editWith(METER_KIND), apiKey: "k", env: "stage" }), /Cloud plugin render is off/);
		setSiteSettingsSnapshot(settings({ pluginCloudRender: true, pluginCloudRenderPlugins: [CLOCK] }));
		await assert.rejects(() => renderShotStack({ edit: editWith(METER_KIND), apiKey: "k", env: "stage" }), /com-example-meter/);
		// A template with no plugin clip is sent as before.
		const ok = await renderShotStack({ edit: editWith("builtin/countdown"), apiKey: "k", env: "stage" });
		assert.equal(ok?.id, "r1");
		assert.equal(sent, 1);
	} finally {
		globalThis.fetch = realFetch;
		setSiteSettingsSnapshot(settings({}));
	}
	assert.deepEqual(siteRenderRoute(editWith(METER_KIND), { target: "cloud-editor", cloudEditorPath: true }, settings({ pluginCloudRender: true, pluginCloudRenderPlugins: [METER] })), { to: "cloud-editor", plugins: [METER] });
});

// ---------------------------------------------------------------- every clip must render anywhere

test("render anywhere, on the server: nothing is said unless the owner asks and a plugin clip is there", () => {
	assert.equal(renderAnywhereCheck(needs(METER_KIND), { renderAnywhere: false, cloudRender: CLOUD_RENDER_OFF }), null);
	assert.equal(renderAnywhereCheck(needs(), { renderAnywhere: true, cloudRender: CLOUD_RENDER_OFF }), null);
});

test("render anywhere, on the server: a plugin approved for cloud render counts; any other is flagged and named", () => {
	assert.equal(renderAnywhereCheck(needs(METER_KIND), { renderAnywhere: true, cloudRender: on(METER) }), null);
	const off = renderAnywhereCheck(needs(METER_KIND), { renderAnywhere: true, cloudRender: CLOUD_RENDER_OFF });
	assert.equal(off?.code, RENDER_ANYWHERE_REQUIRED);
	assert.deepEqual(off?.missing, ["com-example-meter"]);
	assert.match(off?.message ?? "", /requires every clip to render anywhere/);
	const other = renderAnywhereCheck(needs(METER_KIND, CLOCK_KIND), { renderAnywhere: true, cloudRender: on(METER) });
	assert.deepEqual(other?.missing, ["com-example-clock"]);
	assert.deepEqual(other?.clipKinds, [METER_KIND, CLOCK_KIND]);
});

test("render anywhere, on the server: read from the site's settings, and put on a template row as a warning", () => {
	const strict = settings({ pluginRenderAnywhere: true });
	const approved = settings({ pluginRenderAnywhere: true, pluginCloudRender: true, pluginCloudRenderPlugins: [METER] });
	assert.equal(siteRenderAnywhereCheck(needs(METER_KIND), settings({})), null);
	assert.equal(siteRenderAnywhereCheck(needs(METER_KIND), strict)?.code, RENDER_ANYWHERE_REQUIRED);
	assert.equal(siteRenderAnywhereCheck(needs(METER_KIND), approved), null);
	// The list alone, with cloud render off, approves nothing.
	assert.equal(siteRenderAnywhereCheck(needs(METER_KIND), settings({ pluginRenderAnywhere: true, pluginCloudRenderPlugins: [METER] }))?.code, RENDER_ANYWHERE_REQUIRED);
	const row = { id: "t1", edit: editWith(METER_KIND) };
	assert.equal(withRenderAnywhereFlag(row, settings({})), row, "a row with nothing to say is handed back as it is");
	assert.equal(withRenderAnywhereFlag(row, approved), row);
	const flagged = withRenderAnywhereFlag(row, strict);
	assert.equal(flagged.id, "t1");
	assert.equal(flagged.renderAnywhere?.code, RENDER_ANYWHERE_REQUIRED);
	assert.deepEqual(flagged.renderAnywhere?.missing, ["com-example-meter"]);
	assert.equal(withRenderAnywhereFlag({ id: "t2", edit: editWith("builtin/countdown") }, strict).renderAnywhere, undefined);
});

test("render anywhere, in the editor: an approved plugin keeps drawing at the approved version only", () => {
	assert.equal(pluginDrawsUnderRenderAnywhere({ required: false }, { id: "any.plugin", version: "1.0.0" }), true);
	assert.equal(pluginDrawsUnderRenderAnywhere({ required: true }, METER), false);
	assert.equal(pluginDrawsUnderRenderAnywhere({ required: true, cloudRender: CLOUD_RENDER_OFF }, METER), false);
	assert.equal(pluginDrawsUnderRenderAnywhere({ required: true, cloudRender: on(METER) }, { id: METER.id, version: METER.version }), true);
	assert.equal(pluginDrawsUnderRenderAnywhere({ required: true, cloudRender: on(METER) }, { id: METER.id, version: "9.9.9" }), false);
	assert.equal(pluginDrawsUnderRenderAnywhere({ required: true, cloudRender: on(METER) }, { id: METER.id }), false, "a plugin whose version is not known is not the approved one");
	assert.equal(pluginDrawsUnderRenderAnywhere({ required: true, cloudRender: on(METER) }, CLOCK), false);
});

// ---------------------------------------------------------------- the calls are in place

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");

test("wiring: the server paths ask the one rule", () => {
	assert.match(read("integrations/shotstack/render.ts"), /siteRenderRoute\(options\.edit, \{ target: "shotstack", cloudEditorPath: false \}\)/);
	assert.match(read("integrations/shotstack/render.ts"), /assertTemplateRendersAnywhere\(options\.edit\);\n[\s\S]*normalizeEditForRender\(options\.edit\)/, "the plain rule is still asked last, before the edit is sent");
	assert.match(read("integrations/shotstack/queue.ts"), /siteRenderRoute\(edit, \{ target: "shotstack", cloudEditorPath: false \}\)/);
	const routes = read("lib/editor/template-routes.ts");
	assert.equal(routes.split("withRenderAnywhereFlag(").length - 1, 3, "a template that is opened, created or saved carries the warning");
	assert.match(read("app/api/site/template-packs/route.ts"), /siteRenderAnywhereCheck\(requires\)\?\.message/);
	assert.match(read("lib/template/sources/pack-store.ts"), /if \(refused\) throw new TemplatePackError\(refused, 422\)/);
});

test("wiring: the cloud render machine's page marks itself, and its renders start the approved plugins first", () => {
	assert.match(read("app/(embeds)/worker/worker-boot.tsx"), /markCloudRenderPluginsPage\(\);/);
	const automation = read("lib/editor/automation.ts");
	assert.match(automation, /if \(cloudRenderPluginsPage\(\)\) \{\n\t\tconst \{ readyCloudRenderPlugins \}[^\n]*\n\t\tawait readyCloudRenderPlugins\(\);/, "every video export, on a cloud render page only");
	const exporting = automation.slice(automation.indexOf("export async function exportProjectToBlob"));
	assert.ok(exporting.indexOf("await readyCloudRenderPlugins()") > 0 && exporting.indexOf("await readyCloudRenderPlugins()") < exporting.indexOf("const engine = getExportEngine();"), "before the export engine looks for missing kinds");
	assert.match(read("packages/actioneditor-editor/services/mcp-relay-handlers.ts"), /await \(await import\("\.\/plugins\/cloud-render"\)\)\.readyCloudRenderPlugins\(\);/);
	const service = read("packages/actioneditor-editor/services/plugins/cloud-render.ts");
	assert.match(service, /if \(!cloudRenderPluginsPage\(\)\) return \{ ok: true, missing: \[\] \};/, "nothing happens anywhere but a cloud render page");
	assert.match(service, /startPluginBroker\(\{ clipKindsOnly: true, cloudRender: true \}\)/, "the same broker, narrowed to drawing as in a player");
	const broker = read("packages/actioneditor-editor/services/plugins/broker.ts");
	assert.match(broker, /options\.cloudRender === true && options\.clipKindsOnly === true && cloudRenderPluginsPage\(\) && window\.top === window\.self/);
	const flag = read("lib/desktop/browser-plugins-switch.ts");
	assert.match(flag, /__AE_CLOUD_RENDER_PLUGINS__\?: unknown \}\)\.__AE_CLOUD_RENDER_PLUGINS__ === true/);
	// A plugin there draws under the same rule as in the editor.
	assert.match(read("packages/actioneditor-editor/services/plugins/handlers.ts"), /if \(!pluginDrawsHere\(rule, self\(\)\)\) fail\(renderAnywhereSentence\(rule\.site\)\);/);
});
