/**
 * plans-in-pages.test.ts: promotion and UGC plans are `pages` rows, their
 * platforms, posts and ads, and comments `page_entries` rows keeping their
 * ids; nothing in the app reads the old plan tables; a plan's own switches
 * narrow what visitors may add and never widen it; where the owner asks,
 * visitors' blocks wait for approval and only approved ones show.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { schemaColumn, schemaFunction, schemaHasTable, schemaTableStatements } from "./helpers/schema-sql";
import { sanitizeKindSettings } from "../lib/pages/kind-settings";
import { PROMOTION_KIND } from "../lib/pages/kinds";
import { sanitizePlanVisitors } from "../lib/pages/plan-store";
import { planVisitorRules } from "../lib/pages/sections";

const src = (f: string) => readFileSync(f, "utf8");

function files(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const p = join(dir, name);
		if (name === "node_modules" || name.startsWith(".")) return [];
		return statSync(p).isDirectory() ? files(p) : /\.(ts|tsx)$/.test(name) ? [p] : [];
	});
}

test("a plan's switches narrow what the site allows and never widen it", () => {
	const site = { comments: true, contentRows: false, blocks: ["text", "image"] };
	assert.deepEqual(planVisitorRules(site, {}), { comments: true, contentRows: false, blocks: ["text", "image"], review: false });
	assert.deepEqual(planVisitorRules(site, null), planVisitorRules(site, {}));
	assert.deepEqual(planVisitorRules(site, { comments: false, blocks: false }), { comments: false, contentRows: false, blocks: [], review: false });
	// Turned on on the plan but off for the site: stays off.
	assert.equal(planVisitorRules(site, { contentRows: true }).contentRows, false);
	assert.equal(planVisitorRules({ ...site, review: true }, {}).review, true);
	assert.deepEqual(sanitizePlanVisitors({ comments: false, blocks: "no", other: true }), { comments: false });
	assert.deepEqual(sanitizePlanVisitors(null), {});
});

test("the owner may ask to approve visitors' blocks; settings saved before stay the same", () => {
	const on = sanitizeKindSettings(PROMOTION_KIND, { layout: [], permissions: { visitors: { blocks: ["text"], review: true } } });
	assert.equal(on.permissions.visitors.review, true);
	const before = sanitizeKindSettings(PROMOTION_KIND, { layout: [], permissions: { visitors: { blocks: ["text"] } } });
	assert.equal("review" in before.permissions.visitors, false);
});

test("the schema keeps plans in pages and page_entries", () => {
	assert.match(schemaColumn("pages", "data"), /^"data" "jsonb" /);
	assert.equal(schemaColumn("pages", "created_by"), '"created_by" "uuid"');
	assert.match(schemaTableStatements("pages"), /FOREIGN KEY \("created_by"\) REFERENCES "public"\."users"\("id"\) ON DELETE SET NULL;/);
	assert.equal(schemaColumn("page_entries", "page_id"), '"page_id" "uuid"');
	assert.equal(schemaColumn("page_entries", "parent_id"), '"parent_id" "uuid"');
	assert.match(schemaColumn("page_entries", "entry_type"), /^"entry_type" "text" /);
	assert.match(schemaColumn("page_entries", "status"), /^"status" "text" /);
	const entries = schemaTableStatements("page_entries");
	assert.match(entries, /FOREIGN KEY \("page_id"\) REFERENCES "public"\."pages"\("id"\) ON DELETE CASCADE;/);
	assert.match(entries, /FOREIGN KEY \("parent_id"\) REFERENCES "public"\."page_entries"\("id"\) ON DELETE CASCADE;/);
});

test("nothing in the app reads or writes the old plan tables", () => {
	const old = /from\("(promotion_plans|promotion_plan_platforms|promotion_plan_content|promotion_plan_comments|ugc_plans)"\)/;
	for (const dir of ["app", "lib", "src", "components", "integrations"]) {
		for (const f of files(dir)) assert.doesNotMatch(src(f), old, f);
	}
});

test("visitor blocks are entries of type block; only approved ones show", () => {
	const entries = src("lib/pages/entries.ts");
	assert.match(entries, /\.eq\("entry_type", "block"\)\s*\n\s*\.eq\("status", "shown"\)/);
	assert.match(entries, /status: rules\.review \? "pending" : "shown"/);
	assert.match(entries, /export async function reviewEntry/);
	const admin = src("app/api/pages/admin/route.ts");
	assert.match(admin, /section === "pending"/);
	assert.match(admin, /case "approve-entry":/);
	assert.match(src("app/api/plan/[planId]/route.ts"), /"visitors"/);
});

test("the plan page's new words are there in every language", async () => {
	const { LOCALES } = await import("../lib/i18n/locales");
	for (const loc of LOCALES) {
		const v = JSON.parse(src(`lib/i18n/messages/${loc}/publicPages.json`)).planClient.visitors;
		for (const k of ["pending", "reviewNote", "switchesTitle", "switchComments", "switchContent", "switchBlocks", "switchesHelp"]) {
			assert.ok(typeof v[k] === "string" && v[k].length > 0, `${loc}: ${k}`);
		}
	}
});

test("the old plan tables are gone; post media stays rewritable", () => {
	for (const t of ["promotion_plan_comments", "promotion_plan_content", "promotion_plan_platforms", "promotion_plans", "ugc_plans"]) {
		assert.equal(schemaHasTable(t), false, t);
	}
	const fn = schemaFunction("storage_ref_columns");
	assert.match(fn, /\('page_entries', 'block'\)/);
	assert.doesNotMatch(fn, /promotion_plan_content/);
});
