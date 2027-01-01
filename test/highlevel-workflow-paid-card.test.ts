/**
 * Paid workflow runs on the HighLevel settings page (app/(embeds)/ext/settings/workflow-paid-card.tsx and the
 * cards beside it), rendered to static HTML: nothing on a site that offers none, whether they are on for
 * everyone else, the switches and the amounts for the agency's admins only, and what a save sends. Then the
 * whole Workflows section in a page, on the settings route over tables in memory: no network.
 */

import assert from "node:assert/strict";
import { createCipheriv, createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { type TestContext, test } from "node:test";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { IntlProvider } from "use-intl";
import { type BackendView, WorkflowBackendsCard, WorkflowPayerCard } from "../app/(embeds)/ext/settings/workflow-backends-card";
import { paidBody, type PaidView, WorkflowPaidCard } from "../app/(embeds)/ext/settings/workflow-paid-card";
import { WorkflowsSection } from "../app/(embeds)/ext/settings/workflows-section";
import { GET, PUT } from "../app/api/highlevel-workflows/settings/route";
import { ACTIONS } from "../integrations/highlevel-workflows/catalog";
import { PAID_LIMITS } from "../integrations/highlevel-workflows/paid";
import { LOCALES } from "../lib/i18n/locales";
import { publicSite, setPublicSite } from "../lib/site/public-site";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";
import { mount } from "./helpers/dom";
import { fakeRest } from "./helpers/fake-rest";
import { fakeTables } from "./helpers/fake-tables";
import { callRoute, TEST_SUPABASE_URL } from "./helpers/route-call";
import { type Row, sealedConnection } from "./helpers/workflow-db";

const messagesOf = (locale: string) => ({
	highLevelWorkflows: JSON.parse(readFileSync(new URL(`../lib/i18n/messages/${locale}/highLevelWorkflows.json`, import.meta.url), "utf8")) as Record<string, string>,
});
const EN = messagesOf("en").highLevelWorkflows;
const send = async () => ({});
const reread = async () => null;

/** A text that is missing or does not format fails the test. */
function inLanguage(element: ReactElement, locale: string): ReactElement {
	const onError = (error: Error) => {
		throw error;
	};
	return createElement(IntlProvider, { locale, messages: messagesOf(locale), timeZone: "UTC", onError } as never, element);
}

/** The card as people read it. */
const render = (element: ReactElement, locale = "en") => renderToStaticMarkup(inLanguage(element, locale)).replaceAll("&#x27;", "'").replaceAll("&amp;", "&");

const PAID: PaidView = { on: false, agencyOn: false, here: null, pricesUrl: "https://site.test/ext/workflow-prices", offers: { machine: true, ai: true, kinds: ["writing", "render", "voice"], both: ["write_social_copy", "generate_clip_ideas"] } };
const MONEY: PaidView["money"] = {
	capMicros: 50_000_000,
	spentMicros: 12_340_000,
	owedMicros: 0,
	prices: { copyAi: 12_500, copyMachine: 50_000, translateAi: 20_000, render: 100_000 },
	aiSteps: ["copy", "clips", "translate"],
};
const card = (paid: PaidView | null | undefined, canEditCompany = false, locale = "en") => render(createElement(WorkflowPaidCard, { paid, canEditCompany, send, reread }), locale);

test("a site that offers no paid runs shows no card", () => {
	assert.equal(card(null, true), "");
	assert.equal(card(undefined, true), "");
});

test("everyone but the agency's admins sees whether paid runs are on, who can change it and the prices, and no amounts", () => {
	const off = card(PAID);
	assert.match(off, /Paid runs are off for this location\./);
	assert.match(off, /Only an agency admin can change this\./);
	assert.match(off, /<a [^>]*href="https:\/\/site\.test\/ext\/workflow-prices"[^>]*>See the prices<\/a>/);
	assert.match(card({ ...PAID, on: true }), /Paid runs are on for this location\./);
	// The server leaves the amounts out for them; the card shows none either way.
	for (const html of [off, card({ ...PAID, on: true, money: { ...MONEY, owedMicros: 1_500_000 } as PaidView["money"] })]) assert.doesNotMatch(html, /<form|<select|<input|\$\d/);
});

test("the agency's admin sees both switches, the monthly limit, this month's amount and the prices", () => {
	const html = card({ ...PAID, on: true, agencyOn: true, money: MONEY }, true);
	assert.match(html, /Paid runs are on for this location\./);
	const [agency, here] = [...html.matchAll(/<select[^>]*>.*?<\/select>/g)].map((m) => m[0]);
	assert.match(agency, /<option value="on" selected="">On<\/option>/);
	assert.match(here, /<option value="" selected="">Follow the default<\/option>/);
	assert.match(html, /<input[^>]*type="number"[^>]*required=""[^>]*value="50"/);
	assert.match(html, /This month so far, all locations together: \$12\.34,/);
	// In the order of the steps, whatever order the settings keep them in; our AI's price is on top of the machine's.
	const rows = [...html.matchAll(/<span>([^<]*)<\/span><span>([^<]*)<\/span>/g)].map((m) => [m[1], m[2]]);
	assert.deepEqual(rows, [
		["Render a template", "$0.10"],
		["Write a caption", "$0.05, plus $0.0125 for Action Editor's AI"],
		["Translate text, for each language", "$0.02"],
	]);
	assert.doesNotMatch(html, /have not gone through/);
	assert.doesNotMatch(html, /Only an agency admin/);
});

test("a price by the minute is shown with what a run costs at least and at most, in every language", () => {
	const timed = { ...MONEY, prices: { ...MONEY?.prices, render: { minute: 100_000, least: 50_000, most: 2_000_000 } } } as PaidView["money"];
	const html = card({ ...PAID, on: true, agencyOn: true, money: timed }, true);
	assert.match(html, /<span>Render a template<\/span><span>\$0\.10 a minute, from \$0\.05 to \$2\.00 for a run<\/span>/);
	assert.match(html, /A price a minute is for each minute that the machine works on a run, not for the wait before it\. A run that takes long costs more, up to its highest price\. While it works, that highest price counts toward the limit\./);
	// A translation's languages are one run then, and its name does not say "for each language".
	const translation = (translateMachine: unknown, locale = "en") => card({ ...PAID, on: true, agencyOn: true, money: { ...MONEY, aiSteps: [], prices: { translateMachine } } as unknown as PaidView["money"] }, true, locale);
	assert.match(translation(20_000), /<span>Translate text, for each language<\/span>/);
	for (const locale of LOCALES) assert.ok(translation({ minute: 20_000, least: 20_000, most: 1_000_000 }, locale).includes(`<span>${messagesOf(locale).highLevelWorkflows.paidPrice_translateMinute}</span>`), locale);
	assert.doesNotMatch(card({ ...PAID, on: true, agencyOn: true, money: MONEY }, true), /a minute/i);
	for (const locale of LOCALES) {
		const text = card({ ...PAID, on: true, agencyOn: true, money: timed }, true, locale);
		const cell = text.match(new RegExp(`<span>${messagesOf(locale).highLevelWorkflows.paidPrice_render}</span><span>([^<]*)</span>`))?.[1] ?? "";
		assert.deepEqual((cell.match(/\d+[.,]\d+/g) ?? []).map((n) => n.replace(",", ".")).sort(), ["0.05", "0.10", "2.00"], `${locale}: ${cell}`);
	}
});

test("where a workflow run costs something itself, the limit says that this does not count toward it, in every language", () => {
	const shown = (runMicros: number | null, locale = "en") => render(createElement(WorkflowPaidCard, { paid: { ...PAID, money: MONEY }, runMicros, canEditCompany: true, send, reread }), locale);
	assert.match(shown(10_000), /when HighLevel charges it later\.<\/p><p[^>]*>The \$0\.01 for each workflow run does not count toward this limit, and is charged where paid runs are off too\.<\/p>/);
	assert.doesNotMatch(shown(null), /for each workflow run/);
	for (const locale of LOCALES) assert.match(shown(10_000, locale), /0[.,]01/, locale);
	assert.doesNotMatch(render(createElement(WorkflowPaidCard, { paid: PAID, runMicros: 10_000, canEditCompany: false, send, reread })), /\$\d/, "for the agency's admins, as the limit is");
});

test("a limit is needed only to turn paid runs on, and this location's own choice is shown", () => {
	const html = card({ ...PAID, here: false, money: { ...MONEY, capMicros: null } as PaidView["money"] }, true);
	assert.doesNotMatch(html, /required/);
	assert.match(html, /<input[^>]*value=""/);
	const [agency, here] = [...html.matchAll(/<select[^>]*>.*?<\/select>/g)].map((m) => m[0]);
	assert.match(agency, /<option value="off" selected="">Off<\/option>/);
	assert.match(here, /<option value="off" selected="">Off<\/option>/);
});

test("charges that have not gone through are said, with what may be the reason and what stops, in every language", () => {
	const owing = (locale: string) => card({ ...PAID, on: true, agencyOn: true, money: { ...MONEY, owedMicros: 1_500_000 } as PaidView["money"] }, true, locale);
	assert.match(owing("en"), /Charges of \$1\.50 have not gone through, for example because the wallet is empty or Action Editor was uninstalled at the location\. Paid runs stop at a location until its charge goes through\./);
	// A location without the app owes too, and nobody refused that charge.
	const refused = /refused|rechaz|refus|अस्वीकार|rifiut|拒否|recus|拒绝/;
	for (const locale of LOCALES) {
		assert.doesNotMatch(messagesOf(locale).highLevelWorkflows.paidOwed, refused, locale);
		assert.match(owing(locale), /1[.,]50/, locale);
	}
});

test("each field is inside its label", () => {
	const html = card({ ...PAID, money: MONEY }, true);
	const fields = html.match(/<(select|input)/g) ?? [];
	const labelled = html.match(/<label[^>]*>[^<]+<(select|input)/g) ?? [];
	assert.equal(fields.length, 3);
	assert.equal(labelled.length, fields.length);
});

test("the card names only what can be chosen now", () => {
	const says = (machine: boolean, ai: boolean) => {
		const html = card({ ...PAID, offers: { ...PAID.offers, machine, ai } });
		return [/machines under Where it runs/.test(html), /AI under AI key/.test(html), /no machines or AI ready/.test(html)];
	};
	assert.deepEqual(says(true, true), [true, true, false]);
	assert.deepEqual(says(true, false), [true, false, false]);
	assert.deepEqual(says(false, true), [false, true, false]);
	assert.deepEqual(says(false, false), [false, false, true]);
});

test("the steps that need both are named, and only those", () => {
	const says = (both: string[] | undefined, locale = "en") => card({ ...PAID, offers: { ...PAID.offers, both } }, false, locale);
	assert.match(says(["generate_clip_ideas", "write_social_copy"]), /<p[^>]*>Write a caption and Generate clip ideas: Action Editor's AI also needs Action Editor's machines, so choose both\.<\/p>/);
	assert.match(says(["generate_clip_ideas"]), /<p[^>]*>Generate clip ideas: Action Editor's AI also needs/);
	for (const none of [[], undefined]) assert.doesNotMatch(says(none), /choose both/);
	for (const locale of LOCALES) assert.ok(says(["write_social_copy"], locale).includes(`${messagesOf(locale).highLevelWorkflows.paidPrice_copy}`), locale);
});

test("the steps that need no AI key on this site's machines are named, with what one costs there", () => {
	const own = { ...PAID, offers: { ...PAID.offers, both: [], own: ["write_social_copy", "generate_clip_ideas"] } };
	const said = card(own);
	assert.match(said, /<p[^>]*>Write a caption and Generate clip ideas: Action Editor's AI is included in the price of Action Editor's machines\. A step uses it when you choose it under AI key, or when no AI key of yours is connected\.<\/p>/);
	assert.doesNotMatch(said, /choose both/);
	assert.doesNotMatch(card(PAID), /is included/);
	const prices = { copyMachine: 50_000, copyAi: 12_500, translateMachine: 10_000, translateAi: 20_000 };
	const costs = card({ ...own, money: { ...(MONEY as NonNullable<PaidView["money"]>), prices, aiSteps: [] } }, true);
	assert.match(costs, /Write a caption<\/span><span>\$0\.05<\/span>/, "the machine's price is all");
	assert.match(costs, /Translate text, for each language<\/span><span>\$0\.01<\/span>/);
	for (const locale of LOCALES) {
		const text = card(own, false, locale);
		assert.ok(text.includes(messagesOf(locale).highLevelWorkflows.paidPrice_clips) && !/\{\w+\}/.test(text), locale);
	}
});

test("a save sends only what was changed: a switch or a limit left alone is not in it, and an emptied limit is none", () => {
	assert.deepEqual(paidBody("company", "on", " 50 "), { scope: "company", paid: { on: true, capUsd: "50" } });
	assert.deepEqual(paidBody("company", "off"), { scope: "company", paid: { on: false } });
	assert.deepEqual(paidBody("company", null, "50"), { scope: "company", paid: { capUsd: "50" } });
	assert.deepEqual(paidBody("company", null, " "), { scope: "company", paid: { capUsd: null } });
	assert.deepEqual(paidBody("location", "on"), { scope: "location", paid: { on: true } });
	assert.deepEqual(paidBody("location", "off"), { scope: "location", paid: { on: false } });
	// Null: this location follows the agency again.
	assert.deepEqual(paidBody("location", ""), { scope: "location", paid: { on: null } });
});

test("work with nothing connected can be a paid run where that kind of work is offered", () => {
	const lines = (payable: string[], backends: BackendView[] = []) => {
		const html = render(createElement(WorkflowBackendsCard, { backends, hasAgency: true, payer: null, payable, canEditLocation: false, canEditCompany: false, send }));
		return Object.fromEntries([...html.matchAll(/<span>([^<]*)<\/span><span[^>]*>([^<]*)<\/span>/g)].map((m) => [m[1], m[2]]));
	};
	const writing = "Writing: captions, clip ideas, translation";
	const voice = "Voice and narration";
	const render_ = "Rendering and transcribing";
	const media = "AI images and video";
	const none = "No backend";
	const payable = "No backend; a step can choose a paid run";
	assert.deepEqual(lines([]), { [writing]: none, [voice]: none, [render_]: none, [media]: none });
	assert.deepEqual(lines(["render"]), { [writing]: none, [voice]: none, [render_]: payable, [media]: none });
	assert.deepEqual(lines(PAID.offers.kinds), { [writing]: payable, [voice]: payable, [render_]: payable, [media]: none });
	const key: BackendView = {
		scope: "location",
		provider: "openai",
		keyId: null,
		keyName: null,
		accountName: null,
		hint: "",
		status: "ok",
		message: null,
		details: {},
		updatedAt: "2026-12-29T00:00:00Z",
	};
	assert.equal(lines(PAID.offers.kinds, [key])[writing], "OpenAI · This location");
});

test("while no machine can work for this site the card names what its owner has to set, in every language, unless another site runs the steps", () => {
	const shown = (machinesMissing: string[] | undefined, locale = "en", backends: BackendView[] = []) =>
		render(createElement(WorkflowBackendsCard, { backends, machinesMissing, hasAgency: true, payer: null, payable: [], canEditLocation: false, canEditCompany: false, send }), locale);
	assert.match(
		shown(["PUBLIC_APP_URL", "WORKER_TOKEN_SECRET"]),
		/Machines cannot work for this site yet: its owner still has to set PUBLIC_APP_URL and WORKER_TOKEN_SECRET\. Until then a step that needs a machine takes its Limit reached branch, and no Clore or SaladCloud key can be added\./,
	);
	for (const locale of LOCALES) {
		const html = shown(["WORKER_TOKEN_SECRET"], locale);
		for (const name of ["WORKER_TOKEN_SECRET", "Limit reached", "Clore", "SaladCloud"]) assert.ok(html.includes(name), `${locale}: ${name}`);
		for (const none of [undefined, []]) assert.doesNotMatch(shown(none, locale), /WORKER_TOKEN_SECRET|<p style="[^"]*#92400e/, locale);
	}
	const site: BackendView = { scope: "company", provider: "site", keyId: null, keyName: null, accountName: null, hint: "", status: "ok", message: null, details: { url: "https://other.test" }, updatedAt: "2026-12-29T00:00:00Z" };
	const forwarding = shown(["WORKER_TOKEN_SECRET"], "en", [site]);
	assert.ok(forwarding.includes("https://other.test") && !forwarding.includes("WORKER_TOKEN_SECRET"));
});

test("Who pays says that a paid run is not part of the choice, only where paid runs are offered", () => {
	const payer = { effective: "location" as const, location: null, company: "location" as const };
	const note = /A paid run is charged to the wallet HighLevel bills for this location/;
	assert.match(render(createElement(WorkflowPayerCard, { payer, paidOffered: true, canEditCompany: false, send })), note);
	assert.doesNotMatch(render(createElement(WorkflowPayerCard, { payer, paidOffered: false, canEditCompany: false, send })), note);
});

test("the list of recent runs marks a paid one", () => {
	const section = readFileSync(new URL("../app/(embeds)/ext/settings/workflows-section.tsx", import.meta.url), "utf8");
	assert.match(section, /r\.paid \? ` · \$\{t\("paidRun"\)\}`/);
});

test("in every language the card names the step's fields and choices as HighLevel shows them, in English", () => {
	const fields = ACTIONS.flatMap((a) => a.fields);
	const labels = ["aiKey", "runOn"].map((key) => fields.find((f) => f.key === key)?.label ?? "");
	assert.deepEqual(labels, ["AI key", "Where it runs"]);
	for (const locale of LOCALES) {
		const html = card({ ...PAID, on: true, agencyOn: true, money: { ...MONEY, owedMicros: 1 } as PaidView["money"] }, true, locale);
		for (const name of [...labels, "Action Editor's machines", "Action Editor's AI", "Automatic", "Limit reached", "Drip"]) assert.ok(html.includes(name), `${locale}: ${name}`);
		assert.ok(messagesOf(locale).highLevelWorkflows.paidWaiting.includes(String(PAID_LIMITS.waiting)), `${locale}: how many paid runs can wait`);
		for (const offers of [{ machine: true, ai: false }, { machine: false, ai: true }, { machine: false, ai: false }]) assert.ok(card({ ...PAID, offers: { ...offers, kinds: [] } }, false, locale));
	}
});

test("in every language the texts say when a run counts, and what uninstalling for the whole agency removes", () => {
	const sentences = (text: string) => text.split(/[.。।]/).filter((part) => part.trim()).length;
	assert.match(EN.paidCapNote, /A run counts in the month it started, even when HighLevel charges it later\.$/);
	assert.match(EN.paidReinstall, /Uninstalling for the whole agency also turns paid runs off and removes the agency's own keys and machines; the monthly limit is kept\.$/);
	for (const locale of LOCALES) {
		const { paidCapNote, paidReinstall } = messagesOf(locale).highLevelWorkflows;
		assert.equal(sentences(paidCapNote), 5, `${locale}: ${paidCapNote}`);
		assert.match(paidReinstall, /agenc|agency|agence|agenzia|agência|एजेंसी|エージェンシー|代理商/, locale);
	}
});

test("on a site with a name of its own the cards say that name, in every language, and French joins it to de and que", () => {
	const all = (locale: string) => {
		const owing = { ...PAID, on: true, agencyOn: true, money: { ...MONEY, owedMicros: 1_500_000 } } as PaidView;
		const offers = [owing.offers, { ...owing.offers, ai: false }, { ...owing.offers, machine: false }, { ...owing.offers, machine: false, ai: false }];
		return [
			...offers.map((o) => card({ ...owing, offers: o }, true, locale)),
			render(createElement(WorkflowBackendsCard, { backends: [], hasAgency: true, payer: null, payable: [], canEditLocation: false, canEditCompany: false, send }), locale),
		].join("\n");
	};
	const product = publicSite();
	const asProduct = Object.fromEntries(LOCALES.map((locale) => [locale, all(locale)]));
	const named = (name: string, locale: string) => {
		setPublicSite({ ...product, name });
		return all(locale);
	};
	try {
		for (const locale of LOCALES) {
			const own = named("Acme Video", locale);
			// A name that is not filled in stands there as {site}.
			assert.ok(own.includes("Acme Video's machines") && own.includes("Acme Video's AI") && !/Action Editor|[{}]/.test(own), locale);
			// Both names start with a vowel, so nothing but the name differs in French either.
			assert.equal(own.replaceAll("Acme Video", "Action Editor"), asProduct[locale], locale);
		}
		assert.match(asProduct.fr, /les machines et l'IA d'Action Editor.* parce que le portefeuille est vide ou qu'Action Editor a été désinstallé.* sont les prix d'Action Editor/s);
		assert.match(named("Studio Nord", "fr"), /les machines et l'IA de Studio Nord.* parce que le portefeuille est vide ou que Studio Nord a été désinstallé.* sont les prix de Studio Nord/s);
	} finally {
		setPublicSite(product);
	}
});

test("the links in the cards look like links", () => {
	const space: BackendView = { scope: "location", provider: "huggingface", keyId: null, keyName: null, accountName: "acme", hint: "", status: "ok", message: null, details: { space: "acme/worker" }, updatedAt: "2026-12-29T00:00:00Z" };
	const html = card(PAID) + render(createElement(WorkflowBackendsCard, { backends: [space], hasAgency: true, payer: null, payable: [], canEditLocation: true, canEditCompany: true, send }));
	const links = html.match(/<a [^>]*>/g) ?? [];
	assert.equal(links.length, 3);
	for (const link of links) assert.match(link, /style="color:var\(--accent-11\);text-decoration:underline"/);
});

test("a connection that is being closed has no sizes to change", () => {
	const clore = (details: Record<string, string>): BackendView => ({ scope: "company", provider: "clore", keyId: null, keyName: null, accountName: null, hint: "", status: "ok", message: null, details, updatedAt: "" });
	const html = (details: Record<string, string>) => render(createElement(WorkflowBackendsCard, { backends: [clore(details)], hasAgency: true, payer: null, payable: [], canEditLocation: true, canEditCompany: true, send }));
	assert.deepEqual([html({}).includes(`>${EN.poolChange}<`), html({ closing: "1" }).includes(`>${EN.poolChange}<`)], [true, false]);
});

// ── The section in a page, on its route ─────────────────────────────────────

const SECRET = "shared-secret-for-tests";

/** What HighLevel's frame hands the page: who looks, and where (lib/ghl/sso.ts reads it). */
function payload(context: Record<string, string>): string {
	const salt = randomBytes(8);
	let key: Buffer = Buffer.alloc(0);
	for (let last: Buffer = Buffer.alloc(0); key.length < 48; key = Buffer.concat([key, last])) last = createHash("md5").update(Buffer.concat([last, Buffer.from(SECRET), salt])).digest();
	const cipher = createCipheriv("aes-256-cbc", key.subarray(0, 32), key.subarray(32, 48));
	return Buffer.concat([Buffer.from("Salted__"), salt, cipher.update(JSON.stringify(context)), cipher.final()]).toString("base64");
}

/** The section as an admin of the agency opens it at loc1. `rule`: the agency's switch and limit as they are saved. */
async function opened(t: TestContext, rule: { allowed: boolean; cap_micros: number | null }, over: { locale?: string; trouble?: (table: string, method: string) => boolean; workerSecret?: string; backends?: Row[]; site?: Partial<typeof SITE_SETTING_DEFAULTS>; month?: Row; role?: string } = {}) {
	process.env.PUBLIC_SUPABASE_URL = TEST_SUPABASE_URL;
	process.env.SUPABASE_SERVICE_ROLE_KEY = "service-key-for-tests";
	process.env.GHL_SHARED_SECRET = SECRET;
	process.env.PUBLIC_APP_URL = "https://app.test";
	process.env.WORKER_TOKEN_SECRET = over.workerSecret ?? "worker-secret-for-tests";
	process.env.GHL_CLIENT_ID = "app123-client";
	process.env.GHL_WORKFLOW_ACTION_SECRET = "workflow-secret-for-tests";
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, workflowPaid: true, workflowPaidMeter: { id: "meter-1234567", minMicros: 10_000, maxMicros: 5_000_000 }, workflowPaidPrices: { render: 100_000, copyMachine: 60_000, copyAi: 12_500 }, ...over.site });
	const house = { company_id: "house", location_id: null, key_id: "", status: "ok" };
	const db = fakeTables({
		ghl_connections: [{ id: "conn1", user_id: "u1", company_id: "co1" }],
		ghl_connection_users: [{ id: "cu1", connection_id: "conn1", user_id: "u1" }],
		ghl_locations: [{ id: "row1", location_id: "loc1", connection_id: "conn1", user_id: "u1", is_active: true, updated_at: "2026-01-01" }],
		ghl_workflow_backends: [{ ...house, provider: "clore", details: {} }, { ...house, provider: "anthropic", details: { model: "claude-haiku-9" } }, ...(over.backends ?? [])],
		ghl_workflow_paid: [{ company_id: "co1", location_id: "", ...rule }],
	});
	/** Which requests to the database fail from now on. */
	const database = { trouble: over.trouble ?? (() => false) };
	const sent: unknown[] = [];
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		if (typeof input === "string" && input.startsWith("/api/")) {
			const body = init?.body ? JSON.parse(String(init.body)) : undefined;
			if (body) sent.push(body);
			const { status, json } = await callRoute(body ? PUT : GET, input, { userId: "u1", method: init?.method, body, headers: init?.headers as Record<string, string> });
			return Response.json(json, { status });
		}
		const request = new Request(input, init);
		const table = new URL(request.url).pathname.split("/").at(-1) ?? "";
		if (database.trouble(table, request.method)) return Response.json({ message: "the database is busy" }, { status: 400 });
		if (table === "workflow_paid_month") return Response.json([{ spent_micros: 0, owed_micros: 0, ...over.month }]);
		return fakeRest(db, request);
	}) as typeof fetch;

	const locale = over.locale ?? "en";
	const texts = messagesOf(locale).highLevelWorkflows;
	const ssoPayload = payload({ userId: "hl1", companyId: "co1", activeLocation: "loc1", role: over.role ?? "admin", type: "agency" });
	const page = await mount(t, inLanguage(createElement(WorkflowsSection, { apiUrl: "/api/highlevel-workflows/settings?locationId=loc1", ssoPayload }), locale));
	const box = (heading: string) => [...page.root.querySelectorAll("h3")].find((h) => h.textContent === heading)?.parentElement ?? null;
	const form = (name: string) => box(texts.paidHeading)?.querySelector(`form[aria-label="${name}"]`) ?? assert.fail(`no form "${name}"`);
	return {
		page,
		texts,
		sent,
		database,
		rule: db.tables.ghl_workflow_paid[0] as { allowed: boolean; cap_micros: number | null },
		/** Every rule there is: the location ("" is the agency), its switch, its limit. */
		rules: () => db.tables.ghl_workflow_paid.map((r) => [r.location_id, r.allowed, r.cap_micros ?? null]),
		/** The card under this heading; null when there is none. */
		box,
		/** What the card says after a save. */
		said: (heading = texts.paidHeading) => page.said(box(heading) ?? assert.fail(`no card "${heading}"`)),
		field: (name: string, label: string) => page.field(label, form(name)),
		choose: (name: string, label: string, value: string) => page.type(page.field(label, form(name)), value),
		save: (name: string) => page.press(page.button(texts.poolSave, form(name))),
	};
}

test("a change this copy of the site does not know is refused, and takes no limit away", async (t) => {
	await opened(t, { allowed: true, cap_micros: 50_000_000 });
	const ssoPayload = payload({ userId: "hl1", companyId: "co1", activeLocation: "loc1", role: "admin", type: "agency" });
	const put = (body: unknown) => fetch("/api/highlevel-workflows/settings?locationId=loc1", { method: "PUT", headers: { "x-ghl-sso": ssoPayload }, body: JSON.stringify(body) });
	assert.equal((await put({ scope: "company", monthlyRuns: 40 })).status, 200);
	const res = await put({ scope: "company", somethingNewer: true });
	assert.deepEqual([res.status, await res.json()], [400, { error: "Nothing to change was sent. Reload the page." }]);
	const limits = await (await fetch("/api/highlevel-workflows/settings?locationId=loc1", { headers: { "x-ghl-sso": ssoPayload } })).json();
	assert.match(JSON.stringify(limits), /"monthlyRuns":40\b/);
});

test("in a page: a site whose machines cannot sign in to it says so to the agency, and offers its AI alone", async (t) => {
	for (const [workerSecret, missing] of [["worker-secret-for-tests", false], ["", true]] as const) {
		await t.test(missing ? "not set" : "set", async (t) => {
			const { page, box } = await opened(t, { allowed: true, cap_micros: 50_000_000 }, { workerSecret });
			assert.equal(/its owner still has to set WORKER_TOKEN_SECRET\./.test(page.root.textContent ?? ""), missing);
			assert.equal(/machines under Where it runs/.test(box(EN.paidHeading)?.textContent ?? ""), !missing);
		});
	}
});

test("in a page: on a site with a name of its own the whole section says that name", async (t) => {
	const product = publicSite();
	setPublicSite({ ...product, name: "Acme Video" });
	t.after(() => setPublicSite(product));
	const { page } = await opened(t, { allowed: true, cap_micros: 50_000_000 });
	const text = page.root.textContent ?? "";
	assert.match(text, /Acme Video triggers start your workflows, and Acme Video actions run in them\..*Acme Video's workflow triggers and actions are free\./s);
	assert.doesNotMatch(text, /Action Editor|[{}]/);
});

/** What a workflow run costs itself, and an agency with 12 of them this month. */
const CHARGED = { site: { workflowPaidRunMicros: 10_000 }, month: { runs: 12, runs_micros: 120_000 } };

test("in a page: where a workflow run costs something itself, that is said in place of 'free', with this month's for the agency's admin", async (t) => {
	const lines = (root: Element) => [...root.querySelectorAll("p")].map((p) => p.textContent ?? "");
	await t.test("its price, also where paid runs are off", async (t) => {
		const { page } = await opened(t, { allowed: false, cap_micros: null }, CHARGED);
		const said = lines(page.root);
		assert.ok(said.some((line) => /^Each workflow run with a step of Action Editor in it costs \$0\.01, once, however many of those steps it has and whatever they run on\./.test(line)));
		assert.ok(said.includes("This month so far, at all the agency's locations together: 12 workflow runs, $0.12."));
		assert.doesNotMatch(said.join(), /are free/);
	});
	await t.test("somebody else reads the price, and not what the agency pays", async (t) => {
		const { page } = await opened(t, { allowed: true, cap_micros: 50_000_000 }, { ...CHARGED, role: "user" });
		assert.match(page.root.textContent ?? "", /costs \$0\.01, once/);
		assert.doesNotMatch(page.root.textContent ?? "", /This month so far|\$0\.12/);
	});
	await t.test("a price that no meter takes is not charged, and not said", async (t) => {
		const { page } = await opened(t, { allowed: true, cap_micros: 50_000_000 }, { ...CHARGED, site: { workflowPaidRunMicros: 1_000 } });
		assert.match(page.root.textContent ?? "", /are free/);
		assert.doesNotMatch(page.root.textContent ?? "", /costs \$0\.001/);
	});
});

test("in a page: the price of a workflow run is said in every language, with the site's own name", async (t) => {
	const product = publicSite();
	t.after(() => setPublicSite(product));
	for (const name of ["Acme Video", "Studio Nord"]) {
		setPublicSite({ ...product, name });
		for (const locale of LOCALES) {
			await t.test(`${locale}, ${name}`, async (t) => {
				const { page, texts } = await opened(t, { allowed: true, cap_micros: 50_000_000 }, { ...CHARGED, locale });
				const text = page.root.textContent ?? "";
				const [costs, month] = [texts.billingRun, texts.runMonth].map((message) => message.split(/\{/)[0]);
				assert.ok(text.includes(month), `${locale}: this month's`);
				// French joins the name to the "de" before it, which is looked at below.
				assert.ok(costs === "" || text.includes(costs.replace(/ de $/, " d")), `${locale}: the price`);
				// A long wait between two steps can cost it twice, and nobody is to find that out from the wallet.
				const twice = texts.billingRun.split(/(?<=[.。।])\s*/).find((sentence) => sentence.includes("24"));
				assert.ok(twice && text.includes(twice), `${locale}: steps that are far apart`);
				assert.ok((text.match(/0[.,]01/g) ?? []).length >= 2 && /0[.,]12/.test(text) && text.includes("12"), locale);
				assert.doesNotMatch(text, /Action Editor|[{}]/, locale);
				if (locale === "fr") assert.match(text, name === "Acme Video" ? /une étape d'Acme Video coûte/ : /une étape de Studio Nord coûte/);
			});
		}
	}
});

test("in a page: a save changes only what was changed there, and what another admin changed since stays", async (t) => {
	const { choose, field, save, sent, rule, rules, said } = await opened(t, { allowed: true, cap_micros: 50_000_000 });
	assert.deepEqual([field(EN.payerAllLabel, EN.payerAllLabel).value, field(EN.payerAllLabel, EN.paidCap).value], ["on", "50"]);
	// Another admin lowers the limit while this page is open, and this one turns paid runs off.
	rule.cap_micros = 20_000_000;
	await choose(EN.payerAllLabel, EN.payerAllLabel, "off");
	await save(EN.payerAllLabel);
	assert.deepEqual(sent.splice(0), [{ scope: "company", paid: { on: false } }]);
	assert.deepEqual(rules(), [["", false, 20_000_000]]);
	assert.deepEqual([field(EN.payerAllLabel, EN.paidCap).value, said()], ["20", ["Saved."]]);
	// The other way round: another admin turns them on again, and this one raises the limit.
	rule.allowed = true;
	await choose(EN.payerAllLabel, EN.paidCap, "75");
	await save(EN.payerAllLabel);
	assert.deepEqual(sent.splice(0), [{ scope: "company", paid: { capUsd: "75" } }]);
	assert.deepEqual(rules(), [["", true, 75_000_000]]);
	assert.equal(field(EN.payerAllLabel, EN.payerAllLabel).value, "on");
});

test("in a page: that a step can choose a paid run is said only while they are on", async (t) => {
	const { page, choose, save } = await opened(t, { allowed: true, cap_micros: 50_000_000 });
	assert.match(page.root.textContent ?? "", /a step can choose a paid run/);
	await choose(EN.payerAllLabel, EN.payerAllLabel, "off");
	await save(EN.payerAllLabel);
	assert.doesNotMatch(page.root.textContent ?? "", /a step can choose a paid run/);
});

test("in a page: an emptied limit is asked for while paid runs are on, and is taken away with them off", async (t) => {
	const { choose, field, save, sent, rules, said } = await opened(t, { allowed: true, cap_micros: 50_000_000 });
	await choose(EN.payerAllLabel, EN.paidCap, "");
	await save(EN.payerAllLabel);
	assert.deepEqual([sent, rules()], [[], [["", true, 50_000_000]]], "the browser asks for it");
	await choose(EN.payerAllLabel, EN.payerAllLabel, "off");
	await save(EN.payerAllLabel);
	assert.deepEqual(sent, [{ scope: "company", paid: { on: false, capUsd: null } }]);
	assert.deepEqual([rules(), field(EN.payerAllLabel, EN.paidCap).value, said()], [[["", false, null]], "", ["Saved."]]);
});

test("in a page: a location cannot be turned on before the agency has a limit, which is said in the person's language", async (t) => {
	const { choose, save, sent, texts, rules, said } = await opened(t, { allowed: false, cap_micros: null }, { locale: "es" });
	await choose(texts.locationTotal, texts.locationTotal, "on");
	await save(texts.locationTotal);
	assert.deepEqual([sent, said()], [[], ["Guarda primero un tope mensual para la agencia. Después puedes activar las ejecuciones de pago en esta ubicación."]]);
	await choose(texts.payerAllLabel, texts.paidCap, "50");
	await save(texts.payerAllLabel);
	await save(texts.locationTotal);
	assert.deepEqual(rules(), [["", false, 50_000_000], ["loc1", true, null]]);
	assert.deepEqual(said(), [texts.saved]);
});

test("in a page: a limit saved elsewhere since counts, and where it cannot be read the server decides", async (t) => {
	const { choose, field, save, sent, rule, rules, said, database } = await opened(t, { allowed: false, cap_micros: null });
	await choose(EN.locationTotal, EN.locationTotal, "on");
	database.trouble = (table, method) => table === "workflow_paid_month" && method === "POST";
	await save(EN.locationTotal);
	assert.deepEqual([sent.splice(0).length, said()], [1, ["Set the agency's monthly limit for paid runs first."]]);
	database.trouble = () => false;
	// In another tab.
	rule.cap_micros = 50_000_000;
	await save(EN.locationTotal);
	assert.deepEqual([rules(), said()], [[["", false, 50_000_000], ["loc1", true, null]], ["Saved."]]);
	assert.deepEqual([field(EN.payerAllLabel, EN.paidCap).value, field(EN.locationTotal, EN.locationTotal).value], ["50", "on"]);
});

test("in a page: after a refused change the fields show what is saved now, and what was chosen stays chosen", async (t) => {
	const { choose, field, save, sent, rule, rules, said } = await opened(t, { allowed: false, cap_micros: 500_000_000 });
	// Another admin takes the limit away while this page shows 500.
	rule.cap_micros = null;
	await choose(EN.payerAllLabel, EN.payerAllLabel, "on");
	await save(EN.payerAllLabel);
	assert.deepEqual(sent.splice(0), [{ scope: "company", paid: { on: true } }]);
	assert.deepEqual(said(), ["Enter the most paid runs may cost in a month, in dollars."]);
	assert.deepEqual([field(EN.payerAllLabel, EN.payerAllLabel).value, field(EN.payerAllLabel, EN.paidCap).value], ["on", ""]);
	// The empty field is asked for now.
	await save(EN.payerAllLabel);
	assert.deepEqual(sent, []);
	await choose(EN.payerAllLabel, EN.paidCap, "40");
	await save(EN.payerAllLabel);
	assert.deepEqual([rules(), said()], [[["", true, 40_000_000]], ["Saved."]]);
});

test("in a page: a connection that is gone is not shown any more, also when its removal ends with a message", async (t) => {
	process.env.CREDENTIALS_KEY ??= "credentials-key-for-tests";
	const space = await sealedConnection("huggingface", { machine: "wf-hfspace-c-co1", space: "acme/action-editor-workflows" }, { account_name: "acme", hint: "…ab12" });
	// Hugging Face does not confirm that the Space is paused.
	const { page, box, said } = await opened(t, { allowed: false, cap_micros: null }, { backends: [space], trouble: (table) => table === "pause" });
	const card = () => box(EN.backendsHeading) as HTMLElement;
	assert.match(String(card().textContent), /acme/);
	await page.press(page.button(EN.remove, card()));
	assert.match(said(EN.backendsHeading).join(), /^Hugging Face is disconnected and its Space gets no more work, but .* pause it there: huggingface\.co\/spaces\/acme\/action-editor-workflows$/);
	assert.ok(![...card().querySelectorAll("button")].some((b) => b.textContent === EN.remove), "nothing is left to remove");
});

test("in a page: paid runs that cannot be read are not taken for paid runs that are not offered", async (t) => {
	const { page, box } = await opened(t, { allowed: true, cap_micros: 50_000_000 }, { trouble: (table) => table === "workflow_paid_month" });
	assert.ok(!box(EN.paidHeading));
	const lines = [...page.root.querySelectorAll("p")].map((p) => p.textContent);
	assert.equal(lines.filter((line) => line === "Paid runs could not be read just now. Reload the page to see them.").length, 1);
	assert.ok(lines.includes(EN.paidPayerNote), "Who pays says what a paid run is where they are offered");
});

test("in a page: a card that cannot be read again after a save stays, with what was saved", async (t) => {
	const { choose, field, save, said, box, database, rules } = await opened(t, { allowed: true, cap_micros: 50_000_000 });
	const says = (line: string) => box(EN.paidHeading)?.textContent?.includes(line);
	database.trouble = (table) => table === "workflow_paid_month";
	await choose(EN.payerAllLabel, EN.payerAllLabel, "off");
	await save(EN.payerAllLabel);
	assert.deepEqual([rules(), said()], [[["", false, 50_000_000]], ["Saved."]]);
	assert.deepEqual([says(EN.paidUnread), says(EN.paidOnHere), says(EN.paidOffHere)], [true, false, false], "nothing is said that was not read");
	assert.equal(field(EN.payerAllLabel, EN.payerAllLabel).value, "off");
	database.trouble = () => false;
	await save(EN.payerAllLabel);
	assert.deepEqual([says(EN.paidUnread), says(EN.paidOffHere)], [false, true]);
});

test("in a page: a save that went through is said to be saved also when the page cannot be read again", async (t) => {
	const { choose, field, save, said, page, box, database, rules } = await opened(t, { allowed: false, cap_micros: null });
	/** The next change is written, and then the location cannot be read any more. */
	const lostAfterWriting = () => {
		let written = false;
		database.trouble = (table, method) => {
			written ||= method !== "GET";
			return written && table === "ghl_locations";
		};
	};
	const limits = box(EN.limitsHeading) as HTMLElement;
	lostAfterWriting();
	await page.type(page.field(EN.monthlyRuns, limits), "500");
	await page.press(page.button(EN.save, limits));
	assert.deepEqual(said(EN.limitsHeading), ["Saved. This page could not be read again, so reload it to see it as it is now."]);
	lostAfterWriting();
	await page.type(page.field(EN.payerAllLabel, box(EN.payerHeading) as HTMLElement), "location");
	assert.deepEqual(said(EN.payerHeading), [EN.savedReload]);
	lostAfterWriting();
	await choose(EN.payerAllLabel, EN.paidCap, "50");
	await save(EN.payerAllLabel);
	assert.deepEqual([said(), rules(), field(EN.payerAllLabel, EN.paidCap).value], [[EN.saved], [["", false, 50_000_000]], "50"]);
});
