import { createBlankDocument } from "./model/create-document";
import { newId } from "./model/ids";
import type { DocElement, DocumentModel, DocumentPage, FormElement, TextElement } from "./model/types";
import { createBlankSheet, createBlankWorkbook } from "./sheet/create-workbook";
import { toA1 } from "@/lib/doc-parse/a1";
import type { SheetCell, SheetGrid, WorkbookModel } from "./sheet/types";

/**
 * A Product Lab plan as a document the built-in document editor opens: pages (a checklist,
 * journal, worksheet, planner, template, guide or how-to) or a workbook (a tracker, calendar,
 * plan sheet or 4-week pack). The Product Lab panel builds these in the tab and the server builds
 * the same ones for an agent (lib/product-lab/item-document.ts), so a file looks alike either way.
 */
export type PlanSection = { title: string; body: string };

export type PlanPagesKind = "checklist" | "journal" | "worksheet" | "planner" | "template" | "guide" | "howto";
export type PlanSheetKind = "tracker" | "calendar" | "planner" | "membership";

/** One calendar day for the month sheet. `uses` names its pipeline, groups and files. */
export type PlanCalendarDay = { day: number; date?: string; title: string; body: string; uses?: string };

const WEEKDAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const CHECKLIST_ROWS_PER_PAGE = 14;

function textEl(
	pageId: string,
	opts: { x: number; y: number; w: number; h: number; text: string; size: number; weight?: "normal" | "bold" },
): TextElement {
	return {
		id: newId("el"),
		pageId,
		x: opts.x,
		y: opts.y,
		width: opts.w,
		height: opts.h,
		rotation: 0,
		flow: "locked",
		type: "text",
		text: opts.text,
		fontFamily: "Inter, system-ui, sans-serif",
		fontSize: opts.size,
		fontWeight: opts.weight ?? "normal",
		fontStyle: "normal",
		underline: false,
		fill: "#111111",
		lineHeight: 1.3,
		textAlign: "left",
	};
}

function checkboxEl(pageId: string, y: number, label: string): FormElement {
	return {
		id: newId("el"),
		pageId,
		x: 54,
		y,
		width: 504,
		height: 22,
		rotation: 0,
		flow: "locked",
		type: "form",
		control: "checkbox",
		checked: false,
		label,
	};
}

function hlineEl(pageId: string, y: number): FormElement {
	return {
		id: newId("el"),
		pageId,
		x: 54,
		y,
		width: 504,
		height: 14,
		rotation: 0,
		flow: "locked",
		type: "form",
		control: "hline",
	};
}

/** The lowest y an element may reach on a Letter page. */
const PAGE_BOTTOM = 730;

/** A section's sentences or lines, at most twelve. */
function sentences(body: string): string[] {
	return body
		.split(/\n|(?<=[.?!])\s+/)
		.map((s) => s.trim())
		.filter(Boolean)
		.slice(0, 12);
}

/**
 * The height to leave for text that wraps across the page width. The editor draws a text box down
 * from its top and the PDF export from its bottom edge, so a one-line box with this much room
 * under it holds the wrapped lines in both.
 */
function wrapRoom(text: string, size: number): number {
	const perLine = Math.max(20, Math.floor(504 / (size * 0.5)));
	const lines = text.split("\n").reduce((n, line) => n + Math.max(1, Math.ceil(line.length / perLine)), 0);
	return Math.ceil(lines * size * 1.3) + 4;
}

function pageWith(
	order: number,
	elements: DocElement[],
): { page: DocumentPage; elements: DocElement[] } {
	const page: DocumentPage = { id: newId("page"), order };
	const els = elements.map((el) => ({ ...el, pageId: page.id }));
	return { page, elements: els };
}

export function planToDocument(opts: {
	title: string;
	sections: PlanSection[];
	kind?: PlanPagesKind;
}): DocumentModel {
	const doc = createBlankDocument({ title: opts.title });
	const kind = opts.kind ?? "checklist";
	const pages: DocumentPage[] = [];
	const elements: DocElement[] = [];
	const sections = opts.sections.length
		? opts.sections
		: [{ title: opts.title, body: "Work through each line." }];

	if (kind === "checklist") {
		// One checkbox row per step, numbered across pages.
		for (let start = 0, page = 0; start < sections.length; start += CHECKLIST_ROWS_PER_PAGE, page++) {
			const rows = sections.slice(start, start + CHECKLIST_ROWS_PER_PAGE);
			const els: DocElement[] = [
				textEl("", { x: 54, y: 48, w: 504, h: 32, text: page === 0 ? opts.title : `${opts.title} (continued)`, size: 20, weight: "bold" }),
			];
			rows.forEach((section, idx) => {
				const n = start + idx + 1;
				const label = section.body ? `${n}. ${section.title} — ${section.body}` : `${n}. ${section.title}`;
				els.push(checkboxEl("", 100 + idx * 44, label.slice(0, 160)));
			});
			const built = pageWith(page, els);
			pages.push(built.page);
			elements.push(...built.elements);
		}
	} else if (kind === "journal") {
		sections.forEach((section, i) => {
			const built = pageWith(i, [
				textEl("", { x: 54, y: 54, w: 504, h: 36, text: section.title, size: 22, weight: "bold" }),
				textEl("", { x: 54, y: 100, w: 504, h: 48, text: section.body, size: 13 }),
				hlineEl("", 170),
				hlineEl("", 200),
				hlineEl("", 230),
				hlineEl("", 260),
				hlineEl("", 290),
				hlineEl("", 320),
			]);
			pages.push(built.page);
			elements.push(...built.elements);
		});
	} else if (kind === "guide") {
		// A guide is read, not filled in: entries run down the page, a few to a page.
		let els: DocElement[] = [];
		let y = 0;
		const flush = () => {
			if (!els.length) return;
			const built = pageWith(pages.length, els);
			pages.push(built.page);
			elements.push(...built.elements);
			els = [];
		};
		sections.forEach((section, i) => {
			const body = section.body.trim();
			const room = 30 + wrapRoom(body, 12);
			if (els.length && y + room > PAGE_BOTTOM) flush();
			if (!els.length) {
				els.push(textEl("", { x: 54, y: 48, w: 504, h: 32, text: pages.length === 0 ? opts.title : `${opts.title} (continued)`, size: 20, weight: "bold" }));
				y = 104;
			}
			els.push(textEl("", { x: 54, y, w: 504, h: 20, text: section.title || `Resource ${i + 1}`, size: 14, weight: "bold" }));
			if (body) els.push(textEl("", { x: 54, y: y + 24, w: 504, h: 16, text: body, size: 12 }));
			y += room + 14;
		});
		flush();
	} else if (kind === "planner") {
		// One phase a page: what it is, then the goal, the dates and the next actions to fill in.
		sections.forEach((section, i) => {
			const body = section.body.trim();
			const els: DocElement[] = [
				textEl("", { x: 54, y: 48, w: 504, h: 32, text: section.title || `Phase ${i + 1}`, size: 20, weight: "bold" }),
			];
			let y = 96;
			if (body) {
				els.push(textEl("", { x: 54, y, w: 504, h: 17, text: body, size: 13 }));
				y += wrapRoom(body, 13) + 18;
			}
			for (const [label, rows] of [["Goal", 2], ["Start and finish dates", 1], ["Next actions", 5], ["Notes", 3]] as const) {
				if (y + 24 + rows * 28 > PAGE_BOTTOM) break;
				els.push(textEl("", { x: 54, y, w: 504, h: 16, text: label, size: 12, weight: "bold" }));
				for (let n = 0; n < rows; n++) els.push(hlineEl("", y + 44 + n * 28));
				y += 44 + rows * 28;
			}
			const built = pageWith(i, els);
			pages.push(built.page);
			elements.push(...built.elements);
		});
	} else if (kind === "worksheet") {
		// Each sentence of a section is a question with room to answer under it.
		sections.forEach((section) => {
			const questions = sentences(section.body);
			const asked = questions.length ? questions : [section.body.trim() || "Your answer"];
			let els: DocElement[] = [];
			let y = 0;
			let first = true;
			const flush = () => {
				const built = pageWith(pages.length, els);
				pages.push(built.page);
				elements.push(...built.elements);
				els = [];
			};
			asked.forEach((question, idx) => {
				const text = `${idx + 1}. ${question}`;
				const room = wrapRoom(text, 13) + 3 * 28 + 16;
				if (els.length && y + room > PAGE_BOTTOM) flush();
				if (!els.length) {
					const heading = section.title || opts.title;
					els.push(textEl("", { x: 54, y: 48, w: 504, h: 32, text: first ? heading : `${heading} (continued)`, size: 20, weight: "bold" }));
					first = false;
					y = 100;
				}
				els.push(textEl("", { x: 54, y, w: 504, h: 17, text, size: 13 }));
				const lineY = y + wrapRoom(text, 13) + 24;
				for (let n = 0; n < 3; n++) els.push(hlineEl("", lineY + n * 28));
				y += room;
			});
			flush();
		});
	} else {
		sections.forEach((section, i) => {
			const lines = sentences(section.body);
			const steps = (lines.length ? lines : [section.body || "Step 1"]).map((line, idx) =>
				kind === "template" && !/\[[^\]]+\]/.test(line) ? `${line} [your answer]` : `${idx + 1}. ${line}`,
			);
			const els: DocElement[] = [
				textEl("", { x: 54, y: 48, w: 504, h: 32, text: section.title || opts.title, size: 20, weight: "bold" }),
			];
			if (kind === "howto") {
				steps.forEach((step, idx) => {
					els.push(checkboxEl("", 100 + idx * 28, step));
				});
			} else {
				// A template: each line with its blank to fill, and a rule to write on.
				steps.forEach((step, idx) => {
					els.push(textEl("", { x: 54, y: 96 + idx * 52, w: 504, h: 17, text: step.slice(0, 90), size: 13 }));
					els.push(hlineEl("", 96 + idx * 52 + 40));
				});
			}
			const built = pageWith(i, els);
			pages.push(built.page);
			elements.push(...built.elements);
		});
	}

	return {
		...doc,
		pages,
		elements,
		sourceKind: "blank",
	};
}

function cell(input: string): SheetCell {
	return { input };
}

export function planToWorkbook(opts: {
	title: string;
	kind?: PlanSheetKind;
	habits?: string[];
	weeks?: PlanSection[];
	/** For a calendar: its days and the weekday day 1 falls on (0 = Monday). */
	calendar?: { startWeekday: number; days: PlanCalendarDay[] };
}): WorkbookModel {
	const wb = createBlankWorkbook({ title: opts.title });
	const kind = opts.kind ?? "tracker";
	if (kind === "calendar" && opts.calendar?.days.length) {
		return calendarWorkbook(wb, opts.calendar);
	}
	if (kind === "membership" && opts.weeks?.length) {
		const sheets: SheetGrid[] = opts.weeks.map((week, i) => {
			const sheet = createBlankSheet(`Week ${i + 1}`);
			const cells: Record<string, SheetCell> = {
				[toA1(0, 0)]: cell(week.title || `Week ${i + 1}`),
				[toA1(1, 0)]: cell("Lesson"),
				[toA1(1, 1)]: cell(week.body || ""),
				[toA1(2, 0)]: cell("Task"),
				[toA1(3, 0)]: cell("Reflection"),
			};
			return { ...sheet, cells, rowCount: 20, colCount: 6, freezeFirstRow: true };
		});
		return { ...wb, sheets, activeSheetId: sheets[0].id };
	}
	if (kind === "planner") {
		// A plan sheet: one row a phase, with its goal, dates and next action to fill in.
		const phases = opts.weeks?.length
			? opts.weeks
			: (opts.habits?.length ? opts.habits : ["Phase 1", "Phase 2", "Phase 3"]).map((title) => ({ title, body: "" }));
		const sheet = createBlankSheet("Plan");
		const cells: Record<string, SheetCell> = {};
		["Phase", "What it covers", "Goal", "Start", "Due", "Next action", "Done"].forEach((head, c) => {
			cells[toA1(0, c)] = cell(head);
		});
		phases.forEach((phase, r) => {
			cells[toA1(r + 1, 0)] = cell(phase.title || `Phase ${r + 1}`);
			if (phase.body) cells[toA1(r + 1, 1)] = cell(phase.body);
		});
		const sheets = [{ ...sheet, cells, rowCount: Math.max(20, phases.length + 4), colCount: 7, freezeFirstRow: true }];
		return { ...wb, sheets, activeSheetId: sheets[0].id };
	}

	const habits = (opts.habits?.length ? opts.habits : ["Habit 1", "Habit 2", "Habit 3"]).slice(0, 10);
	const days = kind === "calendar" ? 31 : 7;
	const sheet = createBlankSheet(kind === "calendar" ? "Month" : "Tracker");
	const cells: Record<string, SheetCell> = {
		[toA1(0, 0)]: cell(kind === "calendar" ? "Day" : "Habit"),
	};
	for (let d = 0; d < days; d++) {
		cells[toA1(0, d + 1)] = cell(kind === "calendar" ? String(d + 1) : ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"][d] ?? `D${d + 1}`);
	}
	cells[toA1(0, days + 1)] = cell("Total");
	habits.forEach((habit, r) => {
		cells[toA1(r + 1, 0)] = cell(habit);
		const endCol = String.fromCharCode(65 + days);
		cells[toA1(r + 1, days + 1)] = cell(`=SUM(B${r + 2}:${endCol}${r + 2})`);
	});
	const sheets = [{ ...sheet, cells, rowCount: Math.max(20, habits.length + 4), colCount: days + 3, freezeFirstRow: true }];
	return { ...wb, sheets, activeSheetId: sheets[0].id };
}

/** A month grid (seven days across) and a day list with what each day uses. */
function calendarWorkbook(wb: WorkbookModel, cal: { startWeekday: number; days: PlanCalendarDay[] }): WorkbookModel {
	const month = createBlankSheet("Month");
	const grid: Record<string, SheetCell> = {};
	WEEKDAYS.forEach((d, c) => {
		grid[toA1(0, c)] = cell(d);
	});
	const start = Math.max(0, Math.min(6, cal.startWeekday));
	let lastRow = 0;
	cal.days.forEach((d, i) => {
		const slot = start + i;
		const row = 1 + Math.floor(slot / 7);
		const col = slot % 7;
		const label = d.date ? String(Number(d.date.slice(8))) : String(d.day);
		grid[toA1(row, col)] = cell(`${label} · ${d.title}`);
		lastRow = Math.max(lastRow, row);
	});
	const list = createBlankSheet("Days");
	const rows: Record<string, SheetCell> = {
		[toA1(0, 0)]: cell("Day"),
		[toA1(0, 1)]: cell("Date"),
		[toA1(0, 2)]: cell("Theme"),
		[toA1(0, 3)]: cell("What goes out"),
		[toA1(0, 4)]: cell("Uses"),
		[toA1(0, 5)]: cell("Done"),
	};
	cal.days.forEach((d, i) => {
		rows[toA1(i + 1, 0)] = cell(String(d.day));
		if (d.date) rows[toA1(i + 1, 1)] = cell(d.date);
		rows[toA1(i + 1, 2)] = cell(d.title);
		rows[toA1(i + 1, 3)] = cell(d.body);
		if (d.uses) rows[toA1(i + 1, 4)] = cell(d.uses);
	});
	const sheets = [
		{ ...month, cells: grid, rowCount: Math.max(8, lastRow + 2), colCount: 7, freezeFirstRow: true },
		{ ...list, cells: rows, rowCount: cal.days.length + 3, colCount: 6, freezeFirstRow: true },
	];
	return { ...wb, sheets, activeSheetId: sheets[0].id };
}

/** What the chooser may know about a file beyond its kind and title. */
export type PlanAssetContext = {
	/** The offer's product type (lib/product-lab ProductType). */
	productType?: string | null;
	/** The file's place in the stack: only the core product takes the product type's own layout. */
	role?: string | null;
};

/** The layout a product type's core file takes, as pages or as a sheet. */
const CORE_PAGES: Record<string, PlanPagesKind> = {
	checklist: "checklist",
	planner: "planner",
	journal: "journal",
	worksheet: "worksheet",
	toolkit: "checklist",
	resource_guide: "guide",
	template: "template",
};
const CORE_SHEET: Record<string, PlanSheetKind> = {
	planner: "planner",
	tracker: "tracker",
	calendar: "calendar",
	mini_membership: "membership",
};

/**
 * The layout for one file of an offer. The core product follows the offer's product type; a bonus
 * (a how-to, a starter tracker, a filled example) follows what its title says it is.
 */
export function documentKindForAsset(
	kind: string,
	title: string,
	context: PlanAssetContext = {},
): {
	pages?: PlanPagesKind;
	sheet?: PlanSheetKind;
} {
	const hay = `${kind} ${title}`.toLowerCase();
	const type = context.role === "core" ? (context.productType ?? "") : "";
	if (kind === "worksheet") {
		if (CORE_SHEET[type]) return { sheet: CORE_SHEET[type] };
	} else if (CORE_PAGES[type]) {
		return { pages: CORE_PAGES[type] };
	} else if (CORE_SHEET[type] && type !== "planner") {
		// A tracker, calendar or 4-week pack is a sheet even when the plan called its file a PDF.
		return { sheet: CORE_SHEET[type] };
	}
	// A how-to stays a page whatever it is about ("how to fill this calendar").
	if (kind !== "worksheet" && (hay.includes("how to") || hay.includes("start here"))) return { pages: "howto" };
	if (kind === "worksheet" || hay.includes("tracker") || hay.includes("calendar")) {
		// "4-week pack", not "weekly tracker".
		if (/\b\d+[- ]week\b|\bweeks\b|membership/.test(hay)) {
			return { sheet: "membership" };
		}
		if (hay.includes("calendar")) return { sheet: "calendar" };
		if (hay.includes("planner")) return { sheet: "planner" };
		return { sheet: "tracker" };
	}
	if (hay.includes("journal")) return { pages: "journal" };
	if (hay.includes("template")) return { pages: "template" };
	if (hay.includes("how to") || hay.includes("start here")) return { pages: "howto" };
	if (hay.includes("resource guide") || hay.includes("resource list")) return { pages: "guide" };
	if (hay.includes("guide")) return { pages: "howto" };
	if (hay.includes("planner")) return { pages: "planner" };
	if (hay.includes("worksheet") || hay.includes("workbook") || hay.includes("example filled")) return { pages: "worksheet" };
	return { pages: "checklist" };
}
