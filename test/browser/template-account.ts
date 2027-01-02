import type { Page } from "@playwright/test";
import { HARNESS_ORIGIN } from "./harness";

/**
 * An account's templates for the specs of how the editor saves, answered as the route answers
 * (lib/editor/template-routes.ts). Each template is one title.
 */

export interface Row {
	id: string;
	name: string;
	edit: Record<string, unknown>;
	updated_at: string;
	/** The same as `updated_at` for a table row's own that nobody has saved yet. */
	created_at?: string;
	user_id: string;
	is_builtin: boolean;
	mine: boolean;
	/** "fork": a table row's own template. */
	kind?: string;
	/** Which row's. */
	merge_row_id?: string;
}

export const edit = (title: string) => ({
	timeline: {
		background: "#000000",
		tracks: [
			{
				clips: [
					{
						asset: { type: "text", text: title, width: 800, font: { family: "Inter", size: 56, color: "#ffffff" } },
						start: 0,
						length: 6,
					},
				],
			},
		],
	},
	output: { format: "mp4", size: { width: 1080, height: 1920 } },
});

/** The same with its title bound to the merge field TITLE, which shows this text without a table row. */
export const editWithField = (title: string) => ({ ...edit("{{ TITLE }}"), merge: [{ find: "TITLE", replace: title }] });

/** What a saved template has for a merge field. */
export const fallbackIn = (saved: unknown, field = "TITLE"): string | undefined =>
	(saved as { merge?: Array<{ find: string; replace: string }> }).merge?.find((entry) => entry.find === field)?.replace;

/** Every text on a saved template's timeline. */
export const textsIn = (saved: unknown): string[] => [
	...new Set([...JSON.stringify((saved as { timeline?: unknown }).timeline).matchAll(/"text":"([^"]+)"/g)].map((m) => m[1])),
];

export const titleIn = (saved: unknown): string =>
	(saved as { timeline: { tracks: Array<{ clips: Array<{ asset: { type: string; text?: string } }> }> } }).timeline.tracks
		.flatMap((track) => track.clips)
		.find((clip) => clip.asset.type === "text")?.asset.text ?? "";

export class Account {
	rows = new Map<string, Row>();
	/** The edit saves that reached it, with what each was based on. */
	saves: Array<{ id: string; title: string; status: number }> = [];
	/** The templates the editor has read, and those the site's pages have (`openPage`). */
	reads: string[] = [];
	pageReads: string[] = [];
	online = true;
	/** A save arrives, and its answer does not: the page is gone by then. */
	silent = false;
	/** How long the answer to a save is on its way. The template has it by then. */
	slow = 0;
	/** How long these templates are on their way to the editor that opens them. */
	arrives: Record<string, number> = {};
	/** This template's saves fail. */
	broken: string | null = null;
	/** How long the server takes to give a table row its own template, which is then one of `rows`, and how often it was asked. */
	forking = 0;
	forks = 0;
	/** The account's pipeline, when it has one, the templates that were filed under it, and how long each answer about it takes. */
	pipeline: string | null = null;
	filed: string[] = [];
	filing = 0;
	private version = 0;
	private made = 0;

	add(id: string, title: string, more: Partial<Row> = {}): Row {
		const row = { id, name: id, edit: edit(title), updated_at: this.next(), user_id: "user-1", is_builtin: false, mine: true, ...more };
		if (!row.mine) row.user_id = "user-2";
		this.rows.set(id, row);
		return row;
	}

	/** Somebody saves it elsewhere. */
	saveElsewhere(id: string, title: string): void {
		const row = this.rows.get(id);
		if (row) Object.assign(row, { edit: edit(title), updated_at: this.next() });
	}

	/** Every template with its title, as they are saved now. */
	titles(): Record<string, string> {
		return Object.fromEntries([...this.rows].map(([id, row]) => [id, titleIn(row.edit)]));
	}

	private next(): string {
		this.version += 1;
		return new Date(Date.UTC(2027, 0, 1, 10, 0, this.version)).toISOString();
	}

	async serve(page: Page): Promise<void> {
		await page.route(`${HARNESS_ORIGIN}/api/**`, (route) => route.fulfill({ status: 404, json: { error: "Not in this test" } }));
		await page.route(`${HARNESS_ORIGIN}/page/**`, (route) => {
			const id = route.request().url().split("/page/")[1];
			this.pageReads.push(id);
			return route.fulfill({ json: this.rows.get(id) ?? null });
		});
		await page.route(`${HARNESS_ORIGIN}/api/pipeline-configs**`, async (route) => {
			if (!this.pipeline) return route.fallback();
			await new Promise((r) => setTimeout(r, this.filing));
			if (route.request().method() !== "GET") {
				const { generationSettings } = route.request().postDataJSON() as { generationSettings: { bulkGenerate: { groups: Array<{ templatesByRatio?: Record<string, string> }> } } };
				this.filed.push(...generationSettings.bulkGenerate.groups.flatMap((group) => Object.values(group.templatesByRatio ?? {})));
			}
			return route.fulfill({ json: { configs: [{ id: this.pipeline, name: "My pipeline", generation_settings: {} }] } });
		});
		await page.route(`${HARNESS_ORIGIN}/api/pipeline-row-fork`, async (route) => {
			this.forks += 1;
			await new Promise((r) => setTimeout(r, this.forking));
			const { rowId } = route.request().postDataJSON() as { rowId: string };
			// A copy of the one template these specs show rows on, as lib/bulk-generate/fork-row-db.ts makes it.
			const before = this.rows.get(`own-${rowId}`);
			const own = before ?? this.add(`own-${rowId}`, "", { edit: this.rows.get("one")?.edit, kind: "fork", merge_row_id: rowId });
			if (!before) own.created_at = own.updated_at;
			return route.fulfill({ json: { templatesByRatio: { "9:16": own.id }, templates: [{ id: own.id, name: own.name, updatedAt: own.updated_at, untouched: own.updated_at === own.created_at }] } });
		});
		await page.route(/\/api\/editor\/shotstack-templates(?:[/?]|$)/, async (route) => {
			if (!this.online) return route.abort("internetdisconnected");
			const request = route.request();
			const reply = async (status: number, json: object) => {
				if (this.slow && request.method() !== "GET") await new Promise((r) => setTimeout(r, this.slow));
				return route.fulfill({ status, json });
			};
			const [, id, action] = /shotstack-templates\/([^/?]+)(?:\/([^?]+))?/.exec(request.url()) ?? [];
			if (!id && request.method() === "POST") {
				const { name, edit: sent } = request.postDataJSON() as { name: string; edit: Record<string, unknown> };
				this.made += 1;
				return reply(200, this.add(`made-${this.made}`, "", { name, edit: sent }));
			}
			const row = this.rows.get(id);
			if (!row) return reply(404, { error: "Not found" });
			if (action === "clone") {
				const { name } = request.postDataJSON() as { name: string };
				const clone = this.add(`${id}-clone`, titleIn(row.edit), { name });
				return reply(200, { id: clone.id });
			}
			if (request.method() === "GET") {
				this.reads.push(id);
				await new Promise((r) => setTimeout(r, this.arrives[id] ?? 0));
				return reply(200, row);
			}
			if (request.method() !== "PATCH") return reply(404, { error: "Not in this test" });
			const body = request.postDataJSON() as { name?: string; edit?: Record<string, unknown>; expected_updated_at?: string };
			const answer = (status: number, json: object) => {
				if (body.edit) this.saves.push({ id, title: titleIn(body.edit), status });
				return reply(status, json);
			};
			if (id === this.broken) return answer(500, { error: "The database is away" });
			if (row.is_builtin) return answer(409, { error: "Built-in template is read-only; clone it first" });
			if (!row.mine) return answer(404, { error: "Not found" });
			if (body.expected_updated_at && body.expected_updated_at !== row.updated_at) {
				return answer(409, { error: "TEMPLATE_CHANGED", current_updated_at: row.updated_at });
			}
			if (body.name) row.name = body.name;
			if (body.edit) Object.assign(row, { edit: body.edit, updated_at: this.next() });
			if (this.silent) {
				this.saves.push({ id, title: titleIn(row.edit), status: 0 });
				return;
			}
			return answer(200, row);
		});
	}
}
