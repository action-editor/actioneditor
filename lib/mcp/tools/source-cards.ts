/**
 * lib/mcp/tools/source-cards.ts — `source_cards`: find moments in the files a
 * person reaches as numbered cards, open one, read the evidence in a
 * stretch, and cut picked cards into a cut list. The work is in
 * lib/mcp/source-cards.ts, loaded on the first call.
 */

import type { ToolDef } from "../types";

export const sourceCardsTools: ToolDef[] = [
	{
		name: "source_cards",
		description:
			'Find moments in your videos as numbered cards, then cut. op find: cards matching words (as:"clips" adds ready-made clips A, B…) and an `answer` string. open: one card, its links and evidence. evidence: what is stored in a card\'s stretch. cut: card numbers and clip letters picked from that answer → a cut list (clip spans); a pick it did not show is left out and named. Files not current in the store are named, not searched.',
		runtime: "server",
		inputSchema: {
			type: "object",
			properties: {
				op: { type: "string", enum: ["find", "open", "evidence", "cut"], description: "find first; open, evidence and cut take its answer." },
				words: { type: "string", description: "find: what to look for, in plain words." },
				about: { type: "array", items: { type: "string" }, description: 'find: only cards filed under these, as "person: name" or "topic: words".' },
				as: { type: "string", enum: ["cards", "clips"] },
				count: { type: "number", description: "find: cards to return (default 8, at most 20)." },
				provider: { type: "string", description: "With fileId: one file only." },
				fileId: { type: "string" },
				pipelineId: { type: "string", description: "find: only this pipeline's files." },
				answer: { type: "string", description: "open, evidence, cut: the answer string find returned." },
				pick: { type: "string", description: "open, evidence: one card number from that answer." },
				picks: { type: "array", items: { type: "string" }, description: "cut: card numbers and clip letters from that answer, in play order." },
				order: { type: "string", enum: ["given", "time"], description: "cut: time plays each file in time order." },
				maxSec: { type: "number", description: "cut: the longest the cut may run." },
				id: { type: "string", description: "open: a card id, with provider and fileId, instead of answer and pick." },
				fromSec: { type: "number", description: "evidence: a stretch of the file, with toSec, instead of answer and pick." },
				toSec: { type: "number" },
			},
			required: ["op"],
		},
		outputSchema: {
			type: "object",
			properties: {
				op: { type: "string" },
				text: { type: "string", description: "The answer as a model reads it." },
				answer: { type: ["string", "null"] },
				complete: { type: "boolean" },
				notSearched: { type: "array", items: { type: "string" } },
			},
			required: ["op", "text"],
		},
		async handler(args, ctx) {
			const { runSourceCards } = await import("../source-cards");
			return runSourceCards(ctx.supabase, ctx.userId, args);
		},
	},
];
