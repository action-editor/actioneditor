/**
 * Keeps the videos of a plan's ideas (idea-video.ts), one an idea, and has Claude write their scripts: on the
 * key of whoever asks, else on the site's for its owner and for an account that was given its free plan. Who
 * may see or change a plan is asked first, by the route. Server only.
 */
import type { SupabaseClient } from "@supabase/supabase-js";
import { askWebForUser, readOwnKeysState } from "@/lib/llm/own-keys";
import { askSiteAi, SiteAiError, siteAiReady } from "@/lib/site-ai";
import type { Asker } from "./answers";
import { ideasOnPage, isSiteOwner, shownResearch } from "./client-plan-store";
import { draftOf, type IdeaDraft, type Length, readDraft } from "./idea-video";
import { askForScripts, type IdeaToWrite } from "./idea-video-ask";

const TABLE = "idea_videos";
/** Ideas in one question. */
const AT_ONCE = 10;
/** Ideas in one question: the scripts of ten filled the longest answer, and are longer still in other languages. */
const TOGETHER = 5;

export type ScriptKey = "own" | "site" | "free" | null;
export interface IdeaVideos {
	/** By the idea's first line. */
	drafts: Record<string, IdeaDraft>;
	/** Whose Claude key writes a script for this person; null: they need one of their own. */
	key: ScriptKey;
	/** Where this person makes a video of them; null: the plan has no pipeline, or not one they may change (the site's owner, on somebody else's plan). */
	pipelineId: string | null;
}

/** Whose key writes this person's scripts. The free ones come out of what the site gives with the free plan (lib/site-ai SITE_AI_USES.free_plan). */
export async function scriptKey(db: SupabaseClient, userId: string): Promise<ScriptKey> {
	const keys = await readOwnKeysState(db, userId);
	if (keys.providers.some((p) => p.id === "anthropic" && p.connected && p.status === "ok")) return "own";
	if (await isSiteOwner(db, userId)) return (await siteAiReady(db, userId, "client_plan")) ? "site" : null;
	const { data } = await db.from("users").select("free_plan_at").eq("id", userId).maybeSingle<{ free_plan_at: string | null }>();
	return data?.free_plan_at && (await siteAiReady(db, userId, "free_plan")) ? "free" : null;
}

export async function ideaDrafts(db: SupabaseClient, pageId: string): Promise<Record<string, IdeaDraft>> {
	const { data, error } = await db.from(TABLE).select("opening, draft").eq("page_id", pageId);
	if (error) throw new Error(error.message);
	return Object.fromEntries(((data ?? []) as Array<{ opening: string; draft: unknown }>).flatMap((r) => (readDraft(r.draft) ? [[r.opening, readDraft(r.draft) as IdeaDraft]] : [])));
}

export const ideaVideos = async (db: SupabaseClient, userId: string, { page, mine }: { page: { id: string; pipelineId: string | null }; mine: boolean }): Promise<IdeaVideos> => {
	const [drafts, key] = await Promise.all([ideaDrafts(db, page.id), scriptKey(db, userId)]);
	return { drafts, key, pipelineId: mine ? page.pipelineId : null };
};

async function keep(db: SupabaseClient, pageId: string, drafts: ReadonlyArray<[string, IdeaDraft]>, replace: boolean): Promise<void> {
	if (!drafts.length) return;
	const updated_at = new Date().toISOString();
	const { error } = await db.from(TABLE).upsert(
		drafts.map(([opening, draft]) => ({ page_id: pageId, opening, draft, updated_at })),
		{ onConflict: "page_id,opening", ignoreDuplicates: !replace },
	);
	if (error) throw new Error(error.message);
}

/** What the plan's people changed. Null: that is no draft, or not of an idea of this plan. */
export async function saveDraft(db: SupabaseClient, pageId: string, opening: string, draft: unknown): Promise<IdeaDraft | null> {
	const good = readDraft(draft);
	if (!good || !(await ideasOnPage(db, pageId)).some((i) => i.opening === opening)) return null;
	await keep(db, pageId, [[opening, good]], true);
	return good;
}

/**
 * Has Claude write scripts: of one idea, in place of the one it has, or of every idea that has none and
 * nobody turned down. Throws SiteAiError "key" without a key to use, "idea" when there is nothing to write.
 */
export async function writeScripts(db: SupabaseClient, userId: string, pageId: string, name: string, a: { opening?: string; length: Length; language: string }): Promise<void> {
	const [key, was, onPage, { research }] = await Promise.all([scriptKey(db, userId), ideaDrafts(db, pageId), ideasOnPage(db, pageId), shownResearch(db, pageId, name)]);
	const wanted = a.opening === undefined ? onPage.filter((i) => i.opening && i.vote !== -1 && !was[i.opening]).slice(0, AT_ONCE) : onPage.filter((i) => i.opening === a.opening).slice(0, 1);
	if (!wanted.length) {
		if (a.opening === undefined) return;
		throw new SiteAiError("idea", 404);
	}
	if (!key) throw new SiteAiError("key", 409);
	const report = research?.report ?? null;
	const ideas = wanted.map(({ opening, style }): IdeaToWrite => {
		const known = report?.ideas.find((i) => i.opening === opening);
		return { opening, style, platform: known?.platform, why: known?.why, facts: known?.facts, built: report?.marketPosts.find((p) => p.url !== "" && p.url === known?.sourceUrl)?.built };
	});
	const use = key === "site" ? "client_plan" : "free_plan";
	const ask: Asker = (question) => (key === "own" ? askWebForUser(db, userId, "client_plan", question) : askSiteAi(db, userId, use, question));
	const parts = Array.from({ length: Math.ceil(ideas.length / TOGETHER) }, (_, n) => ideas.slice(n * TOGETHER, (n + 1) * TOGETHER));
	const answers = await Promise.allSettled(parts.map((part) => askForScripts(ask, part, { name, website: research?.website ?? "", report, length: a.length, language: a.language })));
	const made = answers.flatMap((one) => (one.status === "fulfilled" ? [...one.value] : []));
	await keep(db, pageId, made.map(([opening, script]) => [opening, draftOf(script, a.length, was[opening])]), a.opening !== undefined);
	// What was written stays; asked again, only the others are.
	for (const one of answers) if (one.status === "rejected") throw one.reason;
	if (!made.length) throw new Error("Claude wrote no script that can be used.");
}
