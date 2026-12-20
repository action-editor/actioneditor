/**
 * Who is talking in a file of this computer, found in this tab from the sound
 * alone, for the Claude artifact: the voice separator's turns are saved on the
 * file's record (local-sources.ts: speakers) and its preview shows them as
 * "Speaker 1", "Speaker 2" lines in the transcript (local-vision.ts:
 * localVisionSourceOf). Elsewhere a file of this computer gets no who-is-talking
 * pass (editor/use-source-vision.ts): the face models it matches voices to do
 * not fit in the artifact, and the website runs the whole pass on a vision box.
 */

import { getLocalFile, readLocalSource, setLocalSourceSpeakers } from "./local-sources";

const running = new Set<string>();

/** True while this tab is finding who talks in the file. */
export function isLocalSpeakersRunning(fileId: string): boolean {
	return running.has(fileId);
}

/** Find who talks in a file of this computer and save it on the file. A message when it could not. */
export async function findLocalSpeakers(
	fileId: string,
	opts: { onProgress?: (p: { progress: number; message: string }) => void; signal?: AbortSignal } = {},
): Promise<{ ok: boolean; voices?: number; message?: string }> {
	if (running.has(fileId)) return { ok: true };
	running.add(fileId);
	try {
		await setLocalSourceSpeakers(fileId, { status: "running", updatedAt: Date.now() });
		const file = await getLocalFile(fileId);
		if (!file) throw new Error("This file can no longer be read from this computer.");
		const { localSpeakersOf } = await import("./browser-speakers/client");
		const out = await localSpeakersOf(file, opts.onProgress ?? (() => {}), opts.signal);
		await setLocalSourceSpeakers(fileId, { status: "done", updatedAt: Date.now(), turns: out.turns, voices: out.voices });
		return { ok: true, voices: out.voices };
	} catch (e) {
		const message = e instanceof Error ? e.message : String(e);
		// "No sound" is an answer, not a failure: nobody talks.
		const silent = /no sound to separate/.test(message);
		const kept = (await readLocalSource(fileId).catch(() => null)) !== null;
		if (kept)
			await setLocalSourceSpeakers(
				fileId,
				silent ? { status: "done", updatedAt: Date.now(), turns: [], voices: 0 } : { status: "failed", updatedAt: Date.now(), error: message.slice(0, 300) },
			).catch(() => {});
		return silent ? { ok: true, voices: 0 } : { ok: false, message };
	} finally {
		running.delete(fileId);
	}
}
