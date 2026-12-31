/**
 * Settings → Keys: the one list of keys read from the four
 * stores (lib/keys/inventory.ts), and the rules the panel and routes must keep.
 *
 *  - Rows are grouped by where the key is kept: this browser, this site, the scope's own site.
 *  - Each row says whose it is, what uses it, and how its work reaches the provider.
 *  - A location's key replaces the agency's for the same provider; the agency's is marked.
 *  - Only a personal key on the site, of a kind workflows take, may be shared (K2); a device key
 *    or a sign-in never (K4).
 *  - No answer and no file the panel draws holds a key: hints only.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { keyInventory, normalizeHint, shareTargetProvider, siteHost } from "../lib/keys/inventory";
import { defaultModelOf } from "../lib/llm/own-keys/default-model";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");

const noUses = { director: null, clipping: null, contentWriting: null, svgGraphics: null };

test("rows are grouped by where the key is kept, browser first", () => {
	const groups = keyInventory({
		deviceAi: {
			providers: [{ id: "openai", connected: true, hint: "zz99", status: "ok", lastError: null }],
			uses: { ...noUses, director: { provider: "openai", model: "gpt" } },
			unlocked: false,
		},
		accountAi: {
			providers: [
				{ id: "anthropic", connected: true, hint: "a1b2", status: "ok", lastError: null },
				{ id: "gemini", connected: false, hint: null, status: "ok", lastError: null },
			],
			uses: { ...noUses, clipping: { provider: "anthropic", model: "claude" }, contentWriting: { provider: "anthropic", model: "claude" } },
		},
		accountCompute: [{ provider: "huggingface", method: "key", hint: "…9f0c", account: { name: "me-hf" }, status: "ok" }],
		workflow: [{ scope: "company", provider: "anthropic", accountName: null, hint: "…c3d4", status: "ok", message: null, details: {} }],
	});
	assert.deepEqual(groups.map((g) => g.place), ["browser", "site"]);
	const [browser, site] = groups;
	assert.equal(browser.rows.length, 1);
	assert.equal(browser.rows[0].status, "locked", "a device key behind a locked vault says so");
	assert.equal(browser.rows[0].runsOn, "tab");
	assert.deepEqual(browser.rows[0].uses, ["director"]);
	assert.equal(browser.rows[0].shareable, false, "a key in this browser is never shared (K4)");

	// Me first, then location, then agency; a key not connected is not listed.
	assert.deepEqual(site.rows.map((r) => `${r.owner}:${r.provider}`), ["me:anthropic", "me:huggingface", "company:anthropic"]);
	const claude = site.rows[0];
	assert.equal(claude.hint, "…a1b2");
	assert.deepEqual(claude.uses, ["clipping", "contentWriting"]);
	assert.equal(claude.runsOn, "siteAi");
	assert.equal(shareTargetProvider(claude), "anthropic");
	const hf = site.rows[1];
	assert.equal(hf.account, "me-hf");
	assert.equal(hf.runsOn, "siteStudio", "it also goes to the studio Space with some of the work");
	assert.equal(shareTargetProvider(hf), "huggingface");
	const agency = site.rows[2];
	assert.deepEqual(agency.uses, ["workflowWriting"]);
	assert.equal(agency.shareable, false);
});

test("a personal key with no use chosen says so", () => {
	const [, site] = keyInventory({
		accountAi: { providers: [{ id: "anthropic", connected: true, hint: "a1b2", status: "ok", lastError: null }], uses: noUses },
	});
	assert.deepEqual(site.rows[0].uses, ["notChosen"]);
});

test("a location's key replaces the agency's for the same provider", () => {
	const [, site] = keyInventory({
		workflow: [
			{ scope: "company", provider: "huggingface", accountName: "agency", hint: "…1111", status: "ok", message: null, details: {} },
			{ scope: "location", provider: "huggingface", accountName: "loc", hint: "…2222", status: "ok", message: null, details: {} },
			{ scope: "company", provider: "openai", accountName: null, hint: "…3333", status: "needs_reconnect", message: "OpenAI did not accept that key.", details: {} },
		],
	});
	const byId = new Map(site.rows.map((r) => [r.id, r]));
	assert.equal(byId.get("workflow:company:huggingface")?.replaced, true);
	assert.equal(byId.get("workflow:location:huggingface")?.replaced, false);
	assert.deepEqual(byId.get("workflow:location:huggingface")?.uses, ["workflowVoice", "workflowRender", "workflowOwnModels", "workflowMedia"]);
	assert.equal(byId.get("workflow:location:huggingface")?.runsOn, "siteStudio");
	const openai = byId.get("workflow:company:openai");
	assert.equal(openai?.status, "refused");
	assert.equal(openai?.message, "OpenAI did not accept that key.");
	assert.equal(openai?.replaced, false);
});

test("a scope forwarding to its own site, and the keys that site reports", () => {
	const groups = keyInventory({
		workflow: [{ scope: "company", provider: "site", accountName: "studio.example.com", hint: "…abcd", status: "ok", message: null, details: { url: "https://studio.example.com" } }],
		remote: {
			site: "https://studio.example.com",
			backends: [{ scope: "location", provider: "gemini", accountName: null, hint: "…eeee", status: "ok", message: null, details: {} }],
		},
	});
	assert.deepEqual(groups.map((g) => g.place), ["browser", "site", "other-site"]);
	const forward = groups[1].rows[0];
	assert.equal(forward.runsOn, "forward");
	assert.equal(forward.site, "https://studio.example.com");
	assert.deepEqual(forward.uses, ["workflowAll"]);
	const other = groups[2];
	assert.equal(other.site, "https://studio.example.com");
	assert.equal(other.rows[0].store, "remote");
	assert.equal(other.rows[0].runsOn, "kept");
	assert.equal(siteHost(other.site), "studio.example.com");
});

test("only keys on the account, of a kind workflows take, may be shared", () => {
	const [, site] = keyInventory({
		accountAi: { providers: [{ id: "gemini", connected: true, hint: "g1g1", status: "refused", lastError: "Gemini refused it." }], uses: noUses },
		accountCompute: [
			{ provider: "huggingface", method: "oauth", hint: "", account: { name: "me" }, status: "ok" },
			{ provider: "runpod", method: "key", hint: "…rrrr", account: null, status: "ok" },
			{ provider: "salad", method: "key", hint: "…ssss", account: null, status: "unchecked" },
		],
	});
	const byProvider = new Map(site.rows.map((r) => [r.provider, r]));
	const row = (p: string) => {
		const r = byProvider.get(p);
		assert.ok(r, p);
		return r;
	};
	assert.equal(shareTargetProvider(row("gemini")), null, "a refused key is not shared");
	assert.equal(shareTargetProvider(row("huggingface")), null, "a sign-in runs out: not shared");
	assert.equal(shareTargetProvider(row("runpod")), null, "workflows do not run on RunPod");
	assert.equal(shareTargetProvider(row("salad")), "salad");
	assert.equal(byProvider.get("salad")?.status, "unchecked");
	assert.deepEqual(["huggingface", "runpod", "salad"].map((p) => row(p).runsOn), ["siteStudio", "siteMachines", "siteMachines"], "only Hugging Face's goes anywhere but to its provider");
	const [browser] = keyInventory({
		deviceCompute: [
			{ provider: "huggingface", method: "key", hint: "…dddd", account: null, status: "ok" },
			{ provider: "runpod", method: "key", hint: "…eeee", account: null, status: "ok" },
		],
	});
	assert.deepEqual(browser.rows.map((r) => `${r.provider} ${r.runsOn}`), ["huggingface tabStudio", "runpod tabMachines"], "in this browser too");
});

test("hints are shown as …abcd", () => {
	assert.equal(normalizeHint("a1b2"), "…a1b2");
	assert.equal(normalizeHint("…a1b2"), "…a1b2");
	assert.equal(normalizeHint(""), null);
	assert.equal(normalizeHint(null), null);
});

test("every use, place and runs-on line has words in every language", () => {
	const langs = ["en", "es", "fr", "it", "pt", "hi", "ja", "zh"];
	for (const lang of langs) {
		const m = JSON.parse(read(`lib/i18n/messages/${lang}/keys.json`)) as Record<string, Record<string, string>>;
		for (const u of ["director", "clipping", "contentWriting", "svgGraphics", "notChosen", "myMachines", "webData", "webDataBrowser", "workflowWriting", "workflowVoice", "workflowRender", "workflowOwnModels", "workflowMedia", "workflowAll"]) {
			assert.ok(m.uses?.[u], `${lang}: uses.${u}`);
		}
		for (const r of ["tab", "tabMachines", "tabStudio", "siteAi", "siteMachines", "siteStudio", "forward", "kept"]) assert.ok(m.runsOn?.[r], `${lang}: runsOn.${r}`);
		for (const s of ["ok", "unchecked", "refused", "locked"]) assert.ok(m.status?.[s], `${lang}: status.${s}`);
		for (const g of ["browser", "site", "otherSite"]) assert.ok(m.groups?.[g], `${lang}: groups.${g}`);
		const flat = m as unknown as Record<string, string>;
		for (const k of ["linkLocation", "linkAgency", "unlinkLocation", "unlinkAgency", "linkedYours", "linkedTheirs", "runsWorkflowsAgency", "stopLinked"]) {
			assert.ok(typeof flat[k] === "string" && flat[k], `${lang}: ${k}`);
		}
		assert.match(m.add.signUpAffiliate, /\{provider\}/, `${lang}: add.signUpAffiliate names the provider`);
	}
});

test("the panel and the routes never draw or answer a key", () => {
	const panel = read("packages/actioneditor-editor/editor/settings/KeysPanel.tsx");
	// Keys reach the server only through the stores' own routes and helpers, or the share route.
	const sources = panel + read("packages/actioneditor-editor/editor/settings/compute-connect.ts");
	for (const route of ["/api/keys", "/api/user/compute-connections", "/api/highlevel-workflows/settings"]) assert.ok(sources.includes(route), route);
	assert.ok(!/ciphertext|secret_sealed|openOwnKeyForShare/.test(panel), "the panel knows nothing of sealed values");
	const route = read("app/api/keys/route.ts");
	assert.ok(!/openOwnKeyForShare|getComputeSecrets|backendSecret/.test(route), "the route itself opens no key");
	const report = read("integrations/highlevel-workflows/keys.ts");
	// The receiving end reports views with their details emptied, and leaves out its own forwarding row.
	assert.match(report, /provider !== "site"/);
	assert.match(report, /details: \{\}/);
});

test("workflows run on a person's own key as a link: the person's row says so, the scope's row says whose", () => {
	const groups = keyInventory({
		accountAi: {
			providers: [{ id: "anthropic", connected: true, hint: "awAA", status: "ok", lastError: null }],
			uses: { ...noUses, contentWriting: { provider: "anthropic", model: "claude" } },
		},
		workflow: [
			{ scope: "company", provider: "anthropic", accountName: "Pat", hint: "…awAA", status: "ok", message: null, details: {}, linked: { name: "Pat", you: true } },
			{ scope: "location", provider: "openai", accountName: "Sam", hint: "…zz11", status: "ok", message: null, details: {}, linked: { name: "Sam", you: false } },
		],
	});
	const site = groups.find((g) => g.place === "site")?.rows ?? [];
	const mine = site.find((r) => r.store === "account-ai");
	assert.deepEqual(mine?.runsWorkflowsFor, ["company"]);
	assert.deepEqual(mine?.linked, null);
	const agency = site.find((r) => r.store === "workflow" && r.owner === "company");
	assert.deepEqual(agency?.linked, { name: "Pat", you: true });
	const theirs = site.find((r) => r.store === "workflow" && r.owner === "location");
	assert.deepEqual(theirs?.linked, { name: "Sam", you: false });
});

test("a location's own key wins: the agency's link to my key is not said to run this location", () => {
	const groups = keyInventory({
		accountAi: { providers: [{ id: "anthropic", connected: true, hint: "awAA", status: "ok", lastError: null }], uses: noUses },
		workflow: [
			{ scope: "company", provider: "anthropic", accountName: "Pat", hint: "…awAA", status: "ok", message: null, details: {}, linked: { name: "Pat", you: true } },
			{ scope: "location", provider: "anthropic", accountName: null, hint: "…c3d4", status: "ok", message: null, details: {} },
		],
	});
	const mine = groups.find((g) => g.place === "site")?.rows.find((r) => r.store === "account-ai");
	assert.deepEqual(mine?.runsWorkflowsFor, []);
});

test("a link keeps no copy: the store reads the person's key at each run and marks a removed one", () => {
	const store = read("integrations/highlevel-workflows/backend-store.ts");
	assert.match(store, /secret_sealed: link \? "" :/, "a linked row seals nothing");
	assert.match(store, /\[LINKED_USER\]: setBy/, "the link names the person who chose it");
	assert.match(store, /openOwnKeyForShare\(supabase, userId, provider, connection\)/, "an AI link reads the person's key now");
	assert.match(store, /was removed by its owner/, "a removed key ends the link with a reason");
	assert.match(store, /openLinkedKey\(supabase, linked, provider, row\.details\?\.\[LINKED_KEY\] \?\? ""\)/, "of the key it was made with, whichever the person uses");
	assert.doesNotMatch(/const SHOWN_DETAILS[^;]+;/.exec(store)?.[0] ?? "LINKED_USER", /LINKED_USER|linkedUser/, "the person's id never reaches a page in details");
	// The Space and the Clore/Salad pools open keys through the same reader, so links work there too.
	for (const f of ["space.ts", "pool.ts"]) {
		const src = read(`integrations/highlevel-workflows/${f}`);
		assert.match(src, /openRowSecret/, f);
		assert.ok(!/openSealed\(/.test(src), `${f} opens no sealed copy itself`);
	}
	const keys = read("integrations/highlevel-workflows/keys.ts");
	assert.match(keys, /saveWorkflowBackend\([^)]*\{ name, connection \}\)/, "linking saves a link, not a copy");
});

test("each AI key shows its model for every job; a workflow key adds its default and its spend", async () => {
	const { WORKFLOW_KEY_JOBS, chosenWorkflowModel, cleanModelId, workflowBilledTo, workflowJobModel } = await import("../lib/llm/own-keys/workflow-models");
	const groups = keyInventory({
		accountAi: {
			providers: [{ id: "anthropic", connected: true, hint: "a1b2", status: "ok", lastError: null }],
			uses: { ...noUses, clipping: { provider: "anthropic", model: "claude-haiku-5-5" }, contentWriting: { provider: "anthropic", model: "claude-sonnet-5-5" } },
		},
		accountCompute: [{ provider: "huggingface", method: "key", hint: "…9f0c", account: null, status: "ok" }],
		workflow: [
			{
				scope: "company",
				provider: "anthropic",
				accountName: null,
				hint: "…c3d4",
				status: "ok",
				message: null,
				details: { model: "claude-fable-5-2", "model:translation": "claude-haiku-5-5" },
				usage: { calls: 3, inputTokens: 250, outputTokens: 280 },
			},
			{ scope: "company", provider: "huggingface", accountName: "hf", hint: "…1111", status: "ok", message: null, details: {}, usage: null },
		],
		remote: { site: "https://own.example.com", backends: [{ scope: "location", provider: "openai", accountName: null, hint: "…2222", status: "ok", message: null, details: { model: "x" } }] },
	});
	const rows = groups.flatMap((g) => g.rows);
	const mine = rows.find((r) => r.id === "account-ai:me:anthropic");
	assert.deepEqual(mine?.models, {
		kind: "own",
		jobs: [
			{ job: "clipping", model: "claude-haiku-5-5" },
			{ job: "contentWriting", model: "claude-sonnet-5-5" },
		],
		defaultModel: null,
	});
	const agency = rows.find((r) => r.id === "workflow:company:anthropic");
	assert.deepEqual(agency?.models, {
		kind: "workflow",
		jobs: [
			{ job: "clipping", model: null },
			{ job: "contentWriting", model: null },
			{ job: "translation", model: "claude-haiku-5-5" },
		],
		defaultModel: "claude-fable-5-2",
	});
	assert.deepEqual(agency?.usage, { calls: 3, inputTokens: 250, outputTokens: 280 });
	// Machines have no models; another site's keys are read-only and say nothing about either.
	assert.equal(rows.find((r) => r.id === "workflow:company:huggingface")?.models, null);
	assert.equal(rows.find((r) => r.id === "account-compute:me:huggingface")?.models, null);
	const remote = rows.find((r) => r.store === "remote");
	assert.equal(remote?.models, null);
	assert.equal(remote?.usage, null);

	// The details keys the server reads are the ones the page shows.
	assert.deepEqual([...WORKFLOW_KEY_JOBS], ["clipping", "contentWriting", "translation"]);
	const details = { model: "big", "model:clipping": "small" };
	assert.equal(workflowJobModel(details, "clipping"), "small");
	assert.equal(workflowJobModel(details, "translation"), "big", "no choice: the default");
	assert.equal(workflowJobModel({}, "translation"), "");
	assert.equal(chosenWorkflowModel(details, "contentWriting"), null);
	assert.equal(cleanModelId(" claude-haiku-5-5 "), "claude-haiku-5-5");
	assert.equal(cleanModelId("models/gemini-3-flash"), "models/gemini-3-flash");
	assert.equal(cleanModelId("a b"), null);
	assert.equal(cleanModelId(""), null);
	assert.equal(workflowBilledTo("company", "co1"), "workflow:company:co1");
});

test("workflow calls are recorded against the scope, and each job asks for its own model", () => {
	const store = read("integrations/highlevel-workflows/backend-store.ts");
	assert.match(store, /from\("provider_usage"\)\.insert\(/, "every answered workflow call writes a usage row");
	assert.match(store, /billed_to: workflowBilledTo\(ref\.scope, ref\.id\)/);
	assert.match(store, /linkedUserOf\(row\.details\) \?\? row\.set_by/, "kept under the key's owner, or who connected it");
	assert.match(store, /workflowJobModel\(row\.details, job\)/);
	const actions = read("integrations/highlevel-workflows/actions.ts");
	assert.match(actions, /\{ job: "translation" \}/, "translation picks the translation model");
	// Only an editor of the scope may list its key's models or change them.
	const settings = read("integrations/highlevel-workflows/settings.ts");
	assert.match(settings, /async function editableKeyRef[\s\S]*editRights\(sso, locationId, location\.companyId\)/);
});

test("the model choices and the usage line have words in every language", () => {
	const en = JSON.parse(read("lib/i18n/messages/en/keys.json")) as Record<string, Record<string, string>>;
	for (const lang of ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"]) {
		const m = JSON.parse(read(`lib/i18n/messages/${lang}/keys.json`)) as Record<string, Record<string, string>>;
		for (const group of ["models", "usage"]) {
			for (const k of Object.keys(en[group])) assert.ok(typeof m[group]?.[k] === "string" && m[group][k], `${lang}: ${group}.${k}`);
		}
		assert.match(m.models.default, /\{model\}/, `${lang}: models.default names the model`);
		for (const p of ["{calls", "{input}", "{output}"]) assert.ok(m.usage.line.includes(p), `${lang}: usage.line has ${p}`);
	}
});

test("Claude starts on its newest Opus; any listed model can still be picked", () => {
	const claude = [
		{ id: "claude-fable-5-2" },
		{ id: "claude-opus-5-5" },
		{ id: "claude-sonnet-5-5" },
		{ id: "claude-haiku-5-5" },
		{ id: "claude-opus-5-1" },
	];
	assert.equal(defaultModelOf("anthropic", claude), "claude-opus-5-5");
	// A key that cannot reach Opus starts on the first model it lists.
	assert.equal(defaultModelOf("anthropic", [{ id: "claude-sonnet-5-5" }, { id: "claude-haiku-5-5" }]), "claude-sonnet-5-5");
	assert.equal(defaultModelOf("openai", [{ id: "gpt-a" }, { id: "gpt-b" }]), "gpt-a");
	assert.equal(defaultModelOf("anthropic", []), undefined);
	// Every place that picks a first model uses the rule, never the list's first entry.
	for (const file of ["integrations/highlevel-workflows/backend-store.ts", "packages/actioneditor-editor/editor/settings/KeysPanel.tsx"]) {
		const src = read(file);
		assert.match(src, /defaultModelOf\(/, file);
		assert.doesNotMatch(src, /models\[0\]\?\.id|listModels\(key\)\)\[0\]/, file);
	}
});

test("named workflow keys: their own rows and ids, never replacing or replaced", async () => {
	const { keyInventory: inventory } = await import("../lib/keys/inventory");
	const row = (scope: "company" | "location", keyId: string | null, keyName: string | null) => ({
		scope, provider: "huggingface", accountName: "acme", hint: "…a1b2", status: "ok" as const, message: null, details: {}, keyId, keyName,
	});
	const site = inventory({ workflow: [row("company", null, null), row("location", "bbbbbbbbbb", "Client B"), row("location", "aaaaaaaaaa", "Client A")] }).find((g) => g.place === "site");
	assert.deepEqual(site?.rows.map((r) => [r.id, r.named?.name ?? null, r.replaced]), [
		["workflow:location:huggingface:aaaaaaaaaa", "Client A", false],
		["workflow:location:huggingface:bbbbbbbbbb", "Client B", false],
		["workflow:company:huggingface", null, false],
	]);
});

test("the HighLevel card removes the key on its own row, not the default one", () => {
	const card = readFileSync(new URL("../app/(embeds)/ext/settings/workflow-backends-card.tsx", import.meta.url), "utf8");
	assert.match(card, /values: null, keyId: b\.keyId/);
	assert.match(card, /const defaults = usable\.filter\(\(b\) => !b\.keyId\)/);
});

test("what workflows used of a key: a count that stopped short says so, in every language", async () => {
	const { usageLine } = await import("../lib/keys/inventory");
	const { LOCALES } = await import("../lib/i18n/locales");
	const used = { calls: 20_000, inputTokens: 1, outputTokens: 1 };
	assert.deepEqual([usageLine({ ...used, calls: 0 }), usageLine(used), usageLine({ ...used, atLeast: true })], ["usage.none", "usage.line", "usage.lineAtLeast"]);
	for (const locale of LOCALES) {
		const { usage } = JSON.parse(read(`lib/i18n/messages/${locale}/keys.json`)) as { usage: Record<string, string> };
		const placeholders = (text: string) => [...text.matchAll(/\{(\w+)[,}]/g)].map((m) => m[1]).sort();
		assert.deepEqual(placeholders(usage.lineAtLeast), ["calls", "input", "output"], locale);
		assert.notEqual(usage.lineAtLeast, usage.line, locale);
	}
	assert.match(read("packages/actioneditor-editor/editor/settings/KeysPanel.tsx"), /t\(usageLine\(row\.usage\), \{/);
});

test("a field left empty is not sent, so a key that is replaced keeps its machines' sizes and cap", async () => {
	const { typedFields } = await import("../lib/keys/workflow-fields");
	assert.deepEqual(typedFields({ apiKey: "k", keep: "0", max: "", cap: " " }), { apiKey: "k", keep: "0" });
	assert.match(read("packages/actioneditor-editor/editor/settings/KeysPanel.tsx"), /putWorkflow\(owner, provider, typedFields\(values\)/);
});

test("a workflow's key that is gone is not listed any more, also when its removal ends with a message", async (t) => {
	const React = await import("react");
	(globalThis as Record<string, unknown>).React = React;
	const { IntlProvider } = await import("use-intl");
	const { mount } = await import("./helpers/dom");
	const { default: messages } = await import("../lib/i18n/messages/en");
	const { KeysPanel } = await import("../packages/actioneditor-editor/editor/settings/KeysPanel");
	const message = "Hugging Face is disconnected, but it did not confirm that the Space is paused.";
	let backends = [{ scope: "location", provider: "huggingface", keyId: null, keyName: null, accountName: "acme", hint: "…ab12", status: "ok", message: null, details: {} }];
	const asked: string[] = [];
	globalThis.fetch = (async (input: string, init?: RequestInit) => {
		asked.push(`${init?.method ?? "GET"} ${input.split("?")[0]}`);
		if (init?.method === "PUT") {
			backends = [];
			return Response.json({ error: message }, { status: 400 });
		}
		return Response.json({ accountAi: null, accountCompute: [], highLevel: { backends, canEditLocation: true, canEditCompany: false, hasAgency: true, remote: null } });
	}) as typeof fetch;
	const page = await mount(t, React.createElement(IntlProvider, { locale: "en", timeZone: "UTC", messages, children: React.createElement(KeysPanel, { highLevel: { locationId: "loc1", companyId: "co1", ssoPayload: "x" } } as never) } as never));
	const rows = () => [...page.root.querySelectorAll("button")].filter((b) => b.textContent === "Remove").length;
	assert.equal(rows(), 1);
	await page.press(page.button("Remove Hugging Face (This location)"));
	await page.press(page.button("Yes, remove"));
	assert.deepEqual([rows(), page.root.textContent?.includes(message)], [0, true]);
	assert.deepEqual(asked.filter((a) => a !== "GET /api/user/compute-connections"), ["GET /api/keys", "PUT /api/highlevel-workflows/settings", "GET /api/keys"]);
});
