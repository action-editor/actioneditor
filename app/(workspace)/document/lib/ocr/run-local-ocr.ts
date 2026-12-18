/**
 * In-browser OCR via tesseract.js (Apache-2.0).
 * Runs in the tab / its workers — images are never uploaded.
 *
 * The `tesseract` family of the browser AI manager: the ledger counts the
 * worker, and one copy per browser (lib/browser-ai/shared-models/) runs every
 * page on the tab that holds the language's model. The page goes there as a
 * Blob (by reference) and its lines come back, a few KB.
 */
import { createWorker, type Worker } from "tesseract.js";
import { newId } from "../model/ids";
import type { TextElement } from "../model/types";

export type LocalOcrProgress = {
	status: string;
	progress: number;
};

let sharedWorker: Worker | null = null;
let sharedWorkerLang: string | null = null;
/** Whoever is waiting on the worker now: its load, or the page it reads. */
let progressTo: ((p: LocalOcrProgress) => void) | null = null;

async function getWorker(
	lang: string,
	onProgress?: (p: LocalOcrProgress) => void,
): Promise<Worker> {
	if (sharedWorker && sharedWorkerLang === lang) return sharedWorker;
	if (sharedWorker) {
		await sharedWorker.terminate();
		sharedWorker = null;
		sharedWorkerLang = null;
	}

	if (onProgress) progressTo = onProgress;
	const worker = await createWorker(lang, 1, {
		logger: (m) => {
			if (typeof m.progress === "number") {
				progressTo?.({
					status: String(m.status ?? "recognizing"),
					progress: m.progress,
				});
			}
		},
	});
	sharedWorker = worker;
	sharedWorkerLang = lang;
	return worker;
}

export async function terminateLocalOcrWorker(): Promise<void> {
	if (!sharedWorker) return;
	await sharedWorker.terminate();
	sharedWorker = null;
	sharedWorkerLang = null;
	// Unloaded by a caller rather than the manager: the ledger and the lock follow.
	const { noteUnloaded } = await import("@/lib/browser-ai/model-manager");
	noteUnloaded("tesseract");
}

/** One recognized line: its text and box in the image's pixels. */
type OcrLine = { text: string; bbox: { x0: number; y0: number; x1: number; y1: number } };
type OcrRead = { text: string; lines: OcrLine[] };

let managed: Promise<void> | null = null;

/**
 * Register the family and start the manager in this tab (idempotent): the
 * document pages have no BrowserAiBoot, and sharing needs the manager's
 * presence lock and inbox.
 */
function underManager(): Promise<void> {
	if (managed) return managed;
	managed = (async () => {
		const [manager, { registerSharedTask }] = await Promise.all([
			import("@/lib/browser-ai/model-manager"),
			import("@/lib/browser-ai/shared-models/host"),
		]);
		if (!manager.hasFamily("tesseract")) {
			manager.registerFamily({
				family: "tesseract",
				singleVariant: true,
				load: async (variant, { onProgress }) => {
					await getWorker(variant ?? "eng", (p) => onProgress({ message: p.status, pct: p.progress }));
				},
				unload: async () => {
					await terminateLocalOcrWorker();
				},
				isLoaded: (variant) => !!sharedWorker && sharedWorkerLang === (variant ?? "eng"),
				// One copy per browser: every page goes through runShared below.
				share: {},
			});
		}
		// The holder's half: another tab's page, read with this tab's worker.
		registerSharedTask("tesseract", "recognize", (payload, ctx) => {
			const p = payload as { image: Blob | string; lang: string };
			return recognizeHere(p.image, p.lang, (prog) => ctx.progress(prog));
		});
		manager.startBrowserAiManager();
		await manager.sharedHostReady();
	})();
	return managed;
}

/** Read one page in this tab under a lease (loading the language's model here when no tab has it). */
async function recognizeHere(
	image: Blob | string,
	lang: string,
	onProgress?: (p: LocalOcrProgress) => void,
): Promise<OcrRead> {
	const { acquire } = await import("@/lib/browser-ai/model-manager");
	const lease = await acquire("tesseract", {
		variant: lang,
		reason: "OCR",
		priority: "interactive",
		sharedLocalOnly: true,
		onProgress: (p) => onProgress?.({ status: p.message ?? "loading", progress: p.pct ?? 0 }),
	});
	try {
		const worker = await getWorker(lang, onProgress);
		progressTo = onProgress ?? null;
		// tesseract.js 5+ returns only the text unless the blocks are asked for, and the lines come from them.
		const result = await worker.recognize(image, {}, { blocks: true });
		const lines: OcrLine[] = [];
		for (const block of result.data.blocks ?? []) {
			for (const paragraph of block.paragraphs ?? []) {
				for (const line of paragraph.lines ?? []) {
					if (!line.bbox) continue;
					const { x0, y0, x1, y1 } = line.bbox;
					lines.push({ text: line.text ?? "", bbox: { x0, y0, x1, y1 } });
				}
			}
		}
		return { text: result.data.text ?? "", lines };
	} finally {
		progressTo = null;
		lease.release();
	}
}

/**
 * What another tab can open: a Blob, or a URL that is not this tab's own
 * (blob:) URL. An image element is read by its address, as tesseract.js reads
 * it; a canvas becomes a PNG.
 */
async function portable(image: LocalOcrImage): Promise<Blob | string> {
	if (image instanceof Blob) return image;
	if (typeof image === "string") {
		return image.startsWith("blob:") ? await (await fetch(image)).blob() : image;
	}
	if (image instanceof HTMLImageElement) return portable(image.currentSrc || image.src);
	const blob = await new Promise<Blob | null>((resolve) => image.toBlob(resolve, "image/png"));
	if (!blob) throw new Error("The page image could not be read");
	return blob;
}

export type LocalOcrImage =
	| HTMLCanvasElement
	| HTMLImageElement
	| Blob
	| File
	| string;

export type LocalOcrResult = {
	fullText: string;
	elements: TextElement[];
};

/**
 * OCR an image/canvas/blob in the browser and map line boxes into text elements.
 */
export async function runLocalOcr(options: {
	image: LocalOcrImage;
	pageId: string;
	lang?: string;
	/** Offset applied to OCR boxes (e.g. region crop origin). */
	offsetX?: number;
	offsetY?: number;
	onProgress?: (p: LocalOcrProgress) => void;
}): Promise<LocalOcrResult> {
	if (typeof window === "undefined") {
		throw new Error("runLocalOcr must run in the browser");
	}

	const lang = options.lang ?? "eng";
	await underManager();
	const image = await portable(options.image);
	const { runShared } = await import("@/lib/browser-ai/shared-models/run");
	const result = await runShared<OcrRead>({
		family: "tesseract",
		variant: lang,
		task: "recognize",
		payload: { image, lang },
		local: () => recognizeHere(image, lang, options.onProgress),
		priority: "interactive",
		reason: "OCR",
		onProgress: (p) => options.onProgress?.(p as LocalOcrProgress),
	});
	const offsetX = options.offsetX ?? 0;
	const offsetY = options.offsetY ?? 0;

	const elements: TextElement[] = [];
	for (const line of result.lines) {
		const text = (line.text ?? "").trim();
		if (!text) continue;
		const bbox = line.bbox;
		const width = Math.max(8, bbox.x1 - bbox.x0);
		const height = Math.max(8, bbox.y1 - bbox.y0);
		elements.push({
			id: newId("el"),
			type: "text",
			pageId: options.pageId,
			x: offsetX + bbox.x0,
			y: offsetY + bbox.y0,
			width,
			height,
			rotation: 0,
			flow: "locked",
			text,
			fontFamily: "Helvetica, Arial, sans-serif",
			fontSize: Math.max(10, height * 0.8),
			fontWeight: "normal",
			fontStyle: "normal",
			underline: false,
			fill: "#111827",
			lineHeight: 1.15,
			textAlign: "left",
		});
	}

	return {
		fullText: result.text,
		elements,
	};
}
