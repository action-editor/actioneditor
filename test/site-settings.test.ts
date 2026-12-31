import assert from "node:assert/strict";
import { BACKEND_OFF_ERROR, splitFleetJobs } from "../lib/fleet/entitlement-gate";
import { LANE_TOOLS, LANES } from "../lib/mcp/job-lanes";
import { buildSiteManifest } from "../lib/site/manifest";
import {
	backendServesLane,
	isSharedGhlLocation,
	parseSiteSetting,
	requireSharedGhlLocationId,
	saveSiteSettings,
	SITE_SETTING_DEFAULTS,
	setSiteSettingsSnapshot,
	sharedGhlLocationId,
	siteSettingsFromRows,
} from "../lib/site/settings";

// No database here: the snapshot is set by hand.
delete process.env.GHL_SHARED_LOCATION_ID;

// Values are checked; a bad row keeps the default.
{
	assert.equal(parseSiteSetting("signups", "closed"), "closed");
	assert.equal(parseSiteSetting("signups", "invite"), undefined);
	assert.equal(parseSiteSetting("guests", "yes"), undefined);
	assert.deepEqual([false, true, "off"].map((v) => parseSiteSetting("quietMachines", v)), [false, true, undefined]);
	assert.deepEqual(parseSiteSetting("listedSites", ["https://Example.com/path", "example.com", "b.org"]), ["example.com", "b.org"]);
	assert.equal(parseSiteSetting("listedSites", ["not a host"]), undefined);
	assert.equal(parseSiteSetting("sharedHighLevelLocationId", ""), null);
	assert.equal(parseSiteSetting("sharedHighLevelLocationId", "bad id!"), undefined);
	assert.equal(parseSiteSetting("name", "  My Editor  "), "My Editor");
	// One line, for the subject of an email.
	assert.equal(parseSiteSetting("name", "My\r\nBcc: everybody@example.test\u0000\tEditor\n"), "My Bcc: everybody@example.test Editor");

	const s = siteSettingsFromRows([
		{ key: "signups", value: "closed" },
		{ key: "guests", value: "nope" },
		{ key: "unknown", value: 1 },
		{ key: "backendLanes", value: ["render"] },
	]);
	assert.equal(s.signups, "closed");
	assert.equal(s.guests, SITE_SETTING_DEFAULTS.guests);
	assert.deepEqual(s.backendLanes, ["render"]);
}

// The shared HighLevel location: none on a new site; the variable wins over the setting.
{
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [] });
	assert.equal(sharedGhlLocationId({}), null);
	assert.equal(isSharedGhlLocation(null, {}), false, "no location matches nothing, null included");
	assert.throws(() => requireSharedGhlLocationId({}), /no shared HighLevel location/);
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [], sharedHighLevelLocationId: "SiteLocation123" });
	assert.equal(sharedGhlLocationId({}), "SiteLocation123");
	assert.equal(sharedGhlLocationId({ GHL_SHARED_LOCATION_ID: "EnvLocation456" }), "EnvLocation456");
	assert.equal(isSharedGhlLocation("SiteLocation123", {}), true);
}

// Backend lanes.
{
	const off = { ...SITE_SETTING_DEFAULTS, listedSites: [], backend: false };
	assert.equal(backendServesLane("render", off), false);
	const some = { ...SITE_SETTING_DEFAULTS, listedSites: [], backendLanes: ["render"] };
	assert.equal(backendServesLane("render", some), true);
	assert.equal(backendServesLane("comfy", some), false);
	assert.equal(backendServesLane("comfy", SITE_SETTING_DEFAULTS), true);
}

// The fleet gate: a lane the site switched off never reaches a shared box; the person's own box still takes it.
void (async () => {
	const renderTool = LANE_TOOLS.render[0];
	assert.ok(renderTool);
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [], backendLanes: LANES.filter((l) => l !== "render") });
	const job = { id: "j1", userId: "u1", tool: renderTool, args: {} };
	const everyoneCovered = async () => true;
	const noTrial = async () => false;
	const passKeys = async <T>(jobs: T[]) => ({ offered: jobs, keyed: new Set<T>() });
	const shared = await splitFleetJobs([job], { instanceId: "box-1" }, everyoneCovered, noTrial, () => false, passKeys);
	assert.deepEqual(shared.allowed, []);
	assert.equal(shared.refused.length, 1);
	assert.equal(shared.refused[0]?.backendOff, true);
	const own = await splitFleetJobs([job], { instanceId: "box-2", dedicatedUserId: "u1" }, everyoneCovered, noTrial, () => false, passKeys);
	assert.deepEqual(own.allowed, [job]);
	assert.match(BACKEND_OFF_ERROR, /^backend_off:/);
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [] });
	const back = await splitFleetJobs([job], { instanceId: "box-1" }, everyoneCovered, noTrial, () => false, passKeys);
	assert.deepEqual(back.allowed, [job]);

	// Saving: a value is upserted; null (every setting's default) deletes the row, never writes SQL NULL.
	const table = new Map<string, unknown>([["name", "Old"]]);
	const calls: string[] = [];
	const fake = {
		from: () => ({
			upsert: async (rows: { key: string; value: unknown }[]) => {
				calls.push("upsert");
				for (const r of rows) {
					assert.notEqual(r.value, null, "no null value is written");
					table.set(r.key, r.value);
				}
				return { error: null };
			},
			delete: () => ({
				in: async (_col: string, keys: string[]) => {
					calls.push("delete");
					for (const k of keys) table.delete(k);
					return { error: null };
				},
			}),
			select: () => {
				const rows = () => [...table].map(([key, value]) => ({ key, value }));
				// The settings read skips uploaded font files' rows (lib/site/design-font-files.ts): .not("key", "like", "designFontFile:%").
				return Object.assign(Promise.resolve({ data: rows(), error: null }), {
					not: async (_col: string, op: string, pattern: string) => {
						assert.equal(op, "like");
						const prefix = pattern.replace(/%$/, "");
						return { data: rows().filter((r) => !r.key.startsWith(prefix)), error: null };
					},
				});
			},
		}),
	};
	const saved = await saveSiteSettings({ name: null, signups: "closed" }, { userId: null, supabase: fake as never });
	assert.deepEqual(calls, ["upsert", "delete"]);
	assert.equal(saved.name, null);
	assert.equal(saved.signups, "closed");
	await assert.rejects(saveSiteSettings({ signups: "invite" }, { userId: null, supabase: fake as never }), /Not a valid value/);
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, listedSites: [] });
	console.log("site-settings: ok");
})().catch((err) => {
	console.error(err);
	process.exit(1);
});

// The manifest: public facts only.
{
	const m = buildSiteManifest({
		origin: "https://editor.example",
		env: { PUBLIC_SUPABASE_URL: "https://x.supabase.co", PUBLIC_SUPABASE_ANON_KEY: "anon", SUPABASE_SERVICE_ROLE_KEY: "secret" },
		settings: { ...SITE_SETTING_DEFAULTS, listedSites: [], name: "Example", signups: "closed", backend: false },
		payments: ["paypal"],
	});
	assert.equal(m.name, "Example");
	assert.deepEqual(m.supabase, { url: "https://x.supabase.co", anonKey: "anon" });
	assert.equal(m.signIn.newAccounts, false);
	assert.deepEqual(m.backend, { on: false, lanes: [], siteGpu: "nobody", cloud: { comfy: "nobody", transcribe: "nobody" } });
	assert.equal(m.oauth.token, "https://editor.example/api/oauth/token");
	assert.ok(!JSON.stringify(m).includes("secret"), "no server key in the manifest");
}

