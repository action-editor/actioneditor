import assert from "node:assert/strict";
import { test } from "node:test";
import {
	clampPrice,
	heuristicProductPlan,
	parseProductLabIntake,
	tabPlannerPrompts,
	TYPE_CATALOG,
	TYPE_GUIDE,
	PRODUCT_TYPES,
	type ProductLabIntake,
} from "../lib/product-lab";
import { basePlanFor, mergeTabOutline, parseTypePick, resolvePlanType } from "../lib/product-lab/tab-plan";

const intake: ProductLabIntake = {
	niche: "Dog trainers",
	problem: "leash pulling",
	audience: "new dog owners",
	priceUsd: 12,
	productType: "checklist",
};

test("custom prices pass through; junk falls back to 17", () => {
	assert.equal(clampPrice(12), 12);
	assert.equal(clampPrice("9.5"), 9.5);
	assert.equal(clampPrice(5000), 999);
	assert.equal(clampPrice(0), 17);
	assert.equal(clampPrice("abc"), 17);
	assert.equal(heuristicProductPlan(intake).priceUsd, 12);
	assert.equal(parseProductLabIntake({ ...intake, priceUsd: 12 })?.priceUsd, 12);
});

test("intake keeps a pipeline and its linked template groups, drops groups without a pipeline", () => {
	const withPipeline = parseProductLabIntake({
		...intake,
		pipelineId: "p1",
		pipelineName: "Main",
		templateGroups: [{ id: "g1", name: "Promo" }, { id: "g1", name: "dup" }, { bad: true }],
	});
	assert.equal(withPipeline?.pipelineId, "p1");
	assert.deepEqual(withPipeline?.templateGroups, [{ id: "g1", name: "Promo" }]);
	const without = parseProductLabIntake({ ...intake, templateGroups: [{ id: "g1", name: "Promo" }] });
	assert.equal(without?.templateGroups, undefined);
});

test("every product type has a builder guide", () => {
	for (const type of PRODUCT_TYPES) {
		const g = TYPE_GUIDE[type];
		assert.ok(g.sectionNoun && g.outlineShape && g.tips.length, type);
		assert.ok(g.sections.min <= g.sections.max, type);
	}
});

test("the tab prompt carries the type's outline shape, the files and linked groups", () => {
	const base = basePlanFor(intake, "journal");
	const { system, prompt } = tabPlannerPrompts({
		intake: { ...intake, templateGroups: [{ id: "g", name: "Leash promo" }] },
		productType: "journal",
		assets: base.assets,
	});
	assert.match(system, /journal prompt/);
	assert.match(system, /\$12/);
	assert.match(prompt, /1\. core pdf/);
	assert.match(prompt, /Leash promo/);
});

test("type pick reads the id from a chatty reply", () => {
	assert.equal(parseTypePick("Type id: resource guide"), "resource_guide");
	assert.equal(parseTypePick("mini_membership"), "mini_membership");
	assert.equal(parseTypePick("nothing useful"), null);
	assert.equal(resolvePlanType({ ...intake, productType: "auto" }, "tracker"), "tracker");
	assert.equal(resolvePlanType(intake, "tracker"), "checklist");
});

test("merge lays the model's words over the catalog stack", () => {
	const base = basePlanFor(intake, "checklist");
	const reply = JSON.stringify({
		name: "Loose Leash in 7 Days",
		promise: "Walk your dog without pulling.",
		whyItSells: "Cheaper than one lesson.",
		outline: [
			{ title: "Pick the right collar", body: "Flat collar or harness." },
			{ title: "Stop when they pull", body: "Stand still until slack." },
		],
		briefs: ["The checklist itself.", "How to use it."],
	});
	const merged = mergeTabOutline(base, `Sure! ${reply}`, intake);
	assert.ok(merged);
	assert.equal(merged.name, "Loose Leash in 7 Days");
	assert.equal(merged.heuristic, false);
	// The model's two steps first, then starter steps up to the checklist minimum.
	assert.equal(merged.outline.length, TYPE_GUIDE.checklist.sections.min);
	assert.equal(merged.outline[1].title, "Stop when they pull");
	assert.equal(merged.assets.length, base.assets.length);
	assert.equal(merged.assets[0].brief, "The checklist itself.");
	assert.ok(merged.assets[1].title.startsWith("Loose Leash in 7 Days"));
	assert.equal(merged.productType, "checklist");
	assert.equal(merged.priceUsd, 12);
	assert.equal(TYPE_CATALOG.checklist.slots.length <= merged.assets.length, true);
});

test("an empty or broken reply merges to null", () => {
	const base = basePlanFor(intake, "checklist");
	assert.equal(mergeTabOutline(base, "no json here", intake), null);
	assert.equal(mergeTabOutline(base, "{}", intake), null);
});

// ─── Starter outlines per type, the calendar grid, pipeline groups ──────────

import { planToDocument, planToWorkbook } from "../app/(workspace)/document/lib/from-plan";
import { addVideoGroups, videoGroupsOf } from "../lib/product-lab/pipeline-groups";
import { calendarLayout, parseProductPlan, shapeOutline, starterOutline } from "../lib/product-lab";

test("calendar layout: 4 weeks without a month, real day counts and weekdays with one", () => {
	assert.deepEqual(calendarLayout(undefined), { month: null, days: 28, startWeekday: 0 });
	assert.equal(calendarLayout("2027-02").days, 28);
	assert.equal(calendarLayout("2028-02").days, 29);
	assert.equal(calendarLayout("2026-11").days, 30);
	assert.equal(calendarLayout("2026-12").days, 31);
	// 2026-12-01 is a Tuesday → 1 with Monday = 0.
	assert.equal(calendarLayout("2026-12").startWeekday, 1);
	assert.equal(calendarLayout("garbage").days, 28);
});

test("each type starts with its own outline shape", () => {
	const shapes = new Set<string>();
	for (const type of PRODUCT_TYPES) {
		const outline = starterOutline(type, intake);
		const g = TYPE_GUIDE[type];
		assert.ok(outline.length >= g.sections.min && outline.length <= g.sections.max, `${type} ${outline.length}`);
		shapes.add(outline.map((s) => s.title).join("|"));
	}
	assert.equal(shapes.size, PRODUCT_TYPES.length);
	const days = starterOutline("calendar", { ...intake, calendarMonth: "2026-12" });
	assert.equal(days.length, 31);
	assert.equal(days[0].day, 1);
	assert.equal(days[0].date, "2026-12-01");
	assert.equal(heuristicProductPlan({ ...intake, productType: "calendar" }).calendar?.days, 28);
});

test("shapeOutline fits a calendar to its month and keeps each day's links", () => {
	const plan = heuristicProductPlan({ ...intake, productType: "calendar" });
	const outline = plan.outline.map((s) =>
		s.day === 3 ? { ...s, title: "Launch", links: { pipelineId: "p1", templateGroups: [{ id: "g", name: "G" }] } } : s,
	);
	const shaped = shapeOutline({ ...plan, outline }, { ...intake, calendarMonth: "2026-12" });
	assert.equal(shaped.outline.length, 31);
	assert.equal(shaped.calendar?.month, "2026-12");
	assert.equal(shaped.outline[2].title, "Launch");
	assert.equal(shaped.outline[2].links?.pipelineId, "p1");
	const reparsed = parseProductPlan(JSON.parse(JSON.stringify(shaped)));
	assert.equal(reparsed?.outline[2].links?.templateGroups?.[0].id, "g");
	assert.equal(reparsed?.calendar?.days, 31);
	// Other types pad from the starter to the minimum.
	const checklist = shapeOutline({ ...heuristicProductPlan(intake), outline: [{ title: "Only", body: "" }] }, intake);
	assert.equal(checklist.outline.length, TYPE_GUIDE.checklist.sections.min);
	assert.equal(checklist.outline[0].title, "Only");
});

test("a model reply for a calendar lands on days in order", () => {
	const ci = { ...intake, productType: "calendar" as const, calendarMonth: "2027-02" };
	const base = basePlanFor(ci, "calendar");
	const reply = JSON.stringify({
		name: "Dog Month",
		promise: "p",
		whyItSells: "w",
		outline: [
			{ title: "Kickoff", body: "a" },
			{ title: "Tip", body: "b" },
		],
		briefs: [],
	});
	const merged = mergeTabOutline(base, reply, ci);
	assert.equal(merged?.outline.length, 28);
	assert.equal(merged?.outline[0].title, "Kickoff");
	assert.equal(merged?.outline[1].day, 2);
});

test("video template groups are added by name and listed", () => {
	const added = addVideoGroups({}, ["Promo", "Promo"]);
	assert.ok(!("error" in added));
	if ("error" in added) return;
	assert.equal(added.created.length, 2);
	assert.notEqual(added.created[0].name, added.created[1].name);
	const listed = videoGroupsOf({ bulkGenerate: added.bulkGenerate });
	for (const c of added.created) assert.ok(listed.some((g) => g.id === c.id));
});

test("the calendar sheet is a month grid, seven days across, plus a day list", () => {
	const wb = planToWorkbook({
		title: "Dec",
		kind: "calendar",
		calendar: {
			startWeekday: 1,
			days: [
				{ day: 1, date: "2026-12-01", title: "Plan", body: "x", uses: "Main · Promo" },
				{ day: 2, date: "2026-12-02", title: "Tip", body: "y" },
			],
		},
	});
	const [month, list] = wb.sheets;
	assert.equal(month.colCount, 7);
	assert.equal(month.cells.A1?.input, "Mon");
	assert.equal(month.cells.B2?.input, "1 · Plan");
	assert.equal(month.cells.C2?.input, "2 · Tip");
	assert.equal(list.cells.E2?.input, "Main · Promo");
});

test("a checklist PDF is one numbered checkbox row per step", () => {
	const doc = planToDocument({ title: "T", kind: "checklist", sections: starterOutline("checklist", intake) });
	assert.equal(doc.pages.length, 1);
	const boxes = doc.elements.filter((e) => e.type === "form");
	assert.equal(boxes.length, 8);
});

// ─── "N days of …" calendars ────────────────────────────────────────────────

import { calendarIntakeFields, calendarPresets, calendarSpecOf } from "../lib/product-lab";

test("an advent calendar runs Dec 1–25 and starts on the right weekday", () => {
	const layout = calendarLayout({ days: 25, theme: "Advent", start: "2026-12-01" });
	assert.equal(layout.days, 25);
	assert.equal(layout.startWeekday, 1); // Tuesday
	const ci = { ...intake, productType: "calendar" as const, ...calendarIntakeFields({ days: 25, theme: "Advent", start: "2026-12-01" }) };
	const days = starterOutline("calendar", ci);
	assert.equal(days.length, 25);
	assert.equal(days[0].date, "2026-12-01");
	assert.equal(days[24].date, "2026-12-25");
	assert.equal(days[24].title, "The big day");
	assert.match(days[3].body, /25 days of Advent/);
});

test("12 days of Christmas crosses into January, and is named after itself", () => {
	const ci = { ...intake, productType: "calendar" as const, ...calendarIntakeFields({ days: 12, theme: "Christmas", start: "2026-12-25" }) };
	const plan = heuristicProductPlan(ci);
	assert.equal(plan.outline.length, 12);
	assert.equal(plan.outline[7].date, "2027-01-01");
	assert.equal(plan.outline[11].date, "2027-01-05");
	assert.match(plan.name, /^12 days of Christmas/);
	assert.equal(plan.calendar?.theme, "Christmas");
	// It survives the save and read path.
	const back = parseProductPlan(JSON.parse(JSON.stringify(plan)));
	assert.equal(back?.calendar?.days, 12);
	assert.equal(back?.calendar?.start, "2026-12-25");
	assert.equal(back?.outline[11].day, 12);
	assert.match(tabPlannerPrompts({ intake: ci, productType: "calendar", assets: plan.assets }).system, /12 days of Christmas/);
});

test("a span without a start date has no dates; the intake keeps the span and drops bad values", () => {
	const undated = calendarLayout({ days: 40, theme: "Lent" });
	assert.equal(undated.startWeekday, 0);
	assert.equal(starterOutline("calendar", { ...intake, calendarDays: 40, calendarTheme: "Lent" })[0].date, undefined);
	const parsed = parseProductLabIntake({ ...intake, calendarDays: 500, calendarTheme: " Fitness ", calendarStart: "2026-02-30", calendarMonth: "2026-12" });
	assert.ok(parsed);
	assert.equal(parsed.calendarDays, 60);
	assert.equal(parsed.calendarTheme, "Fitness");
	assert.equal(parsed.calendarStart, undefined);
	assert.equal(calendarSpecOf(parsed).days, 60);
	// Going back to a month clears the span.
	const month = calendarIntakeFields({ month: "2026-12" });
	assert.equal(month.calendarDays, undefined);
	assert.equal(calendarSpecOf({ ...parsed, ...month }).month, "2026-12");
});

test("presets are dated for the next time they come round", () => {
	const nov = calendarPresets(new Date("2026-11-23T12:00:00Z"));
	assert.equal(nov.find((p) => p.id === "advent")?.spec.start, "2026-12-01");
	const dec10 = calendarPresets(new Date("2026-12-10T12:00:00Z"));
	assert.equal(dec10.find((p) => p.id === "advent")?.spec.start, "2027-12-01");
	assert.equal(dec10.find((p) => p.id === "christmas12")?.spec.start, "2026-12-25");
});
