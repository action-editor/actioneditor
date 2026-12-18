/**
 * Starter outlines shaped like each product type, and the calendar's day grid.
 * A starter outline is what the builder shows before (or without) AI: a
 * checklist starts as numbered steps, a journal as day prompts, a calendar as
 * one cell per day in a 7-across month. Pure.
 */

import { TYPE_GUIDE } from "./type-guide";
import type {
	CalendarLayout,
	CalendarSpec,
	OutlineSection,
	ProductLabIntake,
	ProductLabPlan,
	ProductType,
} from "./types";

export const CALENDAR_WEEK_DAYS = 28;
export const WEEKDAY_LABELS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

/** The longest "N days of …" calendar. */
export const CALENDAR_MAX_DAYS = 60;

const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;
const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

/** A real calendar date "YYYY-MM-DD". */
export function isIsoDate(value: string): boolean {
	const m = DATE_RE.exec(value);
	if (!m) return false;
	const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
	return d.toISOString().slice(0, 10) === value;
}

function isoPlusDays(start: string, add: number): string {
	const m = DATE_RE.exec(start) as RegExpExecArray;
	return new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + add)).toISOString().slice(0, 10);
}

/** Monday = 0. */
function weekdayOfIso(date: string): number {
	return (new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7;
}

/** The calendar length an intake asked for. */
export function calendarSpecOf(intake: Pick<ProductLabIntake, "calendarMonth" | "calendarDays" | "calendarTheme" | "calendarStart">): CalendarSpec {
	if (intake.calendarDays) {
		return { days: intake.calendarDays, theme: intake.calendarTheme, start: intake.calendarStart };
	}
	return { month: intake.calendarMonth ?? null };
}

/** The intake fields for a calendar length (clears the ones it does not use). */
export function calendarIntakeFields(
	spec: CalendarSpec,
): Pick<ProductLabIntake, "calendarMonth" | "calendarDays" | "calendarTheme" | "calendarStart"> {
	if (spec.days) {
		return {
			calendarMonth: undefined,
			calendarDays: Math.max(1, Math.min(CALENDAR_MAX_DAYS, Math.round(spec.days))),
			calendarTheme: spec.theme?.trim() ? spec.theme.trim().slice(0, 40) : undefined,
			calendarStart: spec.start && isIsoDate(spec.start) ? spec.start : undefined,
		};
	}
	return { calendarMonth: spec.month || undefined, calendarDays: undefined, calendarTheme: undefined, calendarStart: undefined };
}

/**
 * The day grid (Monday first) for a calendar length:
 * - "YYYY-MM" (or { month }) → that month's 28–31 days;
 * - { days, theme?, start? } → N days ("12 days of Christmas"), dated from start when given;
 * - anything else → 4 weeks, no dates.
 */
export function calendarLayout(spec?: string | CalendarSpec | null): CalendarLayout {
	const s: CalendarSpec = typeof spec === "string" ? { month: spec } : (spec ?? {});
	const days = Math.round(Number(s.days));
	if (Number.isFinite(days) && days >= 1) {
		const start = s.start && isIsoDate(s.start) ? s.start : undefined;
		return {
			month: null,
			days: Math.min(days, CALENDAR_MAX_DAYS),
			startWeekday: start ? weekdayOfIso(start) : 0,
			...(start ? { start } : {}),
			...(s.theme?.trim() ? { theme: s.theme.trim().slice(0, 40) } : {}),
		};
	}
	const m = typeof s.month === "string" ? MONTH_RE.exec(s.month.trim()) : null;
	if (!m) return { month: null, days: CALENDAR_WEEK_DAYS, startWeekday: 0 };
	const year = Number(m[1]);
	const monthIndex = Number(m[2]) - 1;
	const monthDays = new Date(Date.UTC(year, monthIndex + 1, 0)).getUTCDate();
	// getUTCDay: 0 = Sunday. Shift so 0 = Monday.
	const startWeekday = (new Date(Date.UTC(year, monthIndex, 1)).getUTCDay() + 6) % 7;
	return { month: `${m[1]}-${m[2]}`, days: monthDays, startWeekday };
}

/** "12 days of Christmas", "31 days" (a month), "4 weeks". */
export function calendarLengthLabel(layout: CalendarLayout): string {
	if (layout.theme) return `${layout.days} ${layout.days === 1 ? "day" : "days"} of ${layout.theme}`;
	if (layout.month || layout.days !== CALENDAR_WEEK_DAYS || layout.start) return `${layout.days} days`;
	return "4 weeks";
}

/** The ISO date of a day, or undefined when the calendar has no dates. */
export function calendarDate(layout: CalendarLayout, day: number): string | undefined {
	if (layout.start) return isoPlusDays(layout.start, day - 1);
	if (!layout.month) return undefined;
	return `${layout.month}-${String(day).padStart(2, "0")}`;
}

/** The weekday (0 = Monday) a day falls on. */
export function calendarWeekday(layout: CalendarLayout, day: number): number {
	return (layout.startWeekday + day - 1) % 7;
}

/** Month choices for the picker: this month and the next 11, plus their labels. */
export function calendarMonthOptions(now = new Date()): { value: string; label: string }[] {
	const out: { value: string; label: string }[] = [];
	for (let i = 0; i < 12; i++) {
		const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + i, 1));
		const value = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
		const label = d.toLocaleString("en-US", { month: "long", year: "numeric", timeZone: "UTC" });
		const days = calendarLayout(value).days;
		out.push({ value, label: `${label} (${days} days)` });
	}
	return out;
}

/** Ready-made "N days of …" calendars, dated for the next time they come round. */
export function calendarPresets(now = new Date()): Array<{ id: string; label: string; spec: CalendarSpec }> {
	const today = now.toISOString().slice(0, 10);
	const next = (mmdd: string) => {
		const y = now.getUTCFullYear();
		return `${y}-${mmdd}` >= today ? `${y}-${mmdd}` : `${y + 1}-${mmdd}`;
	};
	const advent = next("12-01");
	const christmas = next("12-25");
	return [
		{
			id: "advent",
			label: `Advent calendar (Dec 1–25, ${advent.slice(0, 4)})`,
			spec: { days: 25, theme: "Advent", start: advent },
		},
		{
			id: "christmas12",
			label: `12 days of Christmas (Dec 25 – Jan 5, ${christmas.slice(0, 4)})`,
			spec: { days: 12, theme: "Christmas", start: christmas },
		},
	];
}

function topicOf(intake: ProductLabIntake): string {
	return intake.problem.trim() || intake.niche.trim() || "the goal";
}

function whoOf(intake: ProductLabIntake): string {
	return intake.audience.trim() || "the buyer";
}

const WEEKDAY_THEMES: Array<{ title: string; body: (topic: string, who: string) => string }> = [
	{ title: "Plan the week", body: (t) => `Pick this week's one focus for ${t}.` },
	{ title: "Teach a tip", body: (t, w) => `One quick tip ${w} can use today on ${t}.` },
	{ title: "Show proof", body: (t) => `A before/after, result or story about ${t}.` },
	{ title: "Answer a question", body: (t, w) => `The question ${w} ask most about ${t}, answered.` },
	{ title: "Make the offer", body: (t) => `Invite them to the next step on ${t}.` },
	{ title: "Behind the scenes", body: (t) => `How you work on ${t}, shown casually.` },
	{ title: "Recap", body: () => "Look back at the week and set up the next one." },
];

/** One section per calendar day, themed by weekday. */
export function calendarStarter(intake: ProductLabIntake, layout: CalendarLayout): OutlineSection[] {
	const topic = topicOf(intake);
	const who = whoOf(intake);
	return Array.from({ length: layout.days }, (_, i) => {
		const day = i + 1;
		const date = calendarDate(layout, day);
		if (layout.theme) {
			// A countdown: an opening day, a daily surprise, and a last day that makes the offer.
			const of = `day ${day} of ${calendarLengthLabel(layout)}`;
			if (day === 1 && layout.days > 1) {
				return { day, date, title: "Open the first door", body: `Welcome ${who} and say what the ${calendarLengthLabel(layout)} will bring for ${topic}.` };
			}
			if (day === layout.days) {
				return { day, date, title: "The big day", body: `The last of ${calendarLengthLabel(layout)}: a gift on ${topic} and your offer.` };
			}
			const theme = WEEKDAY_THEMES[(day - 1) % WEEKDAY_THEMES.length];
			return { day, date, title: theme.title, body: `For ${of}: ${theme.body(topic, who).replace(/^./, (c) => c.toLowerCase())}` };
		}
		const theme = WEEKDAY_THEMES[calendarWeekday(layout, day)];
		return { day, date, title: theme.title, body: theme.body(topic, who) };
	});
}

/** A starter outline in the shape of the product type. */
export function starterOutline(type: ProductType, intake: ProductLabIntake): OutlineSection[] {
	const topic = topicOf(intake);
	const who = whoOf(intake);
	switch (type) {
		case "checklist":
			return [
				{ title: "Write down the result you want", body: `One sentence: what changes when ${topic} is handled.` },
				{ title: "Gather what you need", body: "List the tools, people or info before you start." },
				{ title: "Block the time", body: "Put one focused hour on the calendar." },
				{ title: "Do the smallest first step", body: "The step you can finish in ten minutes." },
				{ title: "Check that it worked", body: "How you will tell this step is done." },
				{ title: "Fix what did not work", body: "Change one thing and try again." },
				{ title: "Repeat it once more", body: "Do it a second time so it sticks." },
				{ title: "Mark it done and plan the next round", body: "Note what to do differently next time." },
			];
		case "planner":
			return [
				{ title: "Phase 1: Decide", body: "Goal: ____\nWhy it matters: ____\nDone by: ____" },
				{ title: "Phase 2: Prepare", body: "What I need: ____\nWho can help: ____\nFirst date: ____" },
				{ title: "Phase 3: Do", body: "This week's three actions: ____ / ____ / ____" },
				{ title: "Phase 4: Review", body: "What worked: ____\nWhat to change: ____\nNext goal: ____" },
			];
		case "tracker":
			return [
				{ title: `Did the main practice for ${topic}`, body: "Mark when you did it at all." },
				{ title: "Spent 10 focused minutes", body: "Mark for ten minutes or more." },
				{ title: "Wrote one note on what changed", body: "A word or a line counts." },
				{ title: "Stuck to the plan", body: "Mark when nothing planned was skipped." },
				{ title: "Rated the day 1–5", body: "Write the number instead of a mark." },
			];
		case "journal":
			return [
				{ title: `Day 1: Where am I with ${topic}?`, body: "Write what is true today, without fixing it." },
				{ title: "Day 2: What have I already tried?", body: "List it, and what each attempt taught you." },
				{ title: "Day 3: What gets in the way?", body: "Name the one thing that stops you most often." },
				{ title: "Day 4: What would a small win look like?", body: "Make it something you could do this week." },
				{ title: "Day 5: What did I do today?", body: "Even a little counts. Write it down." },
				{ title: "Day 6: What changed this week?", body: "Compare with Day 1." },
				{ title: "Day 7: What will I do tomorrow?", body: "One action, with a time." },
			];
		case "worksheet":
			return [
				{ title: `What result do you want from ${topic}?`, body: "Be specific: a number, a date or a picture of done." },
				{ title: "Where are you now?", body: "Describe today in two or three lines." },
				{ title: "What is in the way?", body: "List up to three blockers." },
				{ title: "Which blocker is easiest to remove?", body: "Pick one and say why." },
				{ title: "What is your first step?", body: "Something you can do in under an hour." },
				{ title: "When will you do it?", body: "Day and time." },
			];
		case "toolkit":
			return [
				{ title: "Tool 1: Checklist", body: `Steps to get ${topic} done in one sitting.` },
				{ title: "Tool 2: Template", body: "A fill-in document for the part they redo every time." },
				{ title: "Tool 3: Tracker", body: "A weekly grid to see they kept going." },
			];
		case "resource_guide":
			return [
				{ title: "Start here", body: `The 3 resources ${who} should open first, with one line each.` },
				{ title: "Free tools", body: "Tools that cost nothing, and what each is for." },
				{ title: "Templates and examples", body: "Things to copy instead of starting from blank." },
				{ title: "Go deeper", body: "Courses, books or people for later." },
			];
		case "calendar":
			return calendarStarter(intake, calendarLayout(calendarSpecOf(intake)));
		case "template":
			return [
				{ title: "Opening", body: "Hi [name], I help [who] with [problem]." },
				{ title: "The problem", body: "Most [who] struggle with [problem] because [reason]." },
				{ title: "The offer", body: "[Product or service] gets you [result] in [time]." },
				{ title: "Proof", body: "[Client or example] went from [before] to [after]." },
				{ title: "Next step", body: "Reply [word] or book here: [link]." },
			];
		case "mini_membership":
			return [
				{ title: "Week 1: Foundation", body: `Lesson: the basics of ${topic}.\nTask: one small first action.\nReflection: what surprised you?` },
				{ title: "Week 2: Practice", body: "Lesson: the core habit.\nTask: do it on a real example.\nReflection: what was hard?" },
				{ title: "Week 3: Fix the weak spot", body: "Lesson: common mistakes.\nTask: redo the weakest part.\nReflection: what improved?" },
				{ title: "Week 4: Ship it", body: "Lesson: finishing.\nTask: ship something small.\nReflection: what is next?" },
			];
	}
}

/** How many outline rows the plan should have: the calendar's day count, else the guide's range. */
export function outlineRowTarget(type: ProductType, intake: ProductLabIntake): { min: number; max: number } {
	if (type === "calendar") {
		const days = calendarLayout(calendarSpecOf(intake)).days;
		return { min: days, max: days };
	}
	return TYPE_GUIDE[type].sections;
}

/**
 * Bring any plan's outline to its type's shape: a calendar gets exactly one
 * row per day (keeping the day's text and links where it had them), other
 * types are padded from the starter up to the minimum and trimmed to the max.
 */
export function shapeOutline(plan: ProductLabPlan, intake: ProductLabIntake): ProductLabPlan {
	const outline = plan.outline ?? [];
	if (plan.productType === "calendar") {
		const layout = calendarLayout(calendarSpecOf(intake));
		const starter = calendarStarter(intake, layout);
		const byDay = new Map<number, OutlineSection>();
		outline.forEach((section, i) => {
			const day = typeof section.day === "number" && section.day >= 1 ? section.day : i + 1;
			if (!byDay.has(day)) byDay.set(day, section);
		});
		const days = starter.map((base) => {
			const have = byDay.get(base.day as number);
			if (!have) return base;
			return {
				...base,
				title: have.title || base.title,
				body: have.body || base.body,
				...(have.links ? { links: have.links } : {}),
			};
		});
		return { ...plan, outline: days, calendar: layout };
	}
	const { min, max } = TYPE_GUIDE[plan.productType].sections;
	let next = outline.slice(0, max);
	if (next.length < min) {
		const starter = starterOutline(plan.productType, intake);
		next = [...next, ...starter.slice(next.length, min)];
	}
	const { calendar: _drop, ...rest } = plan;
	return { ...rest, outline: next };
}
