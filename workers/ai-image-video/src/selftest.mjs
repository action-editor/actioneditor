/**
 * Targeted Comfy smoke tests for the fleet console.
 * Posts each result to POST /api/fleet/probe (same as capability-probe).
 */

import { config } from "./config.mjs";
import { getGpuMode } from "./gpu-mode-state.mjs";
import { getLivestreamMode } from "./livestream-state.mjs";
import { comfyEnabled, runLockedWorkflow, startComfy, stopComfy } from "./comfy-runtime.mjs";
import { getComfyPrefetchStatus } from "./comfy-prefetch.mjs";

export const SELFTEST_KINDS = ["txt2img", "image_edit", "i2v", "t2v"];

const BUNDLE_FOR_KIND = {
	i2v: "wan-i2v-14b",
	t2v: "wan-t2v-14b",
	txt2img: "qwen-image",
	image_edit: "flux2-klein",
};

const FEATURE_FOR_KIND = {
	txt2img: "comfy_txt2img",
	image_edit: "comfy_image_edit",
	i2v: "comfy_i2v",
	t2v: "comfy_t2v",
};

function bundleReady(kind) {
	const bundle = BUNDLE_FOR_KIND[kind];
	if (!bundle) return true;
	const prefetch = getComfyPrefetchStatus();
	if (prefetch.done?.includes(bundle)) return true;
	if (prefetch.bundles?.[bundle] === "ready") return true;
	return false;
}

async function postFeature(instanceId, probeId, feature, status, extra = {}) {
	const { done, ...rest } = extra;
	try {
		await fetch(`${config.appBaseUrl}/api/fleet/probe`, {
			method: "POST",
			headers: {
				"Content-Type": "application/json",
				Authorization: `Bearer ${config.controlToken}`,
			},
			body: JSON.stringify({
				instanceId,
				probeId,
				features: [{ feature, status, ...rest }],
				done,
			}),
		});
	} catch (e) {
		console.warn(`[selftest] post ${feature} failed:`, e?.message ?? e);
	}
}

function stillUrl() {
	const base = (config.appBaseUrl || "").replace(/\/$/, "");
	return `${base}/fleet-fixtures/still.png`;
}

export function assertSelftestCanStart(kind, pool) {
	if (!SELFTEST_KINDS.includes(kind)) {
		const err = new Error(`unknown selftest kind "${kind}"`);
		err.status = 400;
		throw err;
	}
	if (getLivestreamMode() === "live") {
		const err = new Error("livestreamMode=live");
		err.status = 409;
		throw err;
	}
	if (getGpuMode() === "chrome" && pool?.size?.() > 0) {
		const err = new Error("gpuMode=chrome with open contexts");
		err.status = 409;
		throw err;
	}
	if (!comfyEnabled()) {
		const err = new Error("ComfyUI is not installed on this image");
		err.status = 409;
		throw err;
	}
	if (!bundleReady(kind)) {
		const err = new Error(
			`${BUNDLE_FOR_KIND[kind]} is not enabled on this box — prefetch first`,
		);
		err.status = 409;
		throw err;
	}
}

export async function runSelftest({ kind, pool, probeId: givenProbeId } = {}) {
	assertSelftestCanStart(kind, pool);

	const probeId = givenProbeId || crypto.randomUUID();
	const instanceId = config.instanceId;
	const feature = FEATURE_FOR_KIND[kind];
	const started = Date.now();

	const up = await startComfy();
	if (!up) {
		await postFeature(instanceId, probeId, feature, "fail", {
			detail: { error: "comfy not installed" },
			done: true,
		});
		return { probeId, ok: false, error: "comfy not installed" };
	}

	try {
		if (kind === "txt2img") {
			await runLockedWorkflow({
				name: "txt2img",
				inputs: {
					prompt: 'a red cube on a white table, studio light, the word "OPEN" on the front face',
					steps: 8,
				},
			});
		} else if (kind === "image_edit") {
			await runLockedWorkflow({
				name: "flux2_klein_edit",
				inputs: {
					prompt: "keep the subject, studio light, photorealistic still",
					image1: stillUrl(),
				},
			});
		} else if (kind === "i2v") {
			await runLockedWorkflow({
				name: "i2v",
				inputs: {
					image: stillUrl(),
					motionPrompt: "the camera slowly pushes in",
					backend: "i2v",
				},
			});
		} else if (kind === "t2v") {
			await runLockedWorkflow({
				name: "i2v",
				inputs: {
					motionPrompt: "a red cube rotating slowly",
					backend: "t2v",
				},
			});
		}
		await postFeature(instanceId, probeId, feature, "pass", {
			durationMs: Date.now() - started,
			done: true,
			detail: { source: "selftest", kind, at: new Date().toISOString() },
		});
		return { probeId, ok: true, kind, durationMs: Date.now() - started };
	} catch (e) {
		await postFeature(instanceId, probeId, feature, "fail", {
			durationMs: Date.now() - started,
			done: true,
			detail: {
				source: "selftest",
				kind,
				at: new Date().toISOString(),
				error: e?.message ?? String(e),
			},
		});
		return {
			probeId,
			ok: false,
			kind,
			error: e?.message ?? String(e),
			durationMs: Date.now() - started,
		};
	} finally {
		try {
			await stopComfy();
		} catch {
			// ignore
		}
	}
}
