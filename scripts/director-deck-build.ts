/**
 * Build a drafted slideshow the way the director does after the user agrees:
 * generate each AI picture and AI shot on the GPU box, fill the draft, build
 * it with slide_plan (commit true) into a new template group, queue
 * generate_run, then queue_qc_render on the review item when it lands.
 *
 *   pnpm exec tsx scripts/director-deck-build.ts <userId> <pipelineId> [draft.json] [voiceId]
 */

import { readFileSync, writeFileSync } from "node:fs";
import { config } from "dotenv";

config({ path: ".env.local" });

type Row = Record<string, unknown>;

async function main() {
	const [userId, pipelineId, draftPath = "/tmp/deck-draft.json", voiceId = "af_heart"] =
		process.argv.slice(2);
	if (!userId || !pipelineId) {
		throw new Error("usage: director-deck-build.ts <userId> <pipelineId> [draft.json] [voiceId]");
	}
	const { getServiceSupabase } = await import("../lib/supabase/service");
	const { getTool } = await import("../lib/mcp/registry");
	const { dispatchBrowserJob } = await import("../lib/mcp/relay");
	const { AI_VIDEO_SECONDS } = await import("../lib/template/components/slide-plan");

	const supabase = getServiceSupabase();
	const ctx = { userId, supabase };
	const started = Date.now();
	const log = (text: string) =>
		console.log(`[${((Date.now() - started) / 1000).toFixed(0)}s] ${text}`);
	const draft = JSON.parse(readFileSync(draftPath, "utf8")) as Row;
	const slides = (draft.slides as Row[]).map((slide) => ({ ...slide }));

	const jobIdOf = (out: unknown): string => {
		const rec = (out ?? {}) as Row;
		const id = rec.jobId ?? rec.job_id;
		if (typeof id !== "string" || !id) throw new Error(`no job id: ${JSON.stringify(out).slice(0, 300)}`);
		return id;
	};
	const waitFor = async (jobId: string, label: string, minutes: number): Promise<Row> => {
		const deadline = Date.now() + minutes * 60_000;
		let last = "";
		while (Date.now() < deadline) {
			const { data } = await supabase
				.from("mcp_jobs")
				.select("status, result, error, claimed_by, progress")
				.eq("id", jobId)
				.single();
			const state = `${data?.status}${data?.claimed_by ? ` on ${data.claimed_by}` : ""}`;
			if (state !== last) {
				log(`${label}: ${state}`);
				last = state;
			}
			if (data?.status === "done") return (data.result ?? {}) as Row;
			if (data?.status === "error") throw new Error(`${label} failed: ${data.error}`);
			await new Promise((r) => setTimeout(r, 5000));
		}
		throw new Error(`${label} still ${last} after ${minutes} minutes (job ${jobId})`);
	};

	// 1. Every AI picture and AI shot, queued together; the GPU box takes them in turn.
	const work: Array<{ index: number; kind: "image" | "video"; jobId: string }> = [];
	for (const [index, slide] of slides.entries()) {
		if (slide.imageFrom === "ai" && !slide.mediaUrl && slide.imagePrompt) {
			const out = await dispatchBrowserJob({
				userId,
				tool: "editor_generate_image",
				handoff: true,
				claimTimeoutMs: 2_000,
				args: {
					prompt: String(slide.imagePrompt),
					provider: "comfy",
					shape: slide.format === "full_image" ? "portrait" : "square",
					count: 1,
					requireFace: false,
					pipelineId,
					__workerOnly: true,
				},
			});
			work.push({ index, kind: "image", jobId: jobIdOf(out) });
		}
		if (slide.videoFrom === "ai" && !slide.videoUrl && slide.videoPrompt) {
			const out = await dispatchBrowserJob({
				userId,
				tool: "editor_animate_scene",
				handoff: true,
				claimTimeoutMs: 2_000,
				args: {
					backend: "t2v",
					motionPrompt: String(slide.videoPrompt),
					ratio: "9:16",
					durationSec: AI_VIDEO_SECONDS,
					bed: "none",
					pipelineId,
					__workerOnly: true,
				},
			});
			work.push({ index, kind: "video", jobId: jobIdOf(out) });
		}
	}
	log(`queued ${work.length} generation job(s): ${work.map((w) => `${w.kind} for slide ${w.index + 1}`).join(", ")}`);
	for (const item of work) {
		const result = await waitFor(item.jobId, `${item.kind} for slide ${item.index + 1}`, 40);
		const url = String(result.url ?? "");
		if (!url) throw new Error(`${item.kind} for slide ${item.index + 1} returned no url`);
		if (item.kind === "image") slides[item.index].mediaUrl = url;
		else slides[item.index].videoUrl = url;
		log(`  ${url}`);
	}
	writeFileSync(draftPath.replace(/\.json$/, ".filled.json"), JSON.stringify({ ...draft, slides }, null, 2));

	// 2. A new group, so the pipeline's existing groups are not overwritten.
	const { data: before } = await supabase
		.from("pipeline_configs")
		.select("generation_settings")
		.eq("id", pipelineId)
		.single();
	const selectedBefore = ((before?.generation_settings as Row)?.bulkGenerate as Row | undefined)
		?.selectedGroupId as string | undefined;
	// DECK_GROUP_ID rebuilds an earlier test group; its templates are cleared first.
	const reuse = process.env.DECK_GROUP_ID?.trim();
	const made = (await getTool("pipeline_set_template_group")?.handler(
		reuse
			? { pipelineId, groupId: reuse, templatesByRatio: {} }
			: { pipelineId, name: `${String(draft.name ?? "Slideshow")} (director test)`, kind: "video" },
		ctx as never,
	)) as { group: { id: string; templatesByRatio?: Record<string, string> } };
	const groupId = made.group.id;
	log(`${reuse ? "cleared" : "new"} template group ${groupId} ${JSON.stringify(made.group.templatesByRatio ?? {})}`);

	// 3. Build. The voice is the one the user would have picked.
	const built = (await getTool("slide_plan")?.handler(
		{ ...draft, slides, commit: true, pipelineId, groupId, ratios: ["9:16"], voiceId },
		ctx as never,
	)) as Row;
	log(`slide_plan committed=${built.committed} templates=${JSON.stringify(built.templatesByRatio ?? {})} pending=${JSON.stringify(built.pending ?? [])}`);
	if (built.committed !== true) throw new Error("slide_plan did not build");
	if (selectedBefore) {
		await getTool("pipeline_select_template_group")?.handler(
			{ pipelineId, groupId: selectedBefore },
			ctx as never,
		);
		log(`selected group restored to ${selectedBefore}`);
	}

	// 4. Render one video for the group.
	const run = await dispatchBrowserJob({
		userId,
		tool: "generate_run",
		handoff: true,
		claimTimeoutMs: 20_000,
		args: { pipelineId, groupId, mode: "one", fromRow: 1, narrateSlides: true, voiceId },
	});
	const runId = jobIdOf(run);
	log(`generate_run queued as ${runId}`);
	const rendered = await waitFor(runId, "generate_run", 30);
	log(`generate_run result: ${JSON.stringify(rendered).slice(0, 600)}`);

	// 5. QC each review item the run made.
	const videos = (Array.isArray(rendered.videos) ? rendered.videos : []) as Row[];
	const items = videos
		.map((video) => video.queueItemId)
		.filter((id): id is string => typeof id === "string" && id.length > 0);
	for (const queueItemId of items) {
		// The tool handler adds the rendered video's URL before it queues the check.
		const qc = await getTool("queue_qc_render")?.handler({ pipelineId, queueItemId }, ctx as never);
		const verdict = await waitFor(jobIdOf(qc), `QC ${queueItemId}`, 20);
		log(`QC ${queueItemId}: ${JSON.stringify(verdict).slice(0, 600)}`);
	}
	log("done");
}

main().catch((err) => {
	console.error(err instanceof Error ? err.message : err);
	process.exit(1);
});
