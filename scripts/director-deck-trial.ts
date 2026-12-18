/**
 * Send one slideshow request through the live Built In AI queue the way the
 * chat does: outline, slides, editor pass, slide_plan (commit false), the
 * reply the user would read, and the notes the next turn gets.
 *
 *   pnpm exec tsx scripts/director-deck-trial.ts <userId> <pipelineId> "<request>" ["<length answer>"]
 *
 * The draft's slide_plan args are written to DECK_DRAFT_OUT (default
 * /tmp/deck-draft.json) for scripts/director-deck-build.ts.
 */

import { writeFileSync } from "node:fs";
import { config } from "dotenv";

config({ path: ".env.local" });

async function main() {
	const [userId, pipelineId, request, lengthAnswer = "60 seconds"] = process.argv.slice(2);
	if (!userId || !pipelineId || !request) {
		throw new Error('usage: director-deck-trial.ts <userId> <pipelineId> "<request>" ["<length answer>"]');
	}
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const { getTool } = await import("../lib/mcp/registry");
	const { mediaFilesFromKit } = await import("../lib/ai-director/clip-sources");
	const {
		buildDeckPresentPrompt,
		DECK_LENGTH_QUESTION,
		DECK_PRESENT_SYSTEM,
		deckDraftNotes,
		deckLengthFromAnswer,
		deckTargetSeconds,
		writeSlideDeck,
	} = await import("../lib/ai-director/slide-deck");
	const { deckSlidePlanArgs } = await import("../lib/ai-director/director-runtime");

	const supabase = getServiceSupabase();
	const ctx = { userId, supabase };
	const started = Date.now();
	const elapsed = () => `${((Date.now() - started) / 1000).toFixed(0)}s`;

	const { data: pipeline } = await supabase
		.from("pipeline_configs")
		.select("name, generation_settings")
		.eq("id", pipelineId)
		.maybeSingle();
	const gen = (pipeline?.generation_settings ?? {}) as { selectedFiles?: unknown };
	const files = mediaFilesFromKit(gen.selectedFiles);
	console.log(`pipeline "${pipeline?.name}" with ${files.length} source file(s)`);

	let asks = 0;
	const complete = async (step: {
		prompt: string;
		systemPrompt: string;
		maxTokens: number;
		temperature: number;
	}): Promise<string> => {
		asks++;
		const { data: row, error } = await supabase
			.from("mcp_jobs")
			.insert({
				user_id: userId,
				tool: "director_ask",
				args: {
					prompt: step.prompt.slice(0, 12000),
					systemPrompt: step.systemPrompt.slice(0, 12000),
					maxTokens: step.maxTokens,
					temperature: step.temperature,
					thinking: false,
					__workerOnly: true,
				},
				status: "pending",
			})
			.select("id")
			.single();
		if (error || !row) throw new Error(error?.message ?? "insert failed");
		const deadline = Date.now() + 6 * 60_000;
		while (Date.now() < deadline) {
			await new Promise((r) => setTimeout(r, 1500));
			const { data: job } = await supabase
				.from("mcp_jobs")
				.select("status, result, error")
				.eq("id", row.id)
				.single();
			if (job?.status === "done") {
				return String((job.result as { text?: string } | null)?.text ?? "");
			}
			if (job?.status === "error") throw new Error(job.error ?? "director_ask failed");
		}
		throw new Error(`director_ask ${row.id} still queued after 6 minutes`);
	};

	let targetSeconds = deckTargetSeconds(request);
	if (!targetSeconds) {
		console.log(`\nDIRECTOR: ${DECK_LENGTH_QUESTION}\nUSER: ${lengthAnswer}`);
		targetSeconds = deckLengthFromAnswer(lengthAnswer);
	}
	console.log(`target length: ${targetSeconds}s\n`);

	const transcriptTool = getTool("source_get_transcript");
	const deck = await writeSlideDeck({
		request,
		targetSeconds,
		files,
		complete,
		loadTranscript: async (file) => {
			try {
				const out = (await transcriptTool?.handler(
					{
						provider: file.provider,
						fileId: file.fileId,
						...(file.sourceId ? { sourceId: file.sourceId } : {}),
						format: "words",
					},
					ctx as never,
				)) as { words?: Array<{ text: string; start: number; end: number }>; durationSec?: number };
				return { words: out?.words ?? [], durationSec: out?.durationSec };
			} catch {
				return null;
			}
		},
		onStatus: (text) => console.log(`[${elapsed()}] ${text}`),
	});

	console.log(`\n=== WRITTEN (${deck.written.length} slides, outline order) ===`);
	for (const slide of deck.written) {
		console.log(`${slide.id}. ${slide.title}\n   lines: ${slide.lines.join(" | ")}\n   spoken: ${slide.spoken}\n   visual: ${slide.visual}`);
	}

	const args = deckSlidePlanArgs(deck, pipelineId);
	const draftOut = process.env.DECK_DRAFT_OUT || "/tmp/deck-draft.json";
	writeFileSync(draftOut, JSON.stringify(args, null, 2));
	console.log(`\nbudget: ${JSON.stringify(deck.budget)}; estimated ${Math.round(deck.estimatedSeconds)}s; draft saved to ${draftOut}`);
	const plan = (await getTool("slide_plan")?.handler(args, ctx as never)) as {
		plan: string;
		pending: Array<{ reason: string }>;
	};
	console.log(`\n=== SLIDE PLAN "${deck.title}" (after the editor pass) ===\n${plan.plan}`);
	console.log(`\npending: ${plan.pending.map((p) => p.reason).join(" / ") || "none"}`);

	console.log(`\n[${elapsed()}] Asking for the chat reply…`);
	const reply = await complete({
		prompt: buildDeckPresentPrompt({
			request,
			title: deck.title,
			slides: deck.slides,
			brand: "BRAND: none. Ask about a logo (they can skip), then colors, then fonts, one question at a time. Do not list options.",
			targetSeconds,
		}),
		systemPrompt: DECK_PRESENT_SYSTEM,
		maxTokens: 400,
		temperature: 0.4,
	});
	console.log(`\n=== CHAT REPLY ===\n${reply.trim()}`);
	console.log(`\n=== NOTES FOR THE NEXT TURN ===\n${deckDraftNotes(deck.slides)}`);
	console.log(`\n${asks} questions to Built In AI in ${elapsed()}`);
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
