import assert from "node:assert/strict";
import test from "node:test";
import { defineIntegration } from "../integrations/define";
import { isInstallOwner } from "../lib/auth/admin";
import { publicSetting, setPublicSettings } from "../lib/settings/public";
import {
	buildSetupView,
	publicSettingNames,
	SETTINGS_KEY_ENV,
	settingsMode,
	setupIntegrations,
	storableSettingNames,
} from "../lib/settings/setup";
import { applySettingsTo, decryptSetting, encryptSetting } from "../lib/settings/store";

/**
 * The install's setup page (lib/settings): which keys it shows and may store,
 * how a stored key is encrypted and applied, and who may open it.
 */

const KEY = "k".repeat(40);

test("an install keeps keys in the environment unless it sets a long enough encryption key", () => {
	assert.equal(settingsMode({}), "environment");
	assert.equal(settingsMode({ [SETTINGS_KEY_ENV]: "short" }), "environment");
	assert.equal(settingsMode({ [SETTINGS_KEY_ENV]: `  ${"x".repeat(31)}  ` }), "environment");
	assert.equal(settingsMode({ [SETTINGS_KEY_ENV]: KEY }), "database");
});

test("the page covers payment and email providers, and stores only their settings", () => {
	const ids = setupIntegrations().map((m) => m.id);
	for (const id of ["paypal", "stripe", "agentcash", "highlevel-payments", "resend"]) assert.ok(ids.includes(id), id);
	// And the search store, so an install can keep its own turbopuffer key here.
	// Nothing else: no storage, marketing or DNS integration is on the page.
	assert.deepEqual([...ids].sort(), ["agentcash", "highlevel-payments", "hosted-store", "paypal", "resend", "stripe", "turbopuffer"]);

	const names = storableSettingNames();
	for (const name of ["PAYPAL_CLIENT_SECRET", "PUBLIC_PAYPAL_CLIENT_ID", "STRIPE_SECRET_KEY", "RESEND_API_KEY", "PAYMENT_METHODS", "EMAIL_TRANSPORT", "TURBOPUFFER_API_KEY", "TURBOPUFFER_REGION", "SOURCE_STORE_HOSTED_KEY", "SOURCE_STORE_HOSTED_URL"]) {
		assert.ok(names.has(name), name);
	}
	// Never the keys the app itself stands on, nor the encryption key, nor who the owner is.
	for (const name of ["SUPABASE_SERVICE_ROLE_KEY", "GHL_SHARED_SECRET", "CRON_SECRET", SETTINGS_KEY_ENV, "ADMIN_EMAILS", "NODE_OPTIONS", "PATH"]) {
		assert.ok(!names.has(name), name);
	}
	// AgentCash reads its keys when the server starts: environment only.
	assert.ok(!names.has("EVM_PAYEE_ADDRESS") && !names.has("CDP_API_KEY_SECRET"));

	const publicNames = publicSettingNames();
	assert.ok(publicNames.has("PUBLIC_PAYPAL_CLIENT_ID") && publicNames.has("PUBLIC_STRIPE_PUBLISHABLE_KEY"));
	assert.ok([...publicNames].every((n) => n.startsWith("PUBLIC_")));
	assert.ok(!publicNames.has("STRIPE_SECRET_KEY"));
});

test("a stored value is encrypted for its own name and key", () => {
	const stored = encryptSetting("STRIPE_SECRET_KEY", "sk_test_abc", KEY);
	assert.ok(stored.startsWith("v1."));
	assert.ok(!stored.includes("sk_test_abc"));
	assert.equal(decryptSetting("STRIPE_SECRET_KEY", stored, KEY), "sk_test_abc");
	// Two encryptions of the same value differ (a fresh nonce each time).
	assert.notEqual(encryptSetting("STRIPE_SECRET_KEY", "sk_test_abc", KEY), stored);
	// Another name, another key, or a changed byte: nothing comes out.
	assert.equal(decryptSetting("PAYPAL_CLIENT_SECRET", stored, KEY), null);
	assert.equal(decryptSetting("STRIPE_SECRET_KEY", stored, "z".repeat(40)), null);
	const parts = stored.split(".");
	parts[3] = `${parts[3].startsWith("A") ? "B" : "A"}${parts[3].slice(1)}`;
	assert.equal(decryptSetting("STRIPE_SECRET_KEY", parts.join("."), KEY), null);
	assert.equal(decryptSetting("STRIPE_SECRET_KEY", "plain text", KEY), null);
	assert.equal(decryptSetting("STRIPE_SECRET_KEY", "", KEY), null);
});

test("stored values fill what the environment leaves empty, and leave again when removed", () => {
	const env: Record<string, string | undefined> = { STRIPE_SECRET_KEY: "from-env", PATH: "/bin" };
	const mine = new Set<string>();
	applySettingsTo(
		env,
		new Map([
			["STRIPE_SECRET_KEY", "from-store"],
			["RESEND_API_KEY", "re_store"],
			["SUPABASE_SERVICE_ROLE_KEY", "evil"],
			["PATH", "/evil"],
			["PAYPAL_WEBHOOK_ID", "   "],
		]),
		mine,
	);
	// The environment wins; a name outside the list is never applied.
	assert.equal(env.STRIPE_SECRET_KEY, "from-env");
	assert.equal(env.RESEND_API_KEY, "re_store");
	assert.equal(env.SUPABASE_SERVICE_ROLE_KEY, undefined);
	assert.equal(env.PATH, "/bin");
	assert.equal(env.PAYPAL_WEBHOOK_ID, undefined);
	assert.deepEqual([...mine], ["RESEND_API_KEY"]);

	// A changed stored value replaces the one this filled.
	applySettingsTo(env, new Map([["RESEND_API_KEY", "re_new"]]), mine);
	assert.equal(env.RESEND_API_KEY, "re_new");

	// Removed from the store: gone from the environment, and the environment's own values stay.
	applySettingsTo(env, new Map(), mine);
	assert.equal(env.RESEND_API_KEY, undefined);
	assert.equal(env.STRIPE_SECRET_KEY, "from-env");
	assert.equal(mine.size, 0);
});

const demo = defineIntegration({
	id: "demo",
	label: "Demo Pay",
	kind: "payment",
	summary: "A payment method.",
	enabledWhen: ["PUBLIC_DEMO_ID", "DEMO_SECRET"],
	env: [
		{ name: "PUBLIC_DEMO_ID", secret: false, about: "Public id." },
		{ name: "DEMO_SECRET", secret: true, about: "Secret." },
		{ name: "DEMO_OPTIONAL", secret: false },
	],
	routes: [],
	webhooks: [{ path: "/api/demo/webhook", verifiedBy: "a signature" }],
	crons: [],
	tables: [],
	mcpTools: [],
});
const other = defineIntegration({ ...demo, id: "store", label: "Store", kind: "storage" });

test("the page shows where each setting comes from and never a secret's value", () => {
	const view = buildSetupView({
		env: { PUBLIC_DEMO_ID: "pub-1", DEMO_SECRET: "s3cret" },
		stored: new Set(["DEMO_SECRET", "PUBLIC_DEMO_ID"]),
		applied: new Set(["DEMO_SECRET"]),
		origin: "https://example.test/",
		all: [demo, other],
	});
	assert.equal(view.mode, "environment");
	assert.deepEqual(view.providers.map((p) => p.id), ["demo"]);
	const [provider] = view.providers;
	assert.equal(provider.ready, true);
	assert.deepEqual(provider.webhooks, [{ url: "https://example.test/api/demo/webhook", verifiedBy: "a signature" }]);
	const by = Object.fromEntries(provider.settings.map((s) => [s.name, s]));
	assert.equal(by.PUBLIC_DEMO_ID.source, "environment");
	assert.equal(by.PUBLIC_DEMO_ID.value, "pub-1");
	// Stored too, but the environment's value is the one in use.
	assert.equal(by.PUBLIC_DEMO_ID.storedIgnored, true);
	assert.equal(by.DEMO_SECRET.source, "stored");
	assert.equal(by.DEMO_SECRET.value, null);
	assert.equal(by.DEMO_OPTIONAL.source, "missing");
	assert.equal(by.DEMO_OPTIONAL.required, false);
	// Environment mode: nothing is editable.
	assert.ok(provider.settings.every((s) => !s.editable));
	assert.ok(!JSON.stringify(view).includes("s3cret"));

	const missing = buildSetupView({ env: { [SETTINGS_KEY_ENV]: KEY }, stored: new Set(), applied: new Set(), origin: "http://localhost:3000", all: [demo] });
	assert.equal(missing.mode, "database");
	assert.equal(missing.providers[0].ready, false);
	assert.ok(missing.providers[0].settings.every((s) => s.editable));
	assert.ok(missing.core.every((s) => s.editable && !s.secret));
});

test("the real page never marks AgentCash editable", () => {
	const view = buildSetupView({ env: { [SETTINGS_KEY_ENV]: KEY }, stored: new Set(), applied: new Set(), origin: "http://localhost:3000" });
	const agentcash = view.providers.find((p) => p.id === "agentcash");
	assert.ok(agentcash?.environmentOnly);
	assert.ok(agentcash.settings.every((s) => !s.editable));
	assert.ok(view.providers.find((p) => p.id === "stripe")?.settings.every((s) => s.editable));
});

test("a public setting: the built value, else what the server stored or handed over", () => {
	const name = "PUBLIC_SETUP_TEST_VALUE";
	assert.equal(publicSetting(name, undefined), "");
	assert.equal(publicSetting(name, "  built  "), "built");
	process.env[name] = " stored ";
	try {
		assert.equal(publicSetting(name, undefined), "stored");
		assert.equal(publicSetting(name, "built"), "built");
	} finally {
		delete process.env[name];
	}
	setPublicSettings({ [name]: "handed", SECRET_THING: "no" });
	assert.equal(publicSetting(name, undefined), "handed");
	assert.equal(publicSetting("SECRET_THING", undefined), "");
	setPublicSettings({ [name]: "" });
	assert.equal(publicSetting(name, undefined), "");
});

test("only an ADMIN_EMAILS address is the install's owner", () => {
	const emails = new Set(["owner@example.com"]);
	assert.equal(isInstallOwner({ email: " Owner@Example.com " }, emails), true);
	assert.equal(isInstallOwner({ email: "other@example.com" }, emails), false);
	assert.equal(isInstallOwner({ email: "" }, emails), false);
	assert.equal(isInstallOwner(null, emails), false);
	assert.equal(isInstallOwner({ email: "owner@example.com" }, new Set()), false);
});

// ── The store, against a stand-in for Supabase ────────────────────────────────

/** `integration_settings` in memory: select, upsert by name, delete by name. */
function fakeSettingsDb(rows: { name: string; value: string }[]) {
	return {
		from: () => ({
			select: async () => ({ data: rows.map((r) => ({ ...r })), error: null }),
			upsert: async (row: { name: string; value: string }) => {
				const i = rows.findIndex((r) => r.name === row.name);
				if (i >= 0) rows[i] = { name: row.name, value: row.value };
				else rows.push({ name: row.name, value: row.value });
				return { error: null };
			},
			delete: () => ({
				eq: async (_column: string, name: string) => {
					const i = rows.findIndex((r) => r.name === name);
					if (i >= 0) rows.splice(i, 1);
					return { error: null };
				},
			}),
		}),
	} as never;
}

test("saving a key stores it encrypted and puts it to use; removing it takes it away", async () => {
	const { applyStoredSettings, saveStoredSetting, storedPublicSettings, storedSettingState } = await import("../lib/settings/store");
	const names = [SETTINGS_KEY_ENV, "STRIPE_SECRET_KEY", "PUBLIC_STRIPE_PUBLISHABLE_KEY", "RESEND_API_KEY"];
	const saved = names.map((n) => process.env[n]);
	for (const n of names) delete process.env[n];
	const rows: { name: string; value: string }[] = [];
	const supabase = fakeSettingsDb(rows);
	const opts = { userId: "0b1c7a4e-5f2b-4a52-9a5c-2e1f6d7c8b90", supabase };
	try {
		// Environment mode: the page stores nothing.
		await assert.rejects(saveStoredSetting("STRIPE_SECRET_KEY", "sk_test_1", opts), /SETTINGS_ENCRYPTION_KEY/);
		assert.equal(rows.length, 0);

		process.env[SETTINGS_KEY_ENV] = KEY;
		await assert.rejects(saveStoredSetting("SUPABASE_SERVICE_ROLE_KEY", "x", opts), /not a setting/);
		await assert.rejects(saveStoredSetting("STRIPE_SECRET_KEY", "x".repeat(5000), opts), /too long/);

		await saveStoredSetting("STRIPE_SECRET_KEY", "  sk_test_1  ", opts);
		await saveStoredSetting("PUBLIC_STRIPE_PUBLISHABLE_KEY", "pk_test_1", opts);
		assert.equal(rows.length, 2);
		assert.ok(rows.every((r) => r.value.startsWith("v1.") && !r.value.includes("_test_1")));
		assert.equal(process.env.STRIPE_SECRET_KEY, "sk_test_1");
		assert.ok(storedSettingState().applied.has("STRIPE_SECRET_KEY"));
		// The browser is handed the public one only.
		assert.deepEqual(storedPublicSettings(), { PUBLIC_STRIPE_PUBLISHABLE_KEY: "pk_test_1" });

		// A row another key encrypted is ignored, not fatal.
		rows.push({ name: "RESEND_API_KEY", value: encryptSetting("RESEND_API_KEY", "re_other", "o".repeat(40)) });
		await applyStoredSettings({ force: true, supabase });
		assert.equal(process.env.RESEND_API_KEY, undefined);
		assert.ok(storedSettingState().stored.has("RESEND_API_KEY"));
		assert.equal(process.env.STRIPE_SECRET_KEY, "sk_test_1");

		await saveStoredSetting("STRIPE_SECRET_KEY", "", opts);
		assert.equal(process.env.STRIPE_SECRET_KEY, undefined);
		assert.ok(!rows.some((r) => r.name === "STRIPE_SECRET_KEY"));

		// A database that cannot be read leaves things as they were.
		const broken = { from: () => ({ select: async () => ({ data: null, error: { message: "down" } }) }) } as never;
		await applyStoredSettings({ force: true, supabase: broken });
		assert.equal(process.env.PUBLIC_STRIPE_PUBLISHABLE_KEY, "pk_test_1");
	} finally {
		names.forEach((n, i) => {
			if (saved[i] === undefined) delete process.env[n];
			else process.env[n] = saved[i];
		});
	}
});
