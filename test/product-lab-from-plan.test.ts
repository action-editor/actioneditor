import assert from "node:assert/strict";
import {
	documentKindForAsset,
	planToDocument,
	planToWorkbook,
} from "../lib/document/from-plan";
import { exportDocumentToPdfBytes } from "../lib/document/export-pdf";
import { exportWorkbookToXlsxBytes } from "../lib/document/export-xlsx";
import { documentForItem } from "../lib/product-lab/item-document";
import { heuristicProductPlan, PRODUCT_TYPES } from "../lib/product-lab";

{
	const doc = planToDocument({
		title: "Launch checklist",
		kind: "checklist",
		sections: [
			{ title: "Prep", body: "Write the hook. Film the clip. Post it." },
			{ title: "Ship", body: "Schedule. Review." },
		],
	});
	assert.equal(doc.kind, "pages");
	// One page, one numbered checkbox row per step.
	assert.equal(doc.pages.length, 1);
	assert.equal(doc.elements.filter((el) => el.type === "form").length, 2);
	assert.ok(doc.elements.some((el) => el.type === "form" && el.control === "checkbox"));
}

{
	const journal = planToDocument({
		title: "Reflect",
		kind: "journal",
		sections: [{ title: "Day 1", body: "What did you ship?" }],
	});
	assert.equal(journal.pages.length, 1);
	assert.ok(journal.elements.some((el) => el.type === "form" && el.control === "hline"));
}

{
	const wb = planToWorkbook({
		title: "Habits",
		kind: "tracker",
		habits: ["Post", "Review"],
	});
	assert.equal(wb.kind, "workbook");
	assert.equal(wb.sheets.length, 1);
	assert.ok(Object.keys(wb.sheets[0].cells).length >= 4);
}

{
	const pack = planToWorkbook({
		title: "30-day pack",
		kind: "membership",
		weeks: [
			{ title: "Week 1", body: "Foundation" },
			{ title: "Week 2", body: "Practice" },
			{ title: "Week 3", body: "Review" },
			{ title: "Week 4", body: "Ship" },
		],
	});
	assert.equal(pack.sheets.length, 4);
}

{
	assert.equal(documentKindForAsset("worksheet", "progress tracker").sheet, "tracker");
	assert.equal(documentKindForAsset("pdf", "how to use this").pages, "howto");
	assert.equal(documentKindForAsset("pdf", "journal").pages, "journal");
}

{
	// The core product takes its layout from the offer's product type, whatever its title says.
	const core = (type: string, kind = "pdf") => documentKindForAsset(kind, "Morning reset", { productType: type, role: "core" });
	assert.equal(core("checklist").pages, "checklist");
	assert.equal(core("planner").pages, "planner");
	assert.equal(core("planner", "worksheet").sheet, "planner");
	assert.equal(core("journal").pages, "journal");
	assert.equal(core("worksheet").pages, "worksheet");
	assert.equal(core("toolkit").pages, "checklist");
	assert.equal(core("resource_guide").pages, "guide");
	assert.equal(core("template").pages, "template");
	assert.equal(core("tracker", "worksheet").sheet, "tracker");
	assert.equal(core("calendar", "worksheet").sheet, "calendar");
	assert.equal(core("mini_membership", "worksheet").sheet, "membership");
	// A tracker the plan called a PDF is still a sheet.
	assert.equal(core("tracker").sheet, "tracker");
	// A bonus follows its own title, not the product type.
	const bonus = (kind: string, title: string, type: string) => documentKindForAsset(kind, title, { productType: type, role: "bonus" });
	assert.equal(bonus("pdf", "Reset — how to use this", "journal").pages, "howto");
	assert.equal(bonus("worksheet", "Reset — weekly tracker", "planner").sheet, "tracker");
	assert.equal(bonus("pdf", "Reset — how to fill this calendar", "calendar").pages, "howto");
	assert.equal(bonus("pdf", "Reset — example filled page", "worksheet").pages, "worksheet");
	assert.equal(bonus("worksheet", "Reset — 4-week pack", "checklist").sheet, "membership");
}

{
	const sections = [
		{ title: "Phase one", body: "Pick the goal. Set the date." },
		{ title: "Phase two", body: "Do the work. Review it." },
	];
	const planner = planToDocument({ title: "Plan", kind: "planner", sections });
	assert.equal(planner.pages.length, 2);
	assert.ok(planner.elements.some((el) => el.type === "text" && el.text === "Next actions"));

	const worksheet = planToDocument({ title: "Sheet", kind: "worksheet", sections });
	// Each sentence is a question with three answer lines.
	assert.equal(worksheet.elements.filter((el) => el.type === "form" && el.control === "hline").length, 12);
	assert.ok(worksheet.elements.some((el) => el.type === "text" && el.text === "1. Pick the goal."));

	const guide = planToDocument({ title: "Guide", kind: "guide", sections });
	// A guide is read: both entries on one page, nothing to fill in.
	assert.equal(guide.pages.length, 1);
	assert.equal(guide.elements.filter((el) => el.type === "form").length, 0);

	const long = planToDocument({
		title: "Guide",
		kind: "guide",
		sections: Array.from({ length: 30 }, (_, i) => ({ title: `Resource ${i + 1}`, body: "What it is and when to open it." })),
	});
	assert.ok(long.pages.length > 1);
	for (const el of long.elements) assert.ok(el.y < 760, `element at ${el.y} is off the page`);

	const sheet = planToWorkbook({ title: "Plan", kind: "planner", weeks: sections });
	assert.equal(sheet.sheets[0].name, "Plan");
	assert.equal(sheet.sheets[0].cells.A2?.input, "Phase one");
	assert.equal(sheet.sheets[0].cells.F1?.input, "Next action");
}

// Every product type's starter stack builds, and exports with the document editor's exporters
// (what the server does for an agent's build).
async function exportsEveryType() {
	for (const productType of PRODUCT_TYPES) {
		const plan = heuristicProductPlan({ niche: "home bakers", problem: "pricing — “fairly” ☐", audience: "beginners", priceUsd: 17, productType });
		for (const item of plan.assets) {
			if (item.kind !== "pdf" && item.kind !== "worksheet") continue;
			const made = documentForItem({ item, plan, items: plan.assets });
			if (made.ext === "pdf") {
				assert.ok(made.doc.pages.length >= 1, `${productType}: ${item.title}`);
				const bytes = await exportDocumentToPdfBytes(made.doc);
				assert.equal(new TextDecoder().decode(bytes.slice(0, 5)), "%PDF-", `${productType}: ${item.title}`);
			} else {
				assert.ok(made.wb.sheets.length >= 1, `${productType}: ${item.title}`);
				const bytes = new Uint8Array(await exportWorkbookToXlsxBytes(made.wb));
				assert.equal(String.fromCharCode(bytes[0], bytes[1]), "PK", `${productType}: ${item.title}`);
			}
			if (item.role === "core") {
				const want = documentKindForAsset(item.kind, item.title, { productType, role: "core" });
				assert.equal(made.ext, want.sheet ? "xlsx" : "pdf");
			}
		}
	}
}

void exportsEveryType().then(
	() => console.log("product-lab-from-plan: ok"),
	(e) => {
		console.error(e);
		process.exit(1);
	},
);
