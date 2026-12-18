/**
 * Run one source vision job on this CPU studio.
 * Index, segment embed, text search and card meaning vectors. No GPU teardown.
 */

import { runEmbedCards } from "../ai-image-video/src/embed-cards.mjs";
import { runSegmentIndex, runSegmentQuery } from "../ai-image-video/src/segment-embed.mjs";
import { runVisionIndex } from "../ai-image-video/src/vision-index.mjs";

async function patch(app, token, instanceId, body) {
	await fetch(`${app}/api/worker/jobs?instanceId=${encodeURIComponent(instanceId)}`, {
		method: "PATCH",
		headers: {
			"Content-Type": "application/json",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ ...body, instance_id: instanceId }),
	});
}

export async function runSourceVision(opts) {
	const { app, token, instanceId, job } = opts;
	const jobId = job.jobId || job.id;
	const tool = job.tool || "";
	if (!app || !token || !jobId) return;
	await patch(app, token, instanceId, { jobId, status: "running" });
	try {
		const args = job.args ?? {};
		let result;
		if (tool === "source_index_vision") {
			let lastKey = "";
			result = await runVisionIndex(
				args,
				(blob) => {
					const key = `${blob?.progress ?? ""}|${blob?.message ?? ""}|${blob?.value ?? ""}`;
					if (!blob || key === lastKey) return;
					lastKey = key;
					return patch(app, token, instanceId, {
						jobId,
						status: "running",
						progress: blob,
					});
				},
				async (chunk) => {
					const res = await fetch(
						`${app}/api/worker/jobs?instanceId=${encodeURIComponent(instanceId)}`,
						{
							method: "PATCH",
							headers: {
								"Content-Type": "application/json",
								Authorization: `Bearer ${token}`,
							},
							body: JSON.stringify({
								jobId,
								instance_id: instanceId,
								status: "running",
								visionChunk: chunk,
							}),
						},
					);
					const body = await res.json().catch(() => ({}));
					return body?.saved === true;
				},
			);
		}
		else if (tool === "source_index_segments") result = await runSegmentIndex(args);
		else if (tool === "source_search_vision") result = await runSegmentQuery(args);
		else if (tool === "source_embed_cards") result = await runEmbedCards(args);
		else throw new Error(`not an index job: ${tool}`);
		await patch(app, token, instanceId, { jobId, status: "done", result });
	} catch (err) {
		await patch(app, token, instanceId, {
			jobId,
			status: "error",
			error: err?.message ?? String(err),
		});
	}
}
