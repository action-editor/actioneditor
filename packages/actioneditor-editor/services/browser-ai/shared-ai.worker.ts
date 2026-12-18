/**
 * The shared AI worker: stage 2 of one copy per browser (lib/browser-ai/
 * shared-models/). Every editor tab of this browser links to this one
 * SharedWorker (shared-ai-link.ts, behind PUBLIC_BROWSER_AI_SHARED_WORKER).
 * It hosts the families whose runtime needs no document, today translate
 * (transformers.js on the wasm backend, through the tab worker's own code),
 * loads each model once, holds the model's Web Lock as a tab holder would, and
 * answers the same RPC. The browser keeps it alive while any tab that linked to
 * it is open, so a model outlives the tab that first asked for it.
 *
 * Its realm report (kind "worker", liveness by its presence lock) goes out on
 * the realm channel, so every tab's shared budget counts what it holds. Models
 * it does not host stay with the tab holders of stage 1.
 */

import { browserChannels, registerSharedTask, SharedModelsHost } from "@/lib/browser-ai/shared-models/host";
import { browserLocks } from "@/lib/browser-ai/shared-models/locks";
import { modelKey, SHARED_PROTOCOL, SharedModelError } from "@/lib/browser-ai/shared-models/protocol";
import type { TaskContext } from "@/lib/browser-ai/shared-models/rpc";
import {
	joinTranslated,
	modelForVariant,
	planForVariant,
	planTranslation,
	splitForTranslation,
} from "@/lib/browser-ai/translate-models";
import {
	handleTranslateRequest,
	type TranslateWorkerRequest,
	type TranslateWorkerResponse,
} from "../browser-translate/translate.worker";

const WORKER_ID = `w_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
/** Families this worker hosts. The link tells runShared to load these here. */
const FAMILIES = ["translate"];
/** A model no tab used for this long is let go (the tab holders' idle sweep is per device; this is the worker's). */
const IDLE_UNLOAD_MS = 10 * 60_000;
/** lib/browser-ai/realm-sync.ts: the channel every realm reports on, and the hello a new realm sends. */
const REALM_CHANNEL = "ec-browser-ai";
const REALM_HELLO = "ec-browser-ai:hello";

interface Hosted {
	key: string;
	family: "translate";
	variant: string;
	bytes: number;
	leases: number;
	lastUsed: number;
}

type ConnectScope = { onconnect: ((ev: MessageEvent) => void) | null; close(): void };
const scope = self as unknown as ConnectScope;

const hosted = new Map<string, Hosted>();
const locks = browserLocks();
const channels = browserChannels();
const host = locks && channels ? new SharedModelsHost({ tabId: WORKER_ID, kind: "worker", locks, channels }) : null;
const started: Promise<boolean> = host ? host.start() : Promise.resolve(false);

// ── translate, through the same code as the tab's translate worker ─────────

let seq = 0;
const waiting = new Map<
	string,
	{
		resolve: (r: TranslateWorkerResponse) => void;
		reject: (e: Error) => void;
		onProgress?: (r: Extract<TranslateWorkerResponse, { type: "progress" }>) => void;
	}
>();

function onTranslateReply(r: TranslateWorkerResponse): void {
	const w = waiting.get(r.id);
	if (!w) return;
	if (r.type === "progress") {
		w.onProgress?.(r);
		return;
	}
	waiting.delete(r.id);
	if (r.type === "error") w.reject(new Error(r.message));
	else w.resolve(r);
}

type TranslateCall =
	| { type: "load"; model: string }
	| { type: "translate"; texts: string[]; srcLang?: string; tgtLang?: string }
	| { type: "unload" };

function translateCall(
	m: TranslateCall,
	onProgress?: (r: Extract<TranslateWorkerResponse, { type: "progress" }>) => void,
	signal?: AbortSignal,
): Promise<TranslateWorkerResponse> {
	const id = `s${++seq}`;
	return new Promise((resolve, reject) => {
		waiting.set(id, { resolve, reject, onProgress });
		signal?.addEventListener(
			"abort",
			() => {
				if (!waiting.delete(id)) return;
				reject(new Error("Stopped"));
				void handleTranslateRequest({ type: "cancel", id }, onTranslateReply);
			},
			{ once: true },
		);
		void handleTranslateRequest({ ...m, id } as TranslateWorkerRequest, onTranslateReply);
	});
}

// ── what this worker holds ──────────────────────────────────────────────────

function report(): void {
	const models = [...hosted.values()].map((h) => ({
		family: h.family,
		variant: h.variant,
		ramBytes: h.bytes,
		vramBytes: 0,
		state: "ready",
	}));
	try {
		realm?.postMessage({
			realmId: WORKER_ID,
			ramBytes: models.reduce((n, m) => n + m.ramBytes, 0),
			vramBytes: 0,
			pressure: "ok",
			ready: models.map((m) => m.family),
			at: Date.now(),
			locks: true,
			models,
			kind: "worker",
		});
	} catch {
		/* channel closed */
	}
}

const realm = typeof BroadcastChannel === "function" ? new BroadcastChannel(REALM_CHANNEL) : null;
if (realm) {
	realm.onmessage = (ev: MessageEvent) => {
		if ((ev.data as { type?: string } | null)?.type === REALM_HELLO) report();
	};
}
setInterval(report, 15_000);

async function unloadHere(key: string): Promise<void> {
	const h = hosted.get(key);
	if (!h) return;
	hosted.delete(key);
	await translateCall({ type: "unload" }).catch(() => {});
	host?.release(key);
	report();
}

setInterval(() => {
	const now = Date.now();
	for (const h of [...hosted.values()]) {
		if (h.leases > 0 || host?.busyForOthers(h.key)) continue;
		if (now - h.lastUsed >= IDLE_UNLOAD_MS) void unloadHere(h.key);
	}
}, 60_000);

/**
 * `@load`: a tab found nobody holding a model this worker hosts. Claim it and
 * load it here; if another realm got the lock first, name it; if this worker
 * is busy with another pair of the same family, decline (the tab loads it).
 */
async function loadHere(
	payload: unknown,
	ctx: TaskContext,
): Promise<{ held: true } | { holder: string | null } | { declined: string }> {
	const p = payload as { key?: string; family?: string; variant?: string | null } | null;
	if (!host || p?.family !== "translate" || typeof p.variant !== "string" || !p.variant) {
		return { declined: "this worker does not host that model" };
	}
	const key = modelKey({ family: "translate", variant: p.variant });
	if (p.key !== key) return { declined: "this worker builds that model differently" };
	if (hosted.has(key)) return { held: true };
	// The translate runtime keeps one model: another pair goes only when nobody uses it.
	for (const h of [...hosted.values()]) {
		if (h.leases > 0 || host.busyForOthers(h.key)) return { declined: `busy with ${h.variant}` };
		await unloadHere(h.key);
	}
	const lock = await host.claim(key, "translate", p.variant);
	if (!lock) return { holder: (await host.whoHolds(key)).holder };
	const h: Hosted = { key, family: "translate", variant: p.variant, bytes: 0, leases: 1, lastUsed: Date.now() };
	hosted.set(key, h);
	const files = new Map<string, { loaded: number; total: number }>();
	try {
		await translateCall({ type: "load", model: modelForVariant(p.variant) }, (r) => {
			const file = r.file ?? "model";
			const cur = files.get(file) ?? { loaded: 0, total: 0 };
			if (typeof r.total === "number" && r.total > 0) cur.total = r.total;
			if (typeof r.loaded === "number") cur.loaded = r.loaded;
			files.set(file, cur);
			let loaded = 0;
			let total = 0;
			for (const f of files.values()) {
				loaded += f.loaded;
				total += f.total;
			}
			ctx.progress({
				phase: "loading",
				message: r.file ? `Downloading ${r.file} (shared AI worker)` : "Loading the translation model in the shared AI worker…",
				progress: total > 0 ? Math.min(60, Math.round((loaded / total) * 60)) : 5,
			});
		});
		for (const f of files.values()) h.bytes += f.total;
	} catch (err) {
		hosted.delete(key);
		host.release(key);
		report();
		throw err;
	} finally {
		h.leases = Math.max(0, h.leases - 1);
		h.lastUsed = Date.now();
	}
	report();
	return { held: true };
}

if (host) {
	host.setHooks({
		leaseForRemote: async (family, variant) => {
			const h = [...hosted.values()].find((x) => x.family === family && x.variant === variant);
			if (!h) throw new SharedModelError("not-holder", "The shared AI worker let the model go.");
			h.leases++;
			return {
				release: () => {
					h.leases = Math.max(0, h.leases - 1);
					h.lastUsed = Date.now();
				},
				bytes: { ramBytes: h.bytes, vramBytes: 0 },
			};
		},
		control: (task) => (task === "@load" ? loadHere : null),
		describe: (family, variant) => (variant ? `${family} ${variant}` : family),
		changed: () => {},
	});
}

/** Same steps as the tab's translateInTabLocal, on this worker's copy. */
registerSharedTask("translate", "translate", async (payload, ctx) => {
	const p = payload as { text: string; source: string; target: string };
	const plan = planTranslation(p.source, p.target);
	if (!plan) throw new Error(`Cannot translate ${p.source} → ${p.target} in the browser.`);
	const chunks = splitForTranslation(p.text);
	if (chunks.length === 0) return { text: "", source: p.source, target: p.target, model: plan.model };
	const full = planForVariant(plan.variant, p.source, p.target);
	const res = await translateCall(
		{
			type: "translate",
			texts: chunks.map((c) => (full.prefix ? `${full.prefix}${c.text}` : c.text)),
			srcLang: full.srcLang,
			tgtLang: full.tgtLang,
		},
		(r) => {
			const pct = r.total ? 60 + Math.round(((r.loaded ?? 0) / r.total) * 38) : 60;
			ctx.progress({ phase: "translating", message: "Translating in the shared AI worker…", progress: pct });
		},
		ctx.signal,
	);
	const texts = res.type === "result" ? res.texts : [];
	return { text: joinTranslated(chunks, texts), source: p.source, target: p.target, model: plan.model };
});

// ── tabs ────────────────────────────────────────────────────────────────────

scope.onconnect = (ev: MessageEvent) => {
	const port = ev.ports[0];
	if (!port) return;
	let tabId: string | null = null;
	port.onmessage = (e: MessageEvent) => {
		const d = e.data as { t?: string; tabId?: unknown } | null;
		if (d?.t === "ec-ai:tab-hello" && typeof d.tabId === "string") {
			const id = d.tabId;
			tabId = id;
			void started.then((ok) => {
				if (ok && host) host.setRoute(id, (env, transfer) => port.postMessage(env, transfer ?? []));
				port.postMessage({
					t: "ec-ai:worker-hello",
					v: SHARED_PROTOCOL,
					workerId: WORKER_ID,
					families: ok ? FAMILIES : [],
				});
				report();
			});
			return;
		}
		if (d?.t === "ec-ai:tab-bye") {
			if (tabId) host?.setRoute(tabId, null);
			tabId = null;
			return;
		}
		// The kill switch's last resort, and the fallback proof: end this worker
		// (its locks go with it and every tab returns to stage 1).
		if (d?.t === "ec-ai:worker-close") {
			scope.close();
			return;
		}
		host?.receive(e.data);
	};
	port.start();
};
