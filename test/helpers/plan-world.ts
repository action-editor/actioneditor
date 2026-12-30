/** A pipeline with a plan page, plans without one, and the people around them, for the tests of /plan/<name>. */
import { SESSION_COOKIE, signSessionCookie } from "../../lib/ghl/sso";
import { AppRequest } from "../../src/web/http";
import { fakeRest } from "./fake-rest";
import { type FakeTables, fakeTables } from "./fake-tables";

const id = (end: string) => `00000000-0000-4000-8000-${end.padStart(12, "0")}`;
/** The pipeline's owner, an editor and a viewer of it, someone else, and the site's owner. */
export const [MAKER, EDITOR, VIEWER, OTHER, OWNER] = ["1", "2", "3", "4", "5"].map(id);
export const [PIPELINE, SECOND_PIPELINE, OTHERS_PIPELINE] = ["a1", "a2", "a3"].map(id);
/** Pages: the pipeline's, one MAKER has, one nobody has, one of OTHER's. */
export const [CLIENT_PAGE, OWN_PAGE, OPEN_PAGE, OTHERS_PAGE] = ["b1", "b2", "b3", "b4"].map(id);
/** The pipeline's videos: waiting, scheduled, posted, failed; and one of another pipeline. */
export const [WAITING, SCHEDULED, POSTED, FAILED, ELSEWHERE] = ["c1", "c2", "c3", "c4", "c5"].map(id);
export const [ACCOUNT, TEMPLATE] = ["d1", "d2"].map(id);

const page = (pageId: string, slug: string, created_by: string | null, created_at: string, data: Record<string, unknown> = {}, pipeline_id: string | null = null) => ({ id: pageId, kind: "promotion", slug, language: "en", blocks: [], status: "published", data: { title: slug, ...data }, created_by, pipeline_id, created_at, updated_at: created_at });
const video = (queueId: string, status: string, title: string, more: Record<string, unknown> = {}) => ({ id: queueId, user_id: MAKER, pipeline_id: PIPELINE, status, clip_title: title, source_video_url: "https://files.example/source.mp4", trimmed_video_url: `https://files.example/${queueId}.mp4`, start_sec: 0, end_sec: 21, social_meta: null, selected_account_ids: [ACCOUNT], scheduled_for: null, template_id: TEMPLATE, created_at: `2026-12-2${queueId.slice(-1)}T00:00:00Z`, updated_at: "2026-12-28T00:00:00Z", ...more });
const idea = (ideaId: string, title: string, startSec: number) => ({ id: ideaId, title, text: `What is said in ${title}`, startSec, endSec: startSec + 30, sourceName: "Talk", sourceUrl: "https://files.example/talk.mp4", providerFileId: "talk" });

/** What the database's rename_plan does (supabase/migrations/20270102500000_plan_names.sql). */
function renamePlan(db: FakeTables, { p_page: id, p_name: name }: { p_page: string; p_name: string }): boolean {
	const { pages, plan_old_names: old, page_entries: entries } = db.tables;
	const page = pages.find((p) => p.id === id && p.kind === "promotion");
	if (!page || pages.some((p) => p.slug === name && p !== page) || old.some((o) => o.name === name && o.page_id !== id)) return false;
	if (page.slug === name) return true;
	db.tables.plan_old_names = [...old.filter((o) => o.name !== name), { name: page.slug, page_id: id }];
	page.slug = name;
	for (const entry of entries) if (entry.page_id === id) entry.page_key = name;
	return true;
}

export function planWorld(): FakeTables {
	const db = fakeTables(
		{
			users: [
				{ id: MAKER, email: "maker@site.example", name: "Maker", email_opt_in: true, email_plans: [], free_plan_at: null },
				{ id: EDITOR, email: "editor@site.example", name: "", email_opt_in: null, email_plans: [], free_plan_at: null },
				{ id: VIEWER, email: "viewer@site.example", name: "Viewer", email_opt_in: false, email_plans: [], free_plan_at: null },
				{ id: OTHER, email: "other@site.example", name: "Other", email_opt_in: null, email_plans: [], free_plan_at: null },
				{ id: OWNER, email: "owner@site.example", name: "Owner", email_opt_in: null, email_plans: [], free_plan_at: null },
			],
			pipeline_configs: [
				{ id: PIPELINE, user_id: MAKER, name: "Jane Homes", sort_order: 0, generation_settings: { bulkGenerate: { groups: [{ id: "g1", name: "Reels", mergeData: { columns: [], rows: [{ id: "r1", values: {}, clipIdeas: { CLIP: idea("idea-1", "Price per square foot", 100) } }, { id: "r2", values: {}, clipIdeas: { CLIP: idea("idea-2", "Already filmed", 0) } }] } }] }, publishingProfiles: [{ scope: "account", accountId: ACCOUNT, post: true }] } },
				{ id: SECOND_PIPELINE, user_id: MAKER, name: "Second", sort_order: 1, generation_settings: {} },
				{ id: OTHERS_PIPELINE, user_id: OTHER, name: "Theirs", sort_order: 0, generation_settings: {} },
			],
			pipeline_shares: [
				{ pipeline_id: PIPELINE, user_id: EDITOR, role: "editor", pipeline: { id: PIPELINE, user_id: MAKER } },
				{ pipeline_id: PIPELINE, user_id: VIEWER, role: "viewer", pipeline: { id: PIPELINE, user_id: MAKER } },
			],
			pages: [
				page(CLIENT_PAGE, "jane-homes", MAKER, "2026-12-20T00:00:00Z", { title: "Jane Homes", client: true, locked: true }, PIPELINE),
				page(OWN_PAGE, "own-plan", MAKER, "2026-12-10T00:00:00Z", { locked: true }),
				page(OPEN_PAGE, "spring-launch", null, "2026-12-11T00:00:00Z"),
				page(OTHERS_PAGE, "theirs", OTHER, "2026-12-12T00:00:00Z"),
			],
			pipeline_queue: [
				video(WAITING, "reviewing", "Tour of the kitchen"),
				video(SCHEDULED, "scheduled", "Three things buyers miss", { scheduled_for: "2027-01-04T15:00:00Z" }),
				video(POSTED, "posted", "Already filmed", { social_meta: { clip_id: "idea-2" } }),
				video(FAILED, "failed", "Failed one"),
				video(ELSEWHERE, "reviewing", "Of another pipeline", { pipeline_id: OTHERS_PIPELINE, user_id: OTHER }),
			],
			publish_receipts: [{ id: id("e1"), pipeline_queue_id: POSTED, connection_id: ACCOUNT, platform: "instagram", account_label: "janehomes", scheduled_for: null, post_url: "https://www.instagram.com/p/1", status: "published", created_at: "2026-12-24T00:00:00Z" }],
			user_social_connections: [{ id: ACCOUNT, user_id: MAKER, platform: "instagram", display_name: "janehomes", avatar_url: null, profile_url: "https://www.instagram.com/janehomes" }],
			shotstack_templates: [{ id: TEMPLATE, user_id: MAKER, name: "Reels", edit: { timeline: "private" }, is_builtin: false, thumbnail_url: "https://files.example/look.png" }],
			page_entries: [],
			plan_old_names: [],
			plan_research: [],
			page_kinds: [],
			access_products: [],
		},
		{ pages: ["slug", "pipeline_id"] },
	);
	db.client.rpc = async (fn: string, args: { p_page: string; p_name: string }) => (fn === "rename_plan" ? { data: renamePlan(db, args), error: null } : { data: null, error: { message: `no function ${fn}` } });
	return db;
}

/** The settings of a site, and its database answering at the address its routes ask. */
export function useSite(db: () => FakeTables, elsewhere?: (request: Request) => Response | Promise<Response>): () => void {
	const before = { fetch: globalThis.fetch, env: { ...process.env } };
	Object.assign(process.env, { PUBLIC_SUPABASE_URL: "https://db.example", SUPABASE_SERVICE_ROLE_KEY: "x", GHL_SHARED_SECRET: "test-secret", CREDENTIALS_KEY: "test-credentials-key", ADMIN_EMAILS: "owner@site.example", PUBLIC_APP_URL: "https://site.example" });
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init);
		if (request.url.startsWith("https://db.example/")) return fakeRest(db(), request);
		if (!elsewhere) throw new Error(`asked ${request.url}`);
		return elsewhere(request);
	}) as typeof fetch;
	return () => {
		globalThis.fetch = before.fetch;
		process.env = { ...before.env };
	};
}

/** What an answer calls the pipeline's one clip idea without a video. */
export async function clipKey(db: FakeTables): Promise<string> {
	const { planPipeline } = await import("../../lib/pages/plan-pipeline");
	return (await planPipeline(db.client, { id: CLIENT_PAGE, pipelineId: PIPELINE }, "jane-homes"))?.items.find((i) => i.kind === "clip")?.key ?? "";
}

type Handler = (request: AppRequest, context: { params: Promise<never> }) => Promise<Response>;
let visitor = 0;

/** Asks a route as `viewer`, or as nobody, each time from another address, so no limit on tries is met by accident. */
export async function ask(handler: unknown, method: string, params: Record<string, string>, viewer: string | null, body?: unknown, more: { cookie?: string; ip?: string; query?: string } = {}) {
	const cookies = [viewer ? `${SESSION_COOKIE}=${signSessionCookie(viewer)}` : "", more.cookie ?? ""].filter(Boolean).join("; ");
	visitor += 1;
	const request = new AppRequest(`https://site.example/api/x${more.query ?? ""}`, {
		method,
		headers: { "content-type": "application/json", "x-forwarded-for": more.ip ?? `10.0.${visitor >> 8}.${visitor & 255}`, ...(cookies ? { cookie: cookies } : {}) },
		...(body === undefined ? {} : { body: JSON.stringify(body) }),
	});
	const res = await (handler as Handler)(request, { params: Promise.resolve(params) as Promise<never> });
	const text = await res.text();
	return { status: res.status, headers: res.headers, text, body: (text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : null) as Record<string, unknown> };
}
