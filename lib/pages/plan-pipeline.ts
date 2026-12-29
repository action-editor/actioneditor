/**
 * What a plan page shows of the pipeline it belongs to (plan-items.ts), read when the page is opened:
 * the videos in its review, approved and scheduled, the clip ideas no video was made of yet, what is on
 * its calendar, its accounts, sources and logo. The page names no file's address: a video plays through
 * /api/plan/<name>/video/<id>, which asks who is looking (plan-access.ts) before it sends them on. Server only.
 */
import { createHash } from "node:crypto";
import type { SupabaseClient } from "@supabase/supabase-js";
import { spansTotalSec } from "@/lib/bulk-generate/clip-spans";
import type { MergeClipIdea } from "@/lib/bulk-generate/merge-data";
import { type BulkGenerateConfig, normalizeBulkGenerate } from "@/lib/bulk-generate/types";
import { type ClipGenerationRow, rowMatchesClipIdea } from "@/lib/clip/generations";
import { parseBrandGuide } from "@/lib/pipeline/brand-guide";
import { readCopy, resolveCopy } from "@/lib/posting/copy";
import { pipelineAccountIds, type PublishSettings } from "@/lib/posting/pipeline-settings";
import { postKindOf, postMediaUrl } from "@/lib/posting/post-kind";
import { contentTitle } from "@/lib/social/copy-text";
import type { ShareRead } from "@/lib/storage/providers/types";
import { freshRead } from "./app-blocks";
import { saidOnPlan } from "./plan-answers";
import { CLIP, NOTHING_SAID, type PlanDate, type PlanItem, type PlanPipeline, pipelineParts, type Said, VIDEO } from "./plan-items";
import { signPicture } from "./plan-passes";

/** What someone can still say something about. */
const WAITING = ["reviewing", "approved", "scheduled", "posting"];
const WAITING_MAX = 100;
const POSTED_MAX = 60;
const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface QueueRow {
	id: string;
	status: string;
	source_video_url: string | null;
	trimmed_video_url: string | null;
	still_url: string | null;
	start_sec: number | string | null;
	end_sec: number | string | null;
	clip_title: string | null;
	social_meta: Record<string, unknown> | null;
	selected_account_ids: string[] | null;
	scheduled_for: string | null;
	updated_at: string;
}

interface Account {
	id: string;
	platform: string;
	display_name: string | null;
	avatar_url: string | null;
	profile_url: string | null;
}

interface Receipt {
	pipeline_queue_id: string;
	connection_id: string | null;
	platform: string | null;
	account_label: string | null;
	scheduled_for: string | null;
	post_url: string | null;
	created_at: string;
}

const QUEUE = "id, status, source_video_url, trimmed_video_url, still_url, start_sec, end_sec, clip_title, social_meta, selected_account_ids, scheduled_for, updated_at";
const none = Promise.resolve({ data: [], error: null });

function rowsOf<T>({ data, error }: { data: unknown; error: { message: string } | null }): T[] {
	if (error) throw new Error(error.message);
	return (data ?? []) as T[];
}

const web = (url: string | null | undefined): string => (url && /^https:\/\//i.test(url) ? url : "");
const words = (copy: { caption?: string; hashtags?: readonly string[] }): string => [copy.caption?.trim(), copy.hashtags?.map((t) => `#${t}`).join(" ")].filter(Boolean).join("\n\n");
/** An idea's own id names the file it is from. */
const ideaKey = (id: string): string => CLIP + createHash("sha256").update(id).digest("base64url").slice(0, 22);
const titleOf = (row: Pick<QueueRow, "social_meta" | "clip_title">): string => readCopy(row.social_meta, row.clip_title).general.title?.trim() || contentTitle(row.clip_title);

/** The clip ideas in the tables of a pipeline's Generate tab, each once; rows left out of a run are left out here. */
function ideasOf(bulkGenerate: unknown): MergeClipIdea[] {
	const ideas = new Map<string, MergeClipIdea>();
	for (const group of normalizeBulkGenerate(bulkGenerate as BulkGenerateConfig).groups ?? []) {
		if (group.kind === "folder") continue;
		for (const row of group.mergeData?.rows ?? []) {
			if (row.ignored) continue;
			for (const idea of Object.values(row.clipIdeas ?? {})) if (!ideas.has(idea.id)) ideas.set(idea.id, { ...idea, title: idea.title || group.name || "" });
		}
	}
	return [...ideas.values()];
}

/** Whether a video was made of an idea, by any row of the queue that did not fail. */
type Made = Pick<ClipGenerationRow, "source_video_url"> & { start_sec: unknown; end_sec: unknown; clip_id: string | null; file_id: string | null; gen_start: string | null; gen_end: string | null };
const MADE = "source_video_url, start_sec, end_sec, clip_id:social_meta->>clip_id, file_id:social_meta->source_ref->>providerFileId, gen_start:social_meta->>gen_start_sec, gen_end:social_meta->>gen_end_sec";
const madeOf = (idea: MergeClipIdea, rows: readonly Made[]): boolean =>
	rows.some(
		(r) =>
			r.clip_id === idea.id ||
			rowMatchesClipIdea(
				{ start_sec: idea.startSec, end_sec: idea.endSec, sourceFileId: idea.providerFileId, sourceUrl: idea.sourceUrl },
				{ start_sec: Number(r.start_sec), end_sec: Number(r.end_sec), template_id: "", reframe_ratio: null, clip_group_id: null, created_at: "", source_video_url: r.source_video_url, providerFileId: r.file_id, gen_start_sec: r.gen_start === null ? null : Number(r.gen_start), gen_end_sec: r.gen_end === null ? null : Number(r.gen_end) },
			),
	);

const settingsOf = async (db: SupabaseClient, pipelineId: string) => rowsOf<{ user_id: string; generation_settings: Record<string, unknown> | null }>(await db.from("pipeline_configs").select("user_id, generation_settings").eq("id", pipelineId))[0] ?? null;

const readAccounts = async (db: SupabaseClient, ownerId: string, ids: readonly string[]): Promise<Map<string, Account>> => {
	const asked = [...new Set(ids)].filter((id) => UUID.test(id));
	return new Map(asked.length ? rowsOf<Account>(await db.from("user_social_connections").select("id, platform, display_name, avatar_url, profile_url").eq("user_id", ownerId).in("id", asked)).map((a) => [a.id, a]) : []);
};

function itemOf(row: QueueRow, name: string, accounts: ReadonlyMap<string, Account>, said: Said): PlanItem {
	const copy = readCopy(row.social_meta, row.clip_title);
	const kind = postKindOf(row);
	const text = words(copy.general);
	const seconds = Number(row.end_sec) - Number(row.start_sec);
	return {
		key: VIDEO + row.id,
		kind,
		title: titleOf(row),
		text,
		src: kind === "text" ? null : `/api/plan/${name}/video/${row.id}`,
		poster: kind === "video" && row.still_url ? `/api/plan-picture/${signPicture(row.id)}` : null,
		seconds: kind === "video" && seconds > 0 ? seconds : null,
		source: "",
		posts: (row.selected_account_ids ?? []).flatMap((id) => {
			const account = accounts.get(id);
			if (!account) return [];
			const own = words(resolveCopy(copy, account.platform, id));
			return [{ platform: account.platform, account: account.display_name ?? "", text: own === text ? "" : own }];
		}),
		at: row.status === "scheduled" ? row.scheduled_for : null,
		answer: said.answer,
		comments: said.comments,
	};
}

const placesOf = (row: QueueRow, accounts: ReadonlyMap<string, Account>): PlanDate["places"] =>
	(row.selected_account_ids ?? []).flatMap((id) => {
		const account = accounts.get(id);
		return account ? [{ platform: account.platform, account: account.display_name ?? "", url: "" }] : [];
	});

/** What a page shows of its pipeline, and no more than `parts` of it; null without a pipeline. `name`: the plan's. */
export async function planPipeline(db: SupabaseClient, page: { id: string; pipelineId: string | null }, name: string, parts = pipelineParts(null)): Promise<PlanPipeline | null> {
	const { pipelineId } = page;
	if (!pipelineId) return null;
	const queue = (statuses: readonly string[], max: number) => db.from("pipeline_queue").select(QUEUE).eq("pipeline_id", pipelineId).in("status", [...statuses]).order("created_at", { ascending: false }).limit(max);
	const [config, waitingRows, postedRows, madeRows, saidOf] = await Promise.all([
		settingsOf(db, pipelineId),
		parts.videos || parts.dates ? queue(WAITING, WAITING_MAX) : none,
		parts.dates ? queue(["posted"], POSTED_MAX) : none,
		parts.ideas ? db.from("pipeline_queue").select(MADE).eq("pipeline_id", pipelineId).neq("status", "failed").order("created_at", { ascending: false }).limit(1000) : none,
		parts.videos || parts.ideas ? saidOnPlan(db, page.id) : new Map<string, Said>(),
	]);
	if (!config) return null;
	const settings = config.generation_settings ?? {};
	const [waiting, posted, made] = [rowsOf<QueueRow>(waitingRows), rowsOf<QueueRow>(postedRows), rowsOf<Made>(madeRows)];
	const own = parts.accounts ? pipelineAccountIds(settings as PublishSettings) : [];
	const [accounts, receiptRows] = await Promise.all([
		readAccounts(db, config.user_id, [...own, ...[...waiting, ...posted].flatMap((r) => r.selected_account_ids ?? [])]),
		posted.length ? db.from("publish_receipts").select("pipeline_queue_id, connection_id, platform, account_label, scheduled_for, post_url, created_at").in("pipeline_queue_id", posted.map((r) => r.id)).in("status", ["accepted", "published"]) : none,
	]);
	const receipts = rowsOf<Receipt>(receiptRows);

	const ideas = parts.ideas ? ideasOf(settings.bulkGenerate).filter((idea) => !madeOf(idea, made)) : [];
	return {
		items: [
			...(parts.videos ? waiting.map((r) => itemOf(r, name, accounts, saidOf.get(VIDEO + r.id) ?? NOTHING_SAID)) : []),
			...ideas.map((idea): PlanItem => {
				const { answer, comments } = saidOf.get(ideaKey(idea.id)) ?? NOTHING_SAID;
				const seconds = idea.spans ? spansTotalSec(idea.spans) : idea.endSec - idea.startSec;
				return { key: ideaKey(idea.id), kind: "clip", title: contentTitle(idea.title), text: idea.text ?? "", src: null, poster: null, seconds: seconds > 0 ? seconds : null, source: idea.sourceName ?? "", posts: [], at: null, answer, comments };
			}),
		],
		dates: parts.dates
			? [
					...waiting.flatMap((r): PlanDate[] => (r.scheduled_for && (r.status === "scheduled" || r.status === "posting") ? [{ id: r.id, title: titleOf(r), at: r.scheduled_for, posted: false, places: placesOf(r, accounts) }] : [])),
					...posted.map((r): PlanDate => {
						const sent = receipts.filter((x) => x.pipeline_queue_id === r.id);
						const at = sent.map((x) => x.scheduled_for ?? x.created_at).sort()[0];
						const places = sent.map((x) => ({ platform: x.platform ?? "", account: x.account_label ?? "", url: web(x.post_url) }));
						return { id: r.id, title: titleOf(r), at: at ?? r.scheduled_for ?? r.updated_at, posted: true, places: places.length ? places : placesOf(r, accounts) };
					}),
				]
			: [],
		accounts: parts.accounts ? [...accounts.values()].filter((a) => own.length === 0 || own.includes(a.id)).map((a) => ({ platform: a.platform, name: a.display_name ?? "", avatarUrl: web(a.avatar_url), profileUrl: web(a.profile_url) })) : [],
		sources: parts.sources ? sourcesOf(settings.selectedFiles) : [],
		logo: parts.logo ? logoOf(settings.brandGuide) : "",
	};
}

function sourcesOf(selected: unknown): PlanPipeline["sources"] {
	return Object.values(selected && typeof selected === "object" ? (selected as Record<string, { name?: unknown; totalDurationSec?: unknown } | null>) : {}).flatMap((f) => {
		const name = typeof f?.name === "string" ? f.name.trim() : "";
		const seconds = Number(f?.totalDurationSec);
		return name ? [{ name, seconds: seconds > 0 ? seconds : null }] : [];
	});
}

/** The logo's own address, or one on this site. */
function logoOf(brandGuide: unknown): string {
	const url = parseBrandGuide(brandGuide).logo?.url ?? "";
	return web(url) || (/^\/(?!\/)/.test(url) ? url : "");
}

/** What a key names in the pipeline, for an answer to it; null when the pipeline has no such thing. */
export async function planItemTitle(db: SupabaseClient, pipelineId: string, key: string): Promise<string | null> {
	if (key.startsWith(VIDEO)) {
		const id = key.slice(VIDEO.length);
		if (!UUID.test(id)) return null;
		const [row] = rowsOf<QueueRow>(await db.from("pipeline_queue").select("clip_title, social_meta").eq("id", id).eq("pipeline_id", pipelineId).in("status", WAITING));
		return row ? titleOf(row) : null;
	}
	const idea = key.startsWith(CLIP) ? ideasOf((await settingsOf(db, pipelineId))?.generation_settings?.bulkGenerate).find((i) => ideaKey(i.id) === key) : undefined;
	return idea ? contentTitle(idea.title) : null;
}

/** The file of a video or picture the page shows, for whoever may see the page; null when it shows no such thing or the file is gone. */
export async function planVideo(db: SupabaseClient, pipelineId: string | null, queueId: string): Promise<ShareRead | null> {
	if (!pipelineId || !UUID.test(queueId)) return null;
	const [row] = rowsOf<QueueRow>(await db.from("pipeline_queue").select("source_video_url, trimmed_video_url, social_meta").eq("id", queueId).eq("pipeline_id", pipelineId).in("status", WAITING));
	return row ? freshRead(db, postMediaUrl(row)) : null;
}

/** A picture of a video that does not play: a picture post itself, a still of the video, or how its template looks. Null when it has none or is gone. */
export async function planPicture(db: SupabaseClient, queueId: string): Promise<ShareRead | null> {
	if (!UUID.test(queueId)) return null;
	const [row] = rowsOf<QueueRow & { template_id: string | null }>(await db.from("pipeline_queue").select("source_video_url, trimmed_video_url, still_url, template_id, social_meta").eq("id", queueId));
	if (!row) return null;
	if (postKindOf(row) === "image") return freshRead(db, postMediaUrl(row));
	const still = await freshRead(db, row.still_url);
	if (still) return still;
	if (!row.template_id || !UUID.test(row.template_id)) return null;
	const [template] = rowsOf<{ thumbnail_url: string | null }>(await db.from("shotstack_templates").select("thumbnail_url").eq("id", row.template_id));
	return freshRead(db, template?.thumbnail_url);
}
