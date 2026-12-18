/**
 * Learning from "Ask our team": in
 * admin → Questions the site owner marks a thread answered, which turns the
 * person's last question and the team's reply after it into a suggested help
 * fact; once approved, the AI Director answers matching questions with it
 * (lib/help/learned.ts). Server only.
 */

import type { SupabaseClient } from "@supabase/supabase-js";
import {
	HELP_FACT_ANSWER_MAX,
	HELP_FACT_QUESTION_MAX,
	normalizeMatchWords,
	suggestMatchWords,
} from "@/lib/help/learned";
import { forgetApprovedHelpFacts } from "@/lib/help/learned-store";
import { getServiceSupabase } from "@/lib/supabase/service";

type Msg = { id: string; user_id: string; direction: "in" | "out"; body: string; created_at: string };

export interface QuestionPair {
	question: { id: string; body: string; at: string };
	/** The team's messages after the question, oldest first, joined. */
	reply: { ids: string[]; body: string; at: string };
}

export interface AdminThread {
	userId: string;
	email: string | null;
	/** The latest question that has a reply. */
	pair: QuestionPair | null;
	/** The newest message is the person's: a question waits for the team. */
	waiting: string | null;
	lastAt: string;
	answeredAt: string | null;
}

export type HelpFactStatus = "suggested" | "approved";

export interface AdminHelpFact {
	id: string;
	question: string;
	answer: string;
	matchWords: string[];
	status: HelpFactStatus;
	createdAt: string;
	approvedAt: string | null;
}

export class LearningError extends Error {
	constructor(
		message: string,
		readonly status: number,
	) {
		super(message);
	}
}

/** Pure: the latest question with a reply after it, from one person's messages oldest first. */
export function latestPair(messages: readonly Pick<Msg, "id" | "direction" | "body" | "created_at">[]): QuestionPair | null {
	for (let i = messages.length - 1; i >= 0; i--) {
		if (messages[i].direction !== "in") continue;
		const replies: typeof messages[number][] = [];
		for (let j = i + 1; j < messages.length && messages[j].direction === "out"; j++) replies.push(messages[j]);
		if (replies.length === 0) continue;
		const q = messages[i];
		return {
			question: { id: q.id, body: q.body, at: q.created_at },
			reply: {
				ids: replies.map((r) => r.id),
				body: replies.map((r) => r.body.trim()).join("\n\n"),
				at: replies[replies.length - 1].created_at,
			},
		};
	}
	return null;
}

const THREADS_SHOWN = 50;
const MESSAGES_READ = 2000;

/** The latest threads, newest message first. */
export async function listQuestionThreads(supabase: SupabaseClient = getServiceSupabase()): Promise<AdminThread[]> {
	const { data: threads, error } = await supabase
		.from("support_threads")
		.select("user_id, answered_at, updated_at")
		.order("updated_at", { ascending: false })
		.limit(THREADS_SHOWN);
	if (error) throw new Error(error.message);
	const rows = (threads ?? []) as Array<{ user_id: string; answered_at: string | null; updated_at: string }>;
	if (rows.length === 0) return [];
	const ids = rows.map((r) => r.user_id);
	const [{ data: msgs, error: msgError }, { data: users }] = await Promise.all([
		supabase
			.from("support_messages")
			.select("id, user_id, direction, body, created_at")
			.in("user_id", ids)
			.order("created_at", { ascending: false })
			.limit(MESSAGES_READ),
		supabase.from("users").select("id, email").in("id", ids),
	]);
	if (msgError) throw new Error(msgError.message);
	const byUser = new Map<string, Msg[]>();
	for (const m of ((msgs ?? []) as Msg[]).reverse()) {
		const list = byUser.get(m.user_id) ?? [];
		list.push(m);
		byUser.set(m.user_id, list);
	}
	const emails = new Map(((users ?? []) as Array<{ id: string; email: string | null }>).map((u) => [u.id, u.email]));
	return rows
		.map((r) => {
			const list = byUser.get(r.user_id) ?? [];
			const last = list[list.length - 1];
			return {
				userId: r.user_id,
				email: emails.get(r.user_id) ?? null,
				pair: latestPair(list),
				waiting: last?.direction === "in" ? last.body : null,
				lastAt: last?.created_at ?? r.updated_at,
				answeredAt: r.answered_at,
			};
		})
		.filter((t) => t.pair || t.waiting)
		.sort((a, b) => (a.lastAt < b.lastAt ? 1 : -1));
}

function toFact(r: {
	id: string;
	question: string;
	answer: string;
	match_words: string[] | null;
	status: HelpFactStatus;
	created_at: string;
	approved_at: string | null;
}): AdminHelpFact {
	return {
		id: r.id,
		question: r.question,
		answer: r.answer,
		matchWords: r.match_words ?? [],
		status: r.status,
		createdAt: r.created_at,
		approvedAt: r.approved_at,
	};
}

const FACT_COLUMNS = "id, question, answer, match_words, status, created_at, approved_at";

/** Every learned fact: suggested first, then approved, newest first within each. */
export async function listHelpFacts(supabase: SupabaseClient = getServiceSupabase()): Promise<AdminHelpFact[]> {
	const { data, error } = await supabase.from("help_facts").select(FACT_COLUMNS).order("created_at", { ascending: false }).limit(500);
	if (error) throw new Error(error.message);
	const facts = ((data ?? []) as Parameters<typeof toFact>[0][]).map(toFact);
	return [...facts.filter((f) => f.status === "suggested"), ...facts.filter((f) => f.status === "approved")];
}

/** Mark a thread answered: its latest question and reply become a suggested fact. */
export async function markAnswered(userId: string, supabase: SupabaseClient = getServiceSupabase()): Promise<AdminHelpFact> {
	const { data: msgs, error } = await supabase
		.from("support_messages")
		.select("id, user_id, direction, body, created_at")
		.eq("user_id", userId)
		.order("created_at", { ascending: false })
		.limit(200);
	if (error) throw new Error(error.message);
	const pair = latestPair(((msgs ?? []) as Msg[]).reverse());
	if (!pair) throw new LearningError("This thread has no question with a reply yet.", 409);
	const { data: row, error: insertError } = await supabase
		.from("help_facts")
		.insert({
			question: pair.question.body.trim().slice(0, HELP_FACT_QUESTION_MAX),
			answer: pair.reply.body.slice(0, HELP_FACT_ANSWER_MAX),
			match_words: suggestMatchWords(pair.question.body),
			status: "suggested",
			source_message_id: pair.reply.ids[pair.reply.ids.length - 1],
		})
		.select(FACT_COLUMNS)
		.single();
	if (insertError) throw new Error(insertError.message);
	await supabase.from("support_threads").update({ answered_at: new Date().toISOString() }).eq("user_id", userId);
	return toFact(row as Parameters<typeof toFact>[0]);
}

export interface HelpFactPatch {
	question?: unknown;
	answer?: unknown;
	matchWords?: unknown;
	status?: unknown;
}

/** Pure: the columns a patch from the admin page sets, or the reason it is refused. */
export function factUpdate(patch: HelpFactPatch, now: string): Record<string, unknown> | string {
	const out: Record<string, unknown> = {};
	if (patch.question !== undefined) {
		if (typeof patch.question !== "string" || !patch.question.trim()) return "The question cannot be empty.";
		out.question = patch.question.trim().slice(0, HELP_FACT_QUESTION_MAX);
	}
	if (patch.answer !== undefined) {
		if (typeof patch.answer !== "string" || !patch.answer.trim()) return "The answer cannot be empty.";
		if (patch.answer.trim().length > HELP_FACT_ANSWER_MAX) return `Keep the answer under ${HELP_FACT_ANSWER_MAX} characters.`;
		out.answer = patch.answer.trim();
	}
	if (patch.matchWords !== undefined) {
		if (!Array.isArray(patch.matchWords)) return "Match words must be a list.";
		out.match_words = normalizeMatchWords(patch.matchWords.filter((w): w is string => typeof w === "string"));
	}
	if (patch.status !== undefined) {
		if (patch.status !== "suggested" && patch.status !== "approved") return "Unknown status.";
		out.status = patch.status;
		out.approved_at = patch.status === "approved" ? now : null;
	}
	if (Object.keys(out).length === 0) return "Nothing to change.";
	out.updated_at = now;
	return out;
}

export async function updateHelpFact(id: string, patch: HelpFactPatch, supabase: SupabaseClient = getServiceSupabase()): Promise<AdminHelpFact> {
	const update = factUpdate(patch, new Date().toISOString());
	if (typeof update === "string") throw new LearningError(update, 400);
	if (update.status === "approved") {
		// An approved fact must be able to match.
		const words =
			(update.match_words as string[] | undefined) ??
			((await supabase.from("help_facts").select("match_words").eq("id", id).maybeSingle()).data as { match_words?: string[] } | null)
				?.match_words ??
			[];
		if (words.length === 0) throw new LearningError("Add at least one match word before approving.", 400);
	}
	const { data, error } = await supabase.from("help_facts").update(update).eq("id", id).select(FACT_COLUMNS).maybeSingle();
	if (error) throw new Error(error.message);
	if (!data) throw new LearningError("That fact is gone.", 404);
	forgetApprovedHelpFacts();
	return toFact(data as Parameters<typeof toFact>[0]);
}

export async function deleteHelpFact(id: string, supabase: SupabaseClient = getServiceSupabase()): Promise<void> {
	const { error } = await supabase.from("help_facts").delete().eq("id", id);
	if (error) throw new Error(error.message);
	forgetApprovedHelpFacts();
}
