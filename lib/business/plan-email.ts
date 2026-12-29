/**
 * The email about someone's plans, as pieces of HTML to paste into BeeHiiv, which puts each reader's own
 * values in the place of {{plan_1_name}} and the other fields (plan-mail.ts, docs/marketing-fields.md). One
 * email for every weekday: the fields change, it does not. Copied from /admin → Plan emails, and a start to
 * change there: its words are plain, and of the site it says only the name. Browser-safe.
 *
 * Tables and inline styles, because mail apps drop the rest. Every box has its own background and text
 * colour, so one that turns colours dark turns both. A field with nothing in it leaves its fallback text or
 * nothing; a link or picture always has an address (plan-mail.ts), and gets no fallback, which would break it.
 */
import { EMAILED_MAX } from "@/lib/pages/my-plans";
import { DESIGN_VARS, type DesignVar, designColors, NO_DESIGN, type SiteDesign } from "@/lib/site/design";
import { STANDALONE_FONT } from "@/lib/theme/standalone-page";

/** Videos to review that it shows of each plan. */
export const EMAILED_VIDEOS = [1, 2, 3] as const;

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

export function planEmail(site: string, design: SiteDesign | null): PlanEmail {
	const built = Object.fromEntries(Object.entries(DESIGN_VARS).map(([name, [, color]]) => [name, color])) as Record<DesignVar, string>;
	const c = { ...built, ...designColors(design ?? NO_DESIGN) };
	const name = escaped(site);
	const small = `margin:0 0 8px;font-size:14px;line-height:20px;color:${c.muted}`;
	const text = `margin:0;font-size:16px;line-height:24px;color:${c.text}`;
	const link = `color:${c.link};text-decoration:underline`;

	const card = (plan: number): string => {
		const field = (key: string, fallback = "") => `{{plan_${plan}_${key}${fallback && ` | ${fallback}`}}}`;
		const row = (inside: string, bottom = 0) => `<tr><td style="padding:20px 24px ${bottom}px">\n${inside}\n</td></tr>`;
		const tile = (key: string, label: string) => `<td width="32%" valign="top" bgcolor="${c.surface}" style="padding:12px;border-radius:10px;background-color:${c.surface};color:${c.text}"><strong style="display:block;font-size:20px;line-height:26px">${field(key, "–")}</strong><span style="font-size:13px;line-height:18px;color:${c.muted}">${label}</span></td>`;
		const gap = '<td width="2%" style="font-size:0">&nbsp;</td>';
		const post = (key: string, title: string, none: string) => `<p style="${small}">${title}</p>\n<p style="${text}"><a href="${field(`${key}_link`)}" style="${link}">${field(key, none)}</a></p>`;
		// One link to a screen reader, the title; a video that is not there leaves a row nobody sees, whose link still says where it goes.
		const video = (n: number) => `<tr><td width="96" valign="top" style="padding:0 12px 8px 0"><a href="${field(`video_${n}_link`)}" aria-hidden="true" tabindex="-1"><img src="${field(`video_${n}_picture`)}" alt="" width="96" style="display:block;width:96px;height:auto;border:0;border-radius:8px"></a></td><td valign="top" style="padding:0 0 8px"><a href="${field(`video_${n}_link`)}" title="Open the plan" style="${link};font-size:16px;line-height:24px">${field(`video_${n}`)}</a></td></tr>`;
		return [
			`<table ${TABLE} bgcolor="${c.page}" style="width:100%;max-width:600px;margin:0 auto 24px;border:1px solid ${c.border};border-radius:16px;border-collapse:separate;overflow:hidden;background-color:${c.page};color:${c.text};font-family:${STANDALONE_FONT};text-align:left">`,
			plan === 1 ? `<tr><td bgcolor="${c.accent}" style="padding:16px 24px;background-color:${c.accent};color:${c.onAccent}">\n<h1 style="margin:0;font-size:18px;line-height:24px;font-weight:700;color:${c.onAccent}">${name}: new on your plans</h1>\n<p style="margin:0;font-size:14px;line-height:20px;color:${c.onAccent}">You choose them under Research → Email updates.</p>\n</td></tr>` : "",
			row(`<h2 style="margin:0;font-size:22px;line-height:28px;font-weight:700;color:${c.text}">${field("name")}</h2>\n<p style="${small};margin:0">${field("website")}</p>`),
			row(`<p style="${small}">Last 7 days: ${field("places", "your accounts")}</p>\n<table ${TABLE}><tr>${[tile("posts", "posts"), tile("views", "views"), tile("change", "from the week before")].join(gap)}</tr></table>`),
			row(post("best", "Best post", "No numbers of this week yet")),
			row(`<p style="${small}">Waiting for your approval: ${field("waiting", "0")}</p>\n<table ${TABLE}>${EMAILED_VIDEOS.map(video).join("\n")}</table>`),
			row(`<p style="${small}">To film next</p>\n<p style="${text}">${field("idea", "No idea on this plan yet")}</p>`),
			row(post("post", "Doing well in your market", "Nothing read yet")),
			row(`<table role="presentation" cellpadding="0" cellspacing="0" border="0"><tr><td bgcolor="${c.accent}" style="border-radius:10px;background-color:${c.accent}"><a href="${field("link")}" style="display:inline-block;padding:12px 20px;font-size:16px;line-height:20px;font-weight:600;color:${c.onAccent};text-decoration:none">Open the plan</a></td></tr></table>`, 24),
			"</table>",
		]
			.filter(Boolean)
			.join("\n");
	};
	return {
		subject: "{{plan_1_name | Your plan}}: what is new today",
		// Without a field: BeeHiiv says they work in a subject and in the text, and nothing of this line.
		preview: "What your posts got, videos to approve and what to film next.",
		parts: Array.from({ length: EMAILED_MAX }, (_, i) => ({ plan: i + 1, html: card(i + 1) })),
	};
}

const escaped = (words: string): string => words.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c] ?? c);

/** A reader's own values in the place of the fields, as BeeHiiv puts them there. */
export const fillFields = (text: string, values: Readonly<Record<string, string>>, html = true): string =>
	text.replace(/\{\{\s*(\w+)\s*(?:\|\s*([^}]*?)\s*)?\}\}/g, (_, name: string, fallback = "") => (html ? escaped(values[name] || fallback) : values[name] || fallback));

/** The email as one reader gets it, as a page; for someone with no plans, the first piece with its fields as they are pasted. */
export function previewOf(email: PlanEmail, values: Readonly<Record<string, string>>): string {
	const plans = Number(values.plan_count) || 0;
	const parts = plans ? email.parts.filter((p) => p.plan <= plans).map((p) => fillFields(p.html, values)) : [email.parts[0].html];
	return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><base target="_blank"><title>Preview</title></head><body style="margin:0;padding:16px;background-color:#eeeeee">${parts.join("\n")}</body></html>`;
}
