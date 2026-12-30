/**
 * lib/llm/backends/load-stall.ts — a model load that stops, said in words.
 *
 * A GGUF model is a download of one to several gigabytes into the browser's
 * storage, made inside a worker. When the disk fills up part-way the write
 * neither finishes nor reports: the load sat on "loading" with no message
 * (seen on a Mac with 5 GB free and the 2.8 GB picture model). The backend
 * watches the progress it is sent and ends a load that has not moved for
 * LOAD_STALL_MS, with a reason a person can act on.
 *
 * Pure: no DOM, no worker.
 */

/** No progress for this long ends the load. Reading 3 GB into memory after the download takes well under this. */
export const LOAD_STALL_MS = 180_000;

/** The browser's own words for "no room": a quota error, or the disk itself. */
const NO_ROOM = /quota|no space|enospc|disk full|not enough (storage|space)|storage.*(full|exceeded)/i;

export function isNoRoomError(message: string | null | undefined): boolean {
	return NO_ROOM.test(String(message ?? ""));
}

function named(label: string | null | undefined, sizeLabel: string | null | undefined): string {
	const name = label?.trim() || "The model";
	const size = sizeLabel?.trim();
	return size ? `${name} (${size})` : name;
}

/** A load that stopped moving: the disk or the connection, and what to do. */
export function loadStallMessage(label?: string | null, sizeLabel?: string | null): string {
	return `${named(label, sizeLabel)} stopped downloading: no progress for ${Math.round(LOAD_STALL_MS / 60_000)} minutes. The disk may be full or the connection dropped. Free some space and try again.`;
}

/** What the engine (public/wllama/wllama.esm.js) and llm-worker.js say of an address that did not give the model. */
const NOT_THE_MODEL = /^model download: (?:HTTP (\d+)|(not a model file)|cut off at \d+ of \d+) from (\S+)$/;

/** Such a download, with what to do next. The model picker shows the first 160 characters. */
function describeRefusedDownload(message: string, label: string | null | undefined): string | null {
	const [, status, otherFile, host] = NOT_THE_MODEL.exec(message) ?? [];
	if (!host) return null;
	const start = `${named(label, null)} was not downloaded: `;
	if (otherFile) return `${start}${host} sent something else, not the model. If this network asks you to sign in, do that and try again.`;
	if (!status) return `${start}the connection to ${host} ended too early. Try again.`;
	const code = Number(status);
	if (code === 408 || code === 429 || code >= 500) return `${start}${host} cannot send it right now (error ${status}). Try again in a few minutes.`;
	if (code === 404 || code === 410) return `${start}${host} no longer has the file (error ${status}). Choose another model.`;
	return `${start}${host} refused to send it (error ${status}). Choose another model.`;
}

/** The worker's error, with a refused download and a no-room failure put plainly; anything else unchanged. */
export function describeLoadError(message: string, label?: string | null, sizeLabel?: string | null): string {
	const refused = describeRefusedDownload(message, label);
	if (refused) return refused;
	if (!isNoRoomError(message)) return message;
	return `${named(label, sizeLabel)} could not be saved: this device is out of storage. Free some space and try again.`;
}

/** The worker sends download progress up to here; what follows is the read into memory, which reports nothing. */
const DOWNLOAD_DONE = 0.94;

/**
 * Tracks progress lines; `stalled(now)` is true once nothing has changed for
 * `stallMs` while the download is still under way. A finished download is
 * never stalled: reading the weights into memory is silent, and slow on a
 * slow machine.
 */
export function createStallWatch(now: number, stallMs = LOAD_STALL_MS) {
	let last = "";
	let lastPct = 0;
	let changedAt = now;
	return {
		progress(pct: unknown, message: unknown, at: number): void {
			if (typeof pct === "number" && Number.isFinite(pct)) lastPct = pct;
			const key = `${typeof pct === "number" ? pct.toFixed(4) : ""}|${typeof message === "string" ? message : ""}`;
			if (key === last) return;
			last = key;
			changedAt = at;
		},
		stalled(at: number): boolean {
			return lastPct < DOWNLOAD_DONE && at - changedAt >= stallMs;
		},
		/** The files are here: what follows is watched by createAnswerWatch (answer-stall.ts). */
		downloaded(): boolean {
			return lastPct >= DOWNLOAD_DONE;
		},
	};
}
