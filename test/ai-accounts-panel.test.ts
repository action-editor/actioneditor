/**
 * Settings → AI accounts (packages/actioneditor-editor/editor/ai-accounts.ts): what the cards
 * read from /api/user/provider-credentials, what the connect form sends, and the text that is
 * worked out. Also that the panel is reachable from every place the Keys panel is, that guests
 * get the sign-up card, and that a manifest's field and list names have translations with the
 * manifest's English as the fallback.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { createTranslator } from "use-intl";
import heygen from "../integrations/heygen/manifest";
import higgsfield from "../integrations/higgsfield/manifest";
import { LOCALES } from "../lib/i18n/locales";
import {
	apiErrorMessage,
	capabilityMessageKey,
	formatBalance,
	keyHintText,
	messageKeySegment,
	readConnectionAnswer,
	readProviderList,
	safeExternalUrl,
	secretsFromForm,
} from "../packages/actioneditor-editor/editor/ai-accounts";
import { PROVIDER_CAPABILITIES } from "../integrations/define";

const ROOT = path.join(import.meta.dirname, "..");
const read = (file: string) => readFileSync(path.join(ROOT, file), "utf8");
const messagesFor = (locale: string) => JSON.parse(read(`lib/i18n/messages/${locale}/aiAccounts.json`)) as Record<string, unknown>;

const DESCRIPTOR = {
	capabilities: ["video.generate", "account.browse"],
	credentialFields: [
		{ key: "keyId", label: "Key ID", secret: false },
		{ key: "keySecret", label: "Key secret", secret: true },
	],
	keysUrl: "https://vendor.example/keys",
	credentialScope: "user",
	outputPolicy: { trainingExcluded: true, reason: "terms", aiDisclosure: true },
	browse: [{ kind: "videos", label: "Videos", media: "video", importable: true, pickable: false }],
};

test("the provider list is read in the server's order, with and without a connection", () => {
	const list = readProviderList({
		providers: [
			{ id: "higgsfield", label: "Higgsfield", summary: "Yours.", descriptor: DESCRIPTOR, connection: null },
			{
				id: "heygen",
				label: "HeyGen",
				summary: "",
				descriptor: DESCRIPTOR,
				connection: {
					provider: "heygen",
					hint: "…a91f",
					account: { label: "ada@example.com", balance: { amount: 120, unit: "credits" } },
					status: "needs_reconnect",
					lastError: "Invalid API key",
					lastVerifiedAt: "2026-12-01T10:00:00Z",
					createdAt: "2026-11-30T10:00:00Z",
				},
			},
		],
	});
	assert.deepEqual(list.map((p) => p.id), ["higgsfield", "heygen"]);
	assert.equal(list[0].connection, null);
	assert.equal(list[0].descriptor.credentialFields.length, 2);
	assert.equal(list[1].connection?.status, "needs_reconnect");
	assert.equal(list[1].connection?.lastError, "Invalid API key");
	assert.deepEqual(list[1].connection?.account, { label: "ada@example.com", balance: { amount: 120, unit: "credits" } });
});

test("a body the card cannot draw gives no card and no crash", () => {
	assert.deepEqual(readProviderList(null), []);
	assert.deepEqual(readProviderList({}), []);
	assert.deepEqual(readProviderList({ providers: "no" }), []);
	assert.deepEqual(readProviderList({ providers: [null, { id: "x" }, { descriptor: DESCRIPTOR }] }), []);
	// A half-filled descriptor still draws: missing lists read as empty.
	const [half] = readProviderList({ providers: [{ id: "new", descriptor: { keysUrl: 7 } }] });
	assert.equal(half.label, "new");
	assert.deepEqual(half.descriptor.capabilities, []);
	assert.deepEqual(half.descriptor.credentialFields, []);
	assert.deepEqual(half.descriptor.browse, []);
	assert.equal(half.descriptor.keysUrl, "");
	// An unknown status is not a broken connection, and an account with no balance has none.
	const [odd] = readProviderList({ providers: [{ id: "x", descriptor: DESCRIPTOR, connection: { hint: "9z", status: "weird", account: { balance: { amount: "3" } } } }] });
	assert.equal(odd.connection?.status, "ok");
	assert.equal(odd.connection?.provider, "x");
	assert.deepEqual(odd.connection?.account, {});
});

test("a PUT answer's connection is read, and an error body gives the server's sentence", () => {
	assert.equal(readConnectionAnswer({ connection: { provider: "heygen", hint: "a91f", status: "ok", createdAt: "x" } }, "heygen")?.hint, "a91f");
	assert.equal(readConnectionAnswer({ error: "no" }, "heygen"), null);
	assert.equal(readConnectionAnswer(null, "heygen"), null);
	assert.equal(apiErrorMessage({ error: " HeyGen does not accept that key. ", code: "bad_key" }), "HeyGen does not accept that key.");
	assert.equal(apiErrorMessage({ error: "" }), null);
	assert.equal(apiErrorMessage("oops"), null);
});

test("the form sends trimmed values and names the fields still empty, in order", () => {
	const fields = DESCRIPTOR.credentialFields;
	assert.deepEqual(secretsFromForm(fields, { keyId: "  id-1\n", keySecret: " s3cret " }), { secrets: { keyId: "id-1", keySecret: "s3cret" }, missing: [] });
	assert.deepEqual(secretsFromForm(fields, { keySecret: "   " }), { secrets: {}, missing: ["keyId", "keySecret"] });
	// A value for a field the manifest does not list is never sent.
	assert.deepEqual(secretsFromForm(fields, { keyId: "a", keySecret: "b", extra: "c" }).secrets, { keyId: "a", keySecret: "b" });
});

test("message keys are made only from ids that cannot be read as a path", () => {
	assert.equal(messageKeySegment("apiKey"), "apiKey");
	assert.equal(messageKeySegment("soul-ids_2"), "soul-ids_2");
	assert.equal(messageKeySegment("a.b"), null);
	assert.equal(messageKeySegment(""), null);
	assert.equal(capabilityMessageKey("image.generate"), "imageGenerate");
	assert.equal(capabilityMessageKey("account.browse"), "accountBrowse");
	assert.equal(capabilityMessageKey("audio"), "audio");
	assert.equal(capabilityMessageKey("a..b"), null);
});

test("the key hint, the balance and the links are written safely", () => {
	assert.equal(keyHintText("…a91f"), "…a91f");
	assert.equal(keyHintText("a91f"), "…a91f");
	assert.equal(keyHintText("...a91f"), "…a91f");
	assert.equal(keyHintText(""), "");
	assert.deepEqual(formatBalance({ amount: 1200, unit: "credits" }, "en"), { number: "1,200", unit: "credits" });
	assert.deepEqual(formatBalance({ amount: 12.5, unit: "USD" }, "en"), { number: "$12.50", unit: null });
	assert.deepEqual(formatBalance({ amount: 3, unit: "" }, "en"), { number: "3", unit: null });
	assert.equal(formatBalance({ amount: Number.NaN, unit: "credits" }, "en"), null);
	assert.equal(formatBalance(undefined, "en"), null);
	assert.equal(safeExternalUrl("https://app.heygen.com/settings?nav=API"), "https://app.heygen.com/settings?nav=API");
	assert.equal(safeExternalUrl("javascript:alert(1)"), null);
	assert.equal(safeExternalUrl("http://vendor.example/keys"), null);
	assert.equal(safeExternalUrl("not a url"), null);
	assert.equal(safeExternalUrl(undefined), null);
});

test("every capability has its sentence, and the label groups hold only labels, in every language", () => {
	for (const locale of LOCALES) {
		const messages = messagesFor(locale);
		const t = createTranslator({ locale, messages: { aiAccounts: messages } as never, namespace: "aiAccounts" as never }) as unknown as {
			(key: string, values?: Record<string, string>): string;
			has(key: string): boolean;
		};
		for (const capability of PROVIDER_CAPABILITIES) {
			const key = capabilityMessageKey(capability);
			assert.ok(key && t.has(`capabilities.${key}`), `${locale}: capabilities.${key}`);
		}
		// The card looks a manifest's key up here and falls back to the manifest's English: a
		// key that is not a plain string (a nested group) would throw at render.
		for (const group of ["fieldLabels", "browseKinds", "units", "capabilities"]) {
			for (const [key, value] of Object.entries(messages[group] as Record<string, unknown>)) {
				assert.equal(typeof value, "string", `${locale}: ${group}.${key} is one message`);
			}
		}
		assert.equal(t.has("fieldLabels.notAFieldAnyoneHas"), false);
		assert.equal(t.has("providers.heygen.fields.apiKey"), false, "a per-provider override is optional");
		assert.match(t("units.credits", { amount: "1,200" }), /1,200/);
	}
});

test("the fields the shipped manifests ask for are translated", () => {
	const en = messagesFor("en");
	for (const manifest of [heygen, higgsfield]) {
		assert.ok(manifest.provider, `${manifest.id} is a provider`);
		for (const field of manifest.provider.credentialFields) {
			const key = messageKeySegment(field.key);
			assert.ok(key && typeof (en.fieldLabels as Record<string, unknown>)[key] === "string", `${manifest.id}: fieldLabels.${field.key} (add it to aiAccounts.json in each language)`);
		}
	}
});

test("the panel is fetch-only, sends the key once, and is mounted wherever the Keys panel is", () => {
	const panel = read("packages/actioneditor-editor/editor/AiAccountsPanel.tsx");
	assert.match(panel, /^"use client";/);
	assert.doesNotMatch(panel, /localStorage|sessionStorage|indexedDB|console\./, "a key is never kept or logged in the browser");
	assert.doesNotMatch(panel, /import (?!type)[^;]*from "@\/lib\/credentials\/provider-credentials"/, "only the type comes from the server module");
	assert.match(panel, /GuestSignupCard/);
	assert.match(panel, /if \(guest \|\| !getEditorHost\(\)\.libraries\.account\) return;/, "a guest never asks the server");
	assert.match(panel, /openExternalUrl\(keysUrl\)/);
	assert.match(panel, /await askConfirm\(t\("removeConfirm"/);

	// One place in the editor: Settings → Keys, not Connect AI apps.
	assert.match(read("packages/actioneditor-editor/editor/settings/SettingsDialog.tsx"), /<KeysPanel guest=\{guest\} \/>[\s\S]*?<AiAccountKeys \/>/);
	assert.match(read("packages/actioneditor-editor/editor/settings/AiAccountKeys.tsx"), /<AiAccountsPanel\b/);
	assert.doesNotMatch(read("packages/actioneditor-editor/editor/settings/AiAppsPanel.tsx"), /AiAccountsPanel/);
	assert.match(read("app/(embeds)/ext/settings/page.tsx"), /<AiAccountsPanel hideIntro \/>/);
});
