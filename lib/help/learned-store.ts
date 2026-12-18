/**
 * Server: the approved learned help facts (./learned.ts), for GET /api/help/facts
 * and the facts guest pages carry. Cached for a minute per server process.
 */

import { getServiceSupabase } from "@/lib/supabase/service";
import { type LearnedHelpFact, parseLearnedFacts } from "./learned";

const TTL_MS = 60_000;
let cache: { at: number; facts: LearnedHelpFact[] } | null = null;

/** Approved facts, newest approval first; empty when the table cannot be read. */
export async function approvedHelpFacts(): Promise<LearnedHelpFact[]> {
	if (cache && Date.now() - cache.at < TTL_MS) return cache.facts;
	try {
		const { data, error } = await getServiceSupabase()
			.from("help_facts")
			.select("id, question, answer, match_words")
			.eq("status", "approved")
			.order("approved_at", { ascending: false })
			.limit(500);
		if (error) throw new Error(error.message);
		const facts = parseLearnedFacts(
			((data ?? []) as Array<{ id: string; question: string; answer: string; match_words: string[] }>).map((r) => ({
				id: r.id,
				question: r.question,
				answer: r.answer,
				matchWords: r.match_words,
			})),
		);
		cache = { at: Date.now(), facts };
		return facts;
	} catch (err) {
		console.warn("[help] learned facts read failed:", err instanceof Error ? err.message : err);
		return cache?.facts ?? [];
	}
}

/** After the owner changes a fact: this process serves the new list at once. */
export function forgetApprovedHelpFacts(): void {
	cache = null;
}
