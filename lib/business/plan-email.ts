/**
 * The email about someone's plans, as pieces of HTML to paste into BeeHiiv, which puts each reader's own
 * values in the place of {{plan_1_name}} and the other fields (plan-mail.ts, docs/marketing-fields.md). One
 * email for every weekday: the fields change, it does not. Copied from /admin → Plan emails, and a start to
 * change there: its words are plain, and of the site it says only the name. Browser-safe.
 *
 * Tables and inline styles, because mail apps drop the rest. BeeHiiv styles paragraphs, headings and links in
 * paragraphs its own way: `line` says all of that here, and a link stands beside paragraphs, not in one. The
 * boxes have their own background and text colour, so an app that turns colours dark turns both.
 *
 * BeeHiiv can only put words in the place of a field, so what stands over a part is a field too (LABELS): a
 * part with nothing to say has two empty lines, which take no room. A link or picture always has an address
 * (plan-mail.ts), and gets no fallback text, which would break it.
 */
import { EMAILED_MAX } from "@/lib/pages/my-plans";
import { DESIGN_VARS, type DesignVar, designColors, NO_DESIGN, type SiteDesign } from "@/lib/site/design";
import { STANDALONE_FONT } from "@/lib/theme/standalone-page";

/** Videos to review that it shows of each plan. */
export const EMAILED_VIDEOS = [1, 2, 3] as const;

/** What stands over each part of a plan, in the fields `plan_1_week_label` and so on; empty with nothing to say. */
export const LABELS = {
	week: (places: string) => `Last 7 days: ${places}`,
	best: "Best post",
	waiting: (count: number) => `Waiting for your approval: ${count}`,
	idea: "To film next",
	post: "Doing well in your market",
} as const;

export interface EmailPart {
	/** Which plan of the reader's it is about, from 1. */
	plan: number;
	html: string;
}
export interface PlanEmail {
	subject: string;
	/** The line under the subject in an inbox. */
	preview: string;
	parts: EmailPart[];
}

/** The counts of plans a part is shown for, as `plan_count` says them; a reader with fewer has no such plan. */
export const shownFor = (plan: number): string[] => Array.from({ length: EMAILED_MAX - plan + 1 }, (_, i) => String(plan + i));

const TABLE = 'role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"';

/** What the emails here are made of (the purchase one too, lib/payments/purchase-email.ts), in the site's own colours. */
export function emailLook(design: SiteDesign | null) {
	const built = Object.fromEntries(Object.entries(DESIGN_VARS).map(([name, [, color]]) => [name, color])) as Record<DesignVar, string>;
	const c = { ...built, ...designColors(design ?? NO_DESIGN) };
	return {
		c,
		/** The box all of it stands in, for `rows` of a table. */
		box: (rows: readonly string[]) =>
			[`<table ${TABLE} bgcolor="${c.page}" style="width:100%;max-width:600px;margin:0 auto 24px;border:1px solid ${c.border};border-radius:16px;border-collapse:separate;overflow:hidden;background-color:${c.page};color:${c.text};font-family:${STANDALONE_FONT};text-align:left">`, ...rows.filter(Boolean), "</table>"].join("\n"),
		/** Text in its own tag: size and height in pixels, colour, and what else it needs. */
		line: (tag: "h1" | "h2" | "p", size: number, height: number, color: string, inside: string, more = "margin:0") =>
			`<${tag} style="padding:0;font-family:inherit;font-size:${size}px;line-height:${height}px;color:${color};${more}">${inside}</${tag}>`,
		button: (href: string, words: string) =>
			`<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${c.accent}" style="border-radius:10px;background-color:${c.accent}"><a href="${href}" style="display:inline-block;padding:12px 20px;font-size:16px;line-height:20px;font-weight:600;color:${c.onAccent};text-decoration:none">${words}</a></td></tr></table>`,
	};
}

export function planEmail(site: string, design: SiteDesign | null): PlanEmail {
	const { c, box, line, button } = emailLook(design);
	const name = escaped(site);
	const link = `font-size:16px;line-height:24px;color:${c.link};text-decoration:underline`;

	const card = (plan: number): string => {
		const field = (key: string) => `{{plan_${plan}_${key}}}`;
		const label = (key: keyof typeof LABELS) => line("p", 14, 20, c.muted, field(`${key}_label`), "margin:20px 0 4px");
		// A link that may be empty has a title: without words it would have no name for whoever listens to the email.
		const post = (key: "best" | "post") => `<a href="${field(`${key}_link`)}" title="Open" style="display:block;margin:0 0 20px;${link}">${field(key)}</a>`;
		// A video that is not there leaves a row nobody sees.
		const video = (n: number) => `<tr><td width="96" valign="top" style="padding:0 12px 8px 0"><a href="${field(`video_${n}_link`)}" title="Open the plan" style="font-size:12px;line-height:16px;color:${c.link}"><img src="${field(`video_${n}_picture`)}" alt="${field(`video_${n}`)}" width="96" style="display:block;width:96px;height:auto;border:0;border-radius:8px"></a></td><td valign="top" style="padding:0 0 8px"><a href="${field(`video_${n}_link`)}" title="Open the plan" style="${link}">${field(`video_${n}`)}</a></td></tr>`;
		return box([
			plan === 1 ? `<tr><td bgcolor="${c.accent}" style="padding:16px 24px;background-color:${c.accent};color:${c.onAccent}">\n${line("h1", 18, 24, c.onAccent, `${name}: new on your plans`, "margin:0 0 4px;font-weight:700")}\n${line("p", 14, 20, c.onAccent, "You choose them under Research → Email updates.")}\n</td></tr>` : "",
			'<tr><td style="padding:20px 24px 0">',
			line("h2", 22, 28, c.text, field("name"), "margin:0;font-weight:700"),
			line("p", 14, 20, c.muted, field("website")),
			label("week"),
			line("p", 18, 26, c.text, field("week"), "margin:0;font-weight:700"),
			label("best"),
			post("best"),
			label("waiting"),
			`<table ${TABLE}>${EMAILED_VIDEOS.map(video).join("\n")}</table>`,
			label("idea"),
			line("p", 16, 24, c.text, field("idea")),
			label("post"),
			post("post"),
			"</td></tr>",
			`<tr><td style="padding:0 24px 24px">\n${button(field("link"), "Open the plan")}\n</td></tr>`,
		]);
	};
	return {
		subject: "{{plan_1_name | Your plan}}: what is new today",
		// Without a field: BeeHiiv says they work in a subject and in the text, and nothing of this line.
		preview: "What your posts got, videos to approve and what to film next.",
		parts: Array.from({ length: EMAILED_MAX }, (_, i) => ({ plan: i + 1, html: card(i + 1) })),
	};
}

export const escaped = (words: string): string => words.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/** A reader's own values in the place of the fields, as BeeHiiv puts them there. */
export const fillFields = (text: string, values: Readonly<Record<string, string>>, html = true): string =>
	text.replace(/\{\{\s*(\w+)\s*(?:\|\s*([^}]*?)\s*)?\}\}/g, (_, name: string, fallback = "") => (html ? escaped(values[name] || fallback) : values[name] || fallback));

/** An email's HTML as a page of its own, to look at. */
export const emailPage = (html: string): string =>
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><base target="_blank"><title>Preview</title></head><body style="margin:0;padding:16px;background-color:#eeeeee">${html}</body></html>`;

/** The email as one reader gets it, as a page; for someone with no plans, the first piece with its fields as they are pasted. */
export function previewOf(email: PlanEmail, values: Readonly<Record<string, string>>): string {
	const plans = Number(values.plan_count) || 0;
	const parts = plans ? email.parts.filter((p) => p.plan <= plans).map((p) => fillFields(p.html, values)) : [email.parts[0].html];
	return emailPage(parts.join("\n"));
}
