/**
 * Narration and translation on the person's own Hugging Face Space:
 * the editor's
 * own tools, run in the Space's editor tab as node-link jobs, straight from
 * this browser. No server of ours sees the text or the sound.
 *
 * - Translation: the guest editor's `translate` (text in, text out).
 * - Narration: `editor_add_voiceover` on a scratch project there (no captions),
 *   then `editor_export_audio` for the sound, which comes back as a file.
 *
 * The caller walks the person's order (`workPlan`) and moves to the next place
 * when one of these throws.
 */

import { type LinkedSpace, noteSpaceJobTime, spaceClient, wakeSpace } from "@/lib/node-link/browser-spaces";
import { MemoryBlobStore } from "@/lib/node-link/stores";
import { runSpaceJob, spaceToolValue } from "./space-render";

export interface PeerWorkStatus {
	(message: string): void;
}

function spaceLabel(space: LinkedSpace): string {
	return space.name || "your Space";
}

/** The text in `target`, translated on the Space. */
export async function translateOnSpace(opts: {
	space: LinkedSpace;
	text: string;
	target: string;
	source?: string;
	signal?: AbortSignal;
	onStatus?: PeerWorkStatus;
}): Promise<string> {
	const { space, signal } = opts;
	const label = spaceLabel(space);
	const started = Date.now();
	opts.onStatus?.(`Waking ${label}…`);
	await wakeSpace(space, { signal, onWaiting: (why) => opts.onStatus?.(`${label}: ${why}`) });
	const client = await spaceClient(space);
	opts.onStatus?.(`${label} · Translating (the model loads the first time)…`);
	const done = await runSpaceJob(
		client,
		"translate",
		{ text: opts.text, target: opts.target, ...(opts.source ? { source: opts.source } : {}) },
		(v) => {
			if (v.message) opts.onStatus?.(`${label} · ${v.message}`);
		},
		signal,
	);
	const text = spaceToolValue(done).text;
	if (typeof text !== "string" || !text.trim()) throw new Error(`${label} sent no translation back.`);
	noteSpaceJobTime(space.url, "translation", Date.now() - started);
	return text;
}

/** The script spoken on the Space (a Kokoro voice), as an MP3 and its length. */
export async function narrateOnSpace(opts: {
	space: LinkedSpace;
	script: string;
	voiceId: string;
	speed?: number;
	signal?: AbortSignal;
	onStatus?: PeerWorkStatus;
}): Promise<{ blob: Blob; duration: number }> {
	const { space, signal } = opts;
	const label = spaceLabel(space);
	const started = Date.now();
	opts.onStatus?.(`Waking ${label}…`);
	await wakeSpace(space, { signal, onWaiting: (why) => opts.onStatus?.(`${label}: ${why}`) });
	const client = await spaceClient(space);
	const quiet = () => {};
	await runSpaceJob(client, "editor_begin", { name: "Narration", ratio: "16:9", resolution: "720p" }, quiet, signal);
	opts.onStatus?.(`${label} · Speaking the script (the voice loads the first time)…`);
	const spoken = await runSpaceJob(
		client,
		"editor_add_voiceover",
		{ script: opts.script, voiceId: opts.voiceId, ...(opts.speed ? { speed: opts.speed } : {}), captions: false },
		(v) => {
			if (v.message) opts.onStatus?.(`${label} · ${v.message}`);
		},
		signal,
	);
	const durationSec = Number(spaceToolValue(spoken).durationSec);
	opts.onStatus?.(`${label} · Exporting the sound…`);
	const exported = await runSpaceJob(client, "editor_export_audio", { format: "mp3" }, quiet, signal);
	const out = exported.result?.outputs?.find((o) => (o.mime ?? "").startsWith("audio/")) ?? exported.result?.outputs?.[0];
	if (!out) throw new Error(`${label} finished but sent no sound back.`);
	opts.onStatus?.(`Bringing the sound back from ${label}…`);
	const store = new MemoryBlobStore();
	await client.pullBlob(out.sha256, out.size, store, { signal });
	const bytes = await store.read(out.sha256, 0, out.size);
	noteSpaceJobTime(space.url, "narration", Date.now() - started);
	return { blob: new Blob([bytes as BlobPart], { type: out.mime || "audio/mpeg" }), duration: Number.isFinite(durationSec) && durationSec > 0 ? durationSec : 0 };
}
