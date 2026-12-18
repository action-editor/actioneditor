/**
 * Browser translation: a Kokoro language pair through opus-mt or M2M100 in a
 * worker, counted by the model manager as the `translate` family.
 *
 * `translateInTab` is what the relay's `translate` handler calls: it plans the
 * pair (lib/browser-ai/translate-models.ts), holds a lease on the family while
 * the chunks run, and joins the result in the script's shape. The family
 * adapter (lib/browser-ai/families/translate.ts) uses the load/unload pair.
 */

import type { DownloadMode } from "@/lib/browser-ai/download-consent";
import type { LoadProgress } from "@/lib/browser-ai/model-manager";
import { registerSharedTask } from "@/lib/browser-ai/shared-models/host";
import {
	joinTranslated,
	planForVariant,
	planTranslation,
	translationRoute,
	splitForTranslation,
	type TranslatePlan,
} from "@/lib/browser-ai/translate-models";
import type { TranslateWorkerRequest, TranslateWorkerResponse } from "./translate.worker";

/** `Omit` on a union keeps only the shared keys; distribute it so each request shape survives. */
type WithoutId<T> = T extends { id: string } ? Omit<T, "id"> : never;

let worker: Worker | null = null;
let loadedVariant: string | null = null;
let nextId = 1;
const pending = new Map<
	string,
	{ resolve: (v: TranslateWorkerResponse) => void; reject: (e: Error) => void; onProgress?: (p: LoadProgress) => void }
>();

function getWorker(): Worker {
	if (!worker) {
		worker = new Worker(new URL("./translate.worker.ts", import.meta.url), { type: "module" });
		worker.addEventListener("message", (ev: MessageEvent<TranslateWorkerResponse>) => {
			const m = ev.data;
			const p = pending.get(m.id);
			if (!p) return;
			if (m.type === "progress") {
				p.onProgress?.({
					loaded: m.loaded,
					total: m.total,
					message: m.status === "translating" ? `Translating ${m.loaded}/${m.total}` : m.file ? `Downloading ${m.file}` : m.status,
				});
				return;
			}
			pending.delete(m.id);
			if (m.type === "error") p.reject(new Error(m.message));
			else p.resolve(m);
		});
		worker.addEventListener("error", (e) => {
			const err = new Error(e.message || "The translation worker crashed");
			for (const [, p] of pending) p.reject(err);
			pending.clear();
			worker = null;
			loadedVariant = null;
		});
	}
	return worker;
}

function request(
	msg: WithoutId<TranslateWorkerRequest>,
	opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal } = {},
): Promise<TranslateWorkerResponse> {
	const id = `t${nextId++}`;
	return new Promise((resolve, reject) => {
		pending.set(id, { resolve, reject, onProgress: opts.onProgress });
		opts.signal?.addEventListener(
			"abort",
			() => {
				if (!pending.delete(id)) return;
				reject(new Error("Stopped"));
				// The worker stops the batch before its next chunk instead of finishing it.
				worker?.postMessage({ type: "cancel", id } satisfies TranslateWorkerRequest);
			},
			{ once: true },
		);
		getWorker().postMessage({ ...msg, id } as TranslateWorkerRequest);
	});
}

/** Download (once) and load one pair's model. Per-file bytes reach the ledger through `onProgress`. */
export async function loadTranslateModel(
	variant: string,
	opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal } = {},
): Promise<void> {
	const files = new Map<string, { loaded: number; total: number }>();
	await request(
		{ type: "load", model: planForVariant(variant).model },
		{
			signal: opts.signal,
			onProgress: (p) => {
				// Sum per-file progress into one byte count, as the speech family does.
				const key = p.message ?? "model";
				const cur = files.get(key) ?? { loaded: 0, total: 0 };
				if (typeof p.total === "number" && p.total > 0) cur.total = p.total;
				if (typeof p.loaded === "number") cur.loaded = p.loaded;
				files.set(key, cur);
				let loaded = 0;
				let total = 0;
				for (const f of files.values()) {
					loaded += f.loaded;
					total += f.total;
				}
				opts.onProgress?.({ loaded, total: total > 0 ? total : undefined, message: p.message });
			},
		},
	);
	loadedVariant = variant;
}

export async function unloadTranslate(): Promise<void> {
	if (!worker) return;
	try {
		await request({ type: "unload" });
	} finally {
		loadedVariant = null;
		worker.terminate();
		worker = null;
		pending.clear();
	}
}

export function translateLoadedVariant(): string | null {
	return loadedVariant;
}

// The family adapter's `isLoaded` is synchronous and must not import this
// module eagerly, so it reads the loaded variant through this hook.
if (typeof globalThis !== "undefined") {
	(globalThis as unknown as { __ecTranslateLoaded?: () => string | null }).__ecTranslateLoaded = translateLoadedVariant;
}

/** Translate chunks with the loaded model. */
export async function translateTexts(
	texts: string[],
	plan: TranslatePlan,
	opts: { onProgress?: (p: LoadProgress) => void; signal?: AbortSignal } = {},
): Promise<string[]> {
	const res = await request(
		{
			type: "translate",
			texts: plan.prefix ? texts.map((t) => `${plan.prefix}${t}`) : texts,
			srcLang: plan.srcLang,
			tgtLang: plan.tgtLang,
		},
		opts,
	);
	return res.type === "result" ? res.texts : [];
}

export interface TranslateInTabInput {
	text: string;
	source: string;
	target: string;
	onProgress?: (p: { phase: string; message: string; progress: number }) => void;
	signal?: AbortSignal;
	/**
	 * The pair's model downloads the first time (about 110 MB, 610 MB for
	 * M2M100): "ask" (the default) shows the question in this tab, "never" uses
	 * it only when it is here already.
	 */
	download?: DownloadMode;
}

type TranslateInTabResult = { text: string; source: string; target: string; model: string };

/**
 * The relay handler's whole job: plan, hold the family, translate, join. The
 * manager counts the model and frees it later under its own policy. When
 * another tab of this browser already holds the pair's model, the text goes
 * there instead of loading a second copy (lib/browser-ai/shared-models/).
 */
export async function translateInTab(input: TranslateInTabInput): Promise<TranslateInTabResult> {
	// Some pairs read better through English: one step after the other, each
	// with its own model (and its own download question).
	const route = translationRoute(input.source, input.target);
	if (route && route.length > 1) {
		let text = input.text;
		const models: string[] = [];
		for (const leg of route) {
			const out = await translateInTab({ ...input, text, source: leg.source, target: leg.target });
			text = out.text;
			models.push(out.model);
		}
		return { text, source: input.source, target: input.target, model: models.join(" + ") };
	}
	const plan = planTranslation(input.source, input.target);
	if (!plan) throw new Error(`Cannot translate ${input.source} → ${input.target} in the browser.`);
	if (splitForTranslation(input.text).length === 0) {
		return { text: "", source: input.source, target: input.target, model: plan.model };
	}
	// The question comes here, in the tab that asked, before the text goes to
	// whichever tab of this browser holds the model; the family's load checks
	// again without asking (lib/browser-ai/families/translate.ts).
	const [{ checkDownload, DOWNLOAD_WAIT_MESSAGE, downloadAllowed, downloadConsentDeclined }, { translateDownloadTarget, translatePurpose }] =
		await Promise.all([import("@/lib/browser-ai/download-consent"), import("@/lib/browser-ai/model-downloads")]);
	const target = translateDownloadTarget(plan.variant);
	await checkDownload(target, {
		mode: input.download ?? "ask",
		purpose: translatePurpose(input.source, input.target),
		signal: input.signal,
		onAsk: () => input.onProgress?.({ phase: "waiting", message: DOWNLOAD_WAIT_MESSAGE, progress: 0 }),
	});
	const { runShared } = await import("@/lib/browser-ai/shared-models/run");
	const run = () =>
		runShared({
			family: "translate",
			variant: plan.variant,
			task: "translate",
			payload: { text: input.text, source: input.source, target: input.target },
			local: () => translateInTabLocal(input),
			signal: input.signal,
			priority: "background",
			reason: "translate",
			onProgress: (p) => input.onProgress?.(p as { phase: string; message: string; progress: number }),
			onQueue: (q) => {
				if (q.running || q.ahead === 0) return;
				input.onProgress?.({
					phase: "waiting",
					message: `Waiting for ${q.ahead} translation${q.ahead === 1 ? "" : "s"} in another tab of this browser…`,
					progress: 0,
				});
			},
		});
	try {
		return await run();
	} catch (err) {
		// The tab that held the model's claim had no yes for it (a hidden session,
		// background work) while this tab has one: once more, now that it let go.
		if (downloadConsentDeclined(err) !== false || input.signal?.aborted || !(await downloadAllowed(target))) throw err;
		return run();
	}
}

/** The holder's half: another tab's text, translated with this tab's copy. */
registerSharedTask("translate", "translate", (payload, ctx) => {
	const p = payload as { text: string; source: string; target: string };
	return translateInTabLocal({ ...p, signal: ctx.signal, onProgress: (prog) => ctx.progress(prog) });
});

async function translateInTabLocal(input: TranslateInTabInput): Promise<TranslateInTabResult> {
	const plan = planTranslation(input.source, input.target);
	if (!plan) throw new Error(`Cannot translate ${input.source} → ${input.target} in the browser.`);
	const chunks = splitForTranslation(input.text);
	if (chunks.length === 0) return { text: "", source: input.source, target: input.target, model: plan.model };
	const { acquire } = await import("@/lib/browser-ai/model-manager");
	const lease = await acquire("translate", {
		variant: plan.variant,
		reason: "translate",
		priority: "background",
		sharedLocalOnly: true,
		signal: input.signal,
		onProgress: (p) => {
			const pct = p.total && p.loaded ? Math.round((p.loaded / p.total) * 60) : 5;
			input.onProgress?.({ phase: "loading", message: p.message ?? "Loading the translation model…", progress: Math.min(60, pct) });
		},
	});
	try {
		const fullPlan = planForVariant(plan.variant, input.source, input.target);
		const translated = await translateTexts(
			chunks.map((c) => c.text),
			fullPlan,
			{
				signal: input.signal,
				onProgress: (p) => {
					const pct = p.total ? 60 + Math.round(((p.loaded ?? 0) / p.total) * 38) : 60;
					input.onProgress?.({ phase: "translating", message: p.message ?? "Translating…", progress: pct });
				},
			},
		);
		return { text: joinTranslated(chunks, translated), source: input.source, target: input.target, model: plan.model };
	} finally {
		lease.release();
	}
}
