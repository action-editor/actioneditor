/**
 * A worker that downloads the plan's models one after another while another one
 * is being tested. It writes to the same cache, under the same lock, as the
 * app's own model worker (public/wllama/llm-worker.js), so a model it has
 * fetched loads as if a person had used it before.
 */

export interface Wanted {
	id: string;
	url: string;
	sizeGb: number;
}

/** What it tells the page about one model. */
export interface FetchNews {
	id: string;
	loaded?: number;
	total?: number;
	done?: boolean;
	error?: string;
	/** Not started: this much disk is free, in GB, and that is too little. */
	noRoom?: number;
}

interface CachedModel {
	url: string;
	remove(): Promise<void>;
}

interface Manager {
	getModels(): Promise<CachedModel[]>;
	downloadModel(source: { url: string }, opts: { progressCallback: (p: { loaded: number; total: number }) => void }): Promise<unknown>;
}

// The runtime reads `document` while it sets up, which a worker does not have.
const scope = self as unknown as { document?: unknown; postMessage: (news: FetchNews) => void; onmessage: ((event: MessageEvent<{ fetch?: Wanted[]; drop?: string }>) => void) | null };
if (typeof document === "undefined") scope.document = { baseURI: self.location.href, currentScript: null };

const RUNTIME = "/wllama/wllama.esm.js";

/** Disk left over after a download: a large model also makes the system swap memory out to it. */
const SPARE_GB = 8;

const manager = import(RUNTIME).then(({ ModelManager, LoggerWithoutDebug }) => new ModelManager({ logger: LoggerWithoutDebug }) as Manager);

let queue: Wanted[] = [];
let busy = false;

/** Report the models this browser holds, and take them off the list. */
async function reportHeld(): Promise<void> {
	const held = new Set((await (await manager).getModels()).map((m) => m.url));
	for (const { id, url } of queue) if (held.has(url)) scope.postMessage({ id, done: true });
	queue = queue.filter((m) => !held.has(m.url));
}

async function work(): Promise<void> {
	if (busy) return;
	busy = true;
	try {
		for (;;) {
			await reportHeld();
			const next = queue[0];
			if (!next) return;
			const { freeGb } = (await (await fetch("/room")).json()) as { freeGb: number };
			if (freeGb < next.sizeGb + SPARE_GB) {
				scope.postMessage({ id: next.id, noRoom: freeGb });
				await new Promise((resolve) => setTimeout(resolve, 15_000));
				continue;
			}
			try {
				const { id, url } = next;
				await navigator.locks.request(`wllama-model:${url}`, async () => (await manager).downloadModel({ url }, { progressCallback: ({ loaded, total }) => scope.postMessage({ id, loaded, total }) }));
			} catch (err) {
				scope.postMessage({ id: next.id, error: String((err as Error)?.message ?? err) });
				queue = queue.filter((m) => m.url !== next.url);
			}
		}
	} finally {
		busy = false;
	}
}

scope.onmessage = async ({ data }) => {
	if (data.drop) {
		const model = (await (await manager).getModels()).find((m) => m.url === data.drop);
		await model?.remove();
	}
	if (data.fetch) {
		queue = data.fetch;
		await work();
	}
};
