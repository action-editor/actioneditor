/**
 * ONNX sessions that may run on the card and always have the CPU behind them.
 *
 * onnxruntime-node's CUDA binding takes only a device id, so the arena has no
 * size limit (session_options_helper.cc, 1.26.0). The memory is kept in check
 * another way: a session opens on the card only with enough free VRAM,
 * `releaseCardSessions` hands the arenas back after each pass, and a run that
 * fails on the card is run again on the CPU.
 *
 * The index and OCR models ask for the card only on the vision image
 * (`VISION_ONNX_CUDA`): on a Comfy box the card belongs to generation.
 */

import { execFileSync } from "node:child_process";

/** Index and OCR on the card. CLIP never asks for it (`wantCard: false`). */
export function onnxCardWanted(env = process.env) {
	return env.VISION_ONNX_CUDA === "1";
}

/** Free VRAM from nvidia-smi, or null when no card answers. */
export function nvidiaFreeMiB() {
	try {
		const out = execFileSync("nvidia-smi", ["--query-gpu=memory.free", "--format=csv,noheader,nounits"], {
			timeout: 8000,
			encoding: "utf8",
		});
		const free = Number.parseInt(String(out).split("\n")[0], 10);
		return Number.isFinite(free) ? free : null;
	} catch {
		return null;
	}
}

export function pickOrtProvider({ wantCard, freeMiB, needMiB }) {
	if (!wantCard || freeMiB === null || freeMiB === undefined) return "cpu";
	return freeMiB >= needMiB ? "cuda" : "cpu";
}

const live = new Set();
const status = new Map();
let lastError = null;

/** Where each named session runs now, and the last reason one left the card. */
export function ortBackends() {
	return { ...Object.fromEntries(status), error: lastError };
}

function note(error) {
	lastError = String(error?.message ?? error).slice(0, 300);
}

/**
 * @param {string} path
 * @param {{ label: string, wantCard?: boolean, needMiB?: number, ort?: object, freeMiB?: () => number | null }} opts
 */
export async function openOrtSession(path, opts) {
	const { label, wantCard = false, needMiB = 800 } = opts;
	const loadOrt = async () => opts.ort ?? (await import("onnxruntime-node"));
	const readFree = opts.freeMiB ?? nvidiaFreeMiB;
	let inner = null;
	let onCard = false;
	let cpuOnly = false;

	const openOnCpu = async () => {
		const ort = await loadOrt();
		inner = await ort.InferenceSession.create(path, { executionProviders: ["cpu"] });
		onCard = false;
		status.set(label, "cpu");
	};
	const open = async () => {
		if (!cpuOnly && pickOrtProvider({ wantCard, freeMiB: wantCard ? readFree() : null, needMiB }) === "cuda") {
			try {
				const ort = await loadOrt();
				inner = await ort.InferenceSession.create(path, {
					executionProviders: [{ name: "cuda", deviceId: 0 }, "cpu"],
				});
				onCard = true;
				status.set(label, "cuda");
				return;
			} catch (e) {
				console.warn(`[ort] ${label} did not open on the card, CPU fallback:`, e?.message ?? e);
				note(e);
			}
		}
		await openOnCpu();
	};
	const close = async () => {
		const closing = inner;
		inner = null;
		if (closing?.release) await closing.release().catch(() => {});
	};

	await open();
	const inputNames = inner.inputNames;
	const outputNames = inner.outputNames;
	const inputMetadata = inner.inputMetadata;

	const session = {
		inputNames,
		outputNames,
		inputMetadata,
		async run(feeds, runOpts) {
			if (!inner) await open();
			if (!onCard) return inner.run(feeds, runOpts);
			try {
				return await inner.run(feeds, runOpts);
			} catch (e) {
				console.warn(`[ort] ${label} failed on the card, again on the CPU:`, e?.message ?? e);
				note(e);
				cpuOnly = true;
				await close();
				await openOnCpu();
				return inner.run(feeds, runOpts);
			}
		},
		async release() {
			live.delete(session);
			status.delete(label);
			await close();
		},
		/** The arena goes back to the card; the next run opens again, card first. */
		async releaseCard() {
			if (!wantCard) return;
			cpuOnly = false;
			await close();
			status.delete(label);
		},
	};
	live.add(session);
	return session;
}

/** After a pass: llama-server and the next pass get the card back. */
export async function releaseCardSessions() {
	await Promise.all([...live].map((session) => session.releaseCard()));
}
