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
	user_id: string;
	is_builtin: boolean;
	mine: boolean;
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
				return reply(200, row);
			}
			if (request.method() !== "PATCH") return reply(404, { error: "Not in this test" });
			const body = request.postDataJSON() as { name?: string; edit?: Record<string, unknown>; expected_updated_at?: string };
			const answer = (status: number, json: object) => {
				if (body.edit) this.saves.push({ id, title: titleIn(body.edit), status });
				return reply(status, json);
			};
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
