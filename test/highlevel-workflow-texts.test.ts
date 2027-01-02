/**
 * The texts of workflow steps as they are typed into HighLevel's developer portal, once for every location
 * (integrations/highlevel-workflows/catalog.ts, modules.ts): a step says it can run on Action Editor's
 * machines or AI for a price exactly when it can be a paid run (paid.ts), and nothing is paid by itself. On a
 * site with a name of its own the texts say that name.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { type ActionDef, ACTIONS, TRIGGERS } from "@/integrations/highlevel-workflows/catalog";
import { workflowModules } from "@/integrations/highlevel-workflows/modules";
import { paidOffer } from "@/integrations/highlevel-workflows/paid";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "@/lib/site/settings";
import { WORKFLOW_PRICE_KEYS, type WorkflowPrices } from "@/lib/site/workflow-paid";

/** A site that has set a price for everything. */
const PRICES = Object.fromEntries(WORKFLOW_PRICE_KEYS.map((key) => [key, 100_000])) as WorkflowPrices;

function canBePaid(action: ActionDef): boolean {
	const offer = paidOffer(action.key, PRICES, []);
	return offer.machine || offer.ai;
}

test("an action's description offers a price exactly when the step can be a paid run", () => {
	assert.equal(ACTIONS.filter(canBePaid).length, 7);
	for (const action of ACTIONS) {
		assert.equal(/where offered, .*Action Editor's .*for a price for each finished run/.test(action.description), canBePaid(action), action.key);
		// A translation is sold for each language or by the minute, and only the step's own list of choices knows which.
		for (const text of [action.description, ...action.fields.map((f) => f.help ?? "")]) assert.doesNotMatch(text, /each language/, action.key);
	}
});

test("a step that needs a machine or a key says what becomes of a contact without one", () => {
	for (const action of ACTIONS.filter(canBePaid)) {
		// Only Transcribe it needs one there, and a source without it is added all the same.
		if (action.key !== "add_source") assert.match(action.description, /takes Limit reached\./, action.key);
	}
});

test("the fields that name a connection say what is paid, and that Automatic never is", () => {
	for (const action of ACTIONS) {
		const help = (key: string) => action.fields.find((f) => f.key === key)?.help;
		for (const text of [help("aiKey"), help("runOn")]) {
			if (text === undefined) continue;
			assert.match(text, /where offered, Action Editor's (AI|machines) for a price/, action.key);
			assert.match(text, /Empty = automatic: .*never a paid run/, action.key);
		}
		// Where files are kept has no paid choice.
		assert.doesNotMatch(help("saveTo") ?? "", /paid|price/, action.key);
	}
});

test("no description names HighLevel: its portal refuses one that does", () => {
	for (const entry of [...TRIGGERS, ...ACTIONS]) assert.doesNotMatch(entry.description, /highlevel|\bghl\b/i, entry.key);
});

test("the steps typed into a site's own HighLevel app name that site, unless HighLevel's portal would refuse the name", () => {
	const texts = (name = "") => {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, name });
		const { triggers, actions } = workflowModules("https://site.test");
		return [...triggers, ...actions].flatMap((m) => [m.description, ...("fields" in m ? m.fields.map((f) => f.help ?? "") : [])]);
	};
	// A step's lists are one field there, whose own texts come with the lists (options.ts).
	const typedIn = (fields: ActionDef["fields"]) => fields.filter((f) => !f.dynamic || f === fields.find((x) => x.dynamic)).map((f) => (f.dynamic ? "" : (f.help ?? "")));
	const catalog = [...TRIGGERS, ...ACTIONS].flatMap((m) => [m.description, ...("fields" in m ? typedIn(m.fields) : [])]);
	try {
		assert.deepEqual(texts(), catalog, "word for word on a site called Action Editor");
		for (const name of ["Example Video", "Cash$& Co"]) {
			const own = texts(name);
			assert.ok(own.some((text) => text.includes(`where offered, on ${name}'s machines for a price for each finished run`)), name);
			assert.deepEqual(own.filter((text) => text.includes("Action Editor")), [], name);
		}
		assert.deepEqual(texts("GHL Video"), catalog);
	} finally {
		setSiteSettingsSnapshot(SITE_SETTING_DEFAULTS);
	}
});

test("what workflow steps answer and settings say takes this site's name from the settings", () => {
	const folder = new URL("../integrations/highlevel-workflows/", import.meta.url);
	const files = readdirSync(folder, { recursive: true, encoding: "utf8" }).filter((file) => file.endsWith(".ts"));
	// "An Action Editor site" is a kind of site, and an account of somebody else's shows the name of the product.
	const kind = /Action Editor site\b|the latest Action Editor\b|display_name: .*|description: "Links this Space to Action Editor/g;
	// Where the name is put into the catalog's texts, and what the list of integrations says of this one.
	const apart = ["catalog.ts", "modules.ts", "manifest.ts"];
	const named = files
		.filter((file) => !apart.includes(file))
		.flatMap((file) => readFileSync(new URL(file, folder), "utf8").split("\n").map((line) => `${file}: ${line.trim()}`))
		.filter((line) => !/^\S+ (\/\/|\/?\*)/.test(line) && line.replace(kind, "").includes("Action Editor"));
	assert.ok(files.length > 20, "the folder was read");
	assert.deepEqual(named, []);
});

test("a step pauses the workflow when its work can be queued, a translation too: this site's own machine may make it", () => {
	const modules = workflowModules("https://site.test");
	assert.deepEqual([modules.triggers.length, modules.actions.length], [11, 11]);
	assert.deepEqual(
		modules.actions.filter((a) => a.pauseExecution).map((a) => a.key),
		["render_template", "generate_pipeline_videos", "add_source", "write_social_copy", "generate_clip_ideas", "narrate", "translate", "run_saved_call"],
	);
});

test("the README says how long the second of two equal translations waits for the first one's answer, as the step does", () => {
	const read = (file: string) => readFileSync(new URL(`../integrations/highlevel-workflows/${file}`, import.meta.url), "utf8").replace(/\s+/g, " ");
	const ms = Number(/FIRST_ANSWER_MS = ([\d_]+);/.exec(read("actions.ts"))?.[1].replaceAll("_", ""));
	assert.match(read("README.md"), new RegExp(`the second call waits up to ${ms / 1000} seconds for the first one's answer and gives the same, and writes the translation itself only when the first left none`));
});
