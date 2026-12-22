/**
 * Monetization → Affiliate for guests: the guest's affiliate links kept in the
 * browser, and the copies offered to the account after sign-up.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
	accountAffiliateBody,
	isLocalAffiliateId,
	localAffiliateRow,
	pendingAccountCopies,
} from "../lib/affiliate-links/local-links";

const src = (p: string) => readFileSync(new URL(`../${p}`, import.meta.url), "utf8");

// ── Affiliate links a guest keeps in the browser ─────────────────────────────

test("a guest's affiliate link gets the same checks and messages as the routes", () => {
	assert.deepEqual(localAffiliateRow({ name: " ", url: "https://a.example" }, null), {
		ok: false,
		error: "Name is required",
	});
	assert.deepEqual(localAffiliateRow({ name: "A", url: "ftp://a" }, null), {
		ok: false,
		error: "URL must start with http:// or https://",
	});
	assert.deepEqual(
		localAffiliateRow({ name: "A", url: "https://a.example", commissionValue: 120 }, null),
		{ ok: false, error: "Percentage commission cannot be more than 100" },
	);
	let n = 0;
	const made = localAffiliateRow(
		{
			name: "Beehiiv",
			url: "https://beehiiv.example/r",
			commissionValue: "50",
			pages: [
				{ label: "Affiliate link", url: "https://beehiiv.example/r" },
				{ label: "Pricing", url: "https://beehiiv.example/pricing" },
			],
		},
		null,
		{ id: "laff_one", now: 1000, pageId: () => `00000000-0000-4000-8000-00000000000${++n}` },
	);
	assert.ok(made.ok);
	if (!made.ok) return;
	assert.equal(isLocalAffiliateId(made.row.id), true);
	assert.equal(made.row.commission_value, 50);
	assert.deepEqual(
		made.row.pages.map((p) => p.label),
		["Affiliate link", "Pricing"],
	);

	// An edit keeps the id, the page ids and when it was made.
	const edited = localAffiliateRow({ name: "Beehiiv 2", url: made.row.url, pages: made.row.pages }, made.row, { now: 2000 });
	assert.ok(edited.ok);
	if (!edited.ok) return;
	assert.equal(edited.row.id, "laff_one");
	assert.equal(edited.row.createdAt, 1000);
	assert.deepEqual(
		edited.row.pages.map((p) => p.id),
		made.row.pages.map((p) => p.id),
	);
});

test("after sign-up the account is offered each link not copied yet, without page ids", () => {
	const row = (id: string, createdAt: number, savedToAccountId: string | null) => {
		const made = localAffiliateRow({ name: id, url: `https://${id}.example` }, null, { id, now: createdAt });
		assert.ok(made.ok);
		if (!made.ok) throw new Error("bad row");
		return { ...made.row, savedToAccountId };
	};
	const rows = [row("laff_b", 2, null), row("laff_a", 1, null), row("laff_c", 3, "aff_1")];
	assert.deepEqual(
		pendingAccountCopies(rows).map((r) => r.id),
		["laff_a", "laff_b"],
	);
	const body = accountAffiliateBody(rows[0]);
	assert.equal(body.name, "laff_b");
	assert.deepEqual(body.pages, [{ label: "Affiliate link", url: "https://laff_b.example" }]);
	assert.equal("experienceId" in body, false);
});

test("a guest's Affiliate tab shows the programs and saves in the browser, not through the API", () => {
	const panel = src("packages/actioneditor-editor/editor/AffiliateLinksPanel.tsx");
	assert.doesNotMatch(panel, /Open a workspace to save affiliate links/);
	// Programs are the account's own: nothing waits on a workspace id, and none is sent.
	assert.doesNotMatch(panel, /experienceId|Could not find your workspace|if \(!ready\)/);
	assert.match(panel, /<RecommendedPrograms \/>/);
	const load = panel.slice(panel.indexOf("const load = useCallback"), panel.indexOf("}, [onDevice]);"));
	assert.ok(load.indexOf("if (onDevice)") < load.indexOf("fetch("));
	assert.match(panel, /saveLocalAffiliateLink\(editingId, input\)/);
	assert.match(panel, /deleteLocalAffiliateLink\(id\)/);
	const cta = src("packages/actioneditor-editor/editor/PipelineAgentSection.tsx");
	const effect = cta.slice(cta.indexOf("if (guest) {"), cta.indexOf('void fetch("/api/fredirect/links"'));
	assert.ok(effect.length > 0);
	assert.match(effect, /listLocalAffiliateLinks\(\)/);
	assert.doesNotMatch(effect, /fetch\(/);
});
