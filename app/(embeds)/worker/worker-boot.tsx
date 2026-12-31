"use client";

import { useEffect, useRef, useState } from "react";
import { configureBudget } from "@/lib/browser-ai/model-manager";
import { getDeviceId } from "@/lib/clip/claim";
import { markCloudRenderPluginsPage } from "@/lib/desktop/browser-plugins-switch";
import { currentModelId } from "@/lib/llm/backends/model-catalog";
import { setWorkerTaskModel } from "@/lib/llm/engine";
import {
	parkHeldSession,
	startSessionIdleHibernation,
} from "@/packages/actioneditor-editor/services/editor-session-idle";
import {
	adoptEditorSession,
	EDITOR_REALM_PRESENCE_TOPIC,
	releaseEditorSession,
	setEditorRealmRole,
} from "@/packages/actioneditor-editor/services/editor-session-realm";
import {
	ensureDefaultMcpRelayHandlers,
	getMcpRelayActiveCount,
	getMcpRelayHandler,
	setMcpRelayResting,
	startMcpRelay,
	stopMcpRelay,
	subscribeMcpRelayActivity,
} from "@/packages/actioneditor-editor/services/mcp-relay-client";
import { installWorkerBridge } from "./worker-bridge";

/**
 * worker-boot.tsx — Client boot for the headless-worker surface.
 *
 * Mirrors what a real signed-in tab does so the container behaves like one:
 *   1. Records the active experience (so browser jobs can fill a missing id).
 *   2. Writes a durable device_sessions row (+ heartbeat) so the server relay's
 *      `hasOnlineSession` presence gate sees the worker as an online device.
 *   3. Starts the MCP relay, which registers the default browser-tool handlers
 *      and drains `mcp_jobs` for this user.
 *
 * The `ae_session` cookie was already set by `/worker/authorize`, so the
 * same-origin presence + jobs fetches authenticate as the target user.
 */

const HEARTBEAT_MS = 60_000;

/**
 * High-quality GPU model the cloud worker uses for social-text generation.
 * The Salad node has a real WebGPU device (RTX 3060, 12 GB), so it runs a 9B
 * MLC model far beyond what phones can. If WebGPU/the model fails to load, the
 * engine falls back to `WORKER_TEXT_FALLBACK` (a CPU wllama GGUF). These apply
 * only inside this headless worker context — never to real user devices.
 */
const WORKER_TEXT_MODEL = {
	modelId: "Qwen3.5-9B-q4f16_1-MLC",
	backendId: "webllm" as const,
};

function workerTextChoice(): {
	modelId: string;
	backendId: "webllm" | "wllama";
	fallbackModelId: string;
	fallbackBackendId: "wllama";
} {
	const w = window as unknown as {
		__workerTextModelId?: string;
		__workerTextFallbackId?: string;
	};
	const primary = w.__workerTextModelId;
	// A WebLLM build the box's tier probe chose (workers/ai-image-video/src/llm-tier.mjs).
	if (primary === "Qwen3.5-4B-q4f16_1-MLC" || primary === "Qwen3.5-9B-q4f16_1-MLC") {
		return {
			modelId: primary,
			backendId: "webllm",
			fallbackModelId: w.__workerTextFallbackId || "qwen3-0.6b",
			fallbackBackendId: "wllama",
		};
	}
	// CPU GGUF models that fit this tab. The 4B GGUF does not.
	// A box on an image built before Gemma and Llama were removed still names
	// them; currentModelId turns each into the Qwen model that replaced it.
	const cpuModel = primary ? currentModelId(primary) : "";
	if (cpuModel === "qwen3-0.6b" || cpuModel === "qwen3-1.7b") {
		return {
			modelId: cpuModel,
			backendId: "wllama",
			fallbackModelId: "qwen3-0.6b",
			fallbackBackendId: "wllama",
		};
	}
	return {
		...WORKER_TEXT_MODEL,
		fallbackModelId: w.__workerTextFallbackId || "qwen3.5-4b",
		fallbackBackendId: "wllama",
	};
}

async function postPresence(
	action: "connect" | "heartbeat" | "disconnect",
	deviceId: string,
	isGenerating: boolean,
	instanceId?: string | null,
	/** Session pages are realms of this box, not extra boxes — see the topic below. */
	isSessionRealm = false,
): Promise<void> {
	try {
		const res = await fetch("/api/presence", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			credentials: "include",
			keepalive: action === "disconnect",
			body: JSON.stringify({
				action,
				deviceId,
				isGenerating,
				activity: isGenerating ? "Salad worker rendering" : null,
				userAgent: "salad-headless-worker",
				// Session pages keep the worker user agent (that is how the server
				// recognizes a session running on the box) but are labelled as realms,
				// so five held templates don't read as five online workers.
				topic: isSessionRealm ? EDITOR_REALM_PRESENCE_TOPIC : "salad-worker",
				capabilities: {
					headless: true,
					tier: "high",
					webgpu: true,
					...(instanceId ? { instanceId } : {}),
				},
			}),
		});
		// A page is signed in for an hour, and for a day at most while it says that it is here
		// (lib/auth/box-session.ts); a machine may keep it open for longer. Its program signs it in again when
		// it is handed work for this person (workers/ai-image-video/src/context-pool.mjs _signInAgain).
		(window as unknown as { __workerSignedOut?: boolean }).__workerSignedOut = res.status === 401;
	} catch {
		// Best-effort — the relay's own poll still drains jobs without presence.
	}
}

export function WorkerBoot({
	userId,
	instanceId: instanceIdProp,
	sessionId,
	templateId,
}: {
	userId: string;
	instanceId?: string | null;
	/** Set when this page was opened to hold one editor session. */
	sessionId?: string | null;
	templateId?: string | null;
}) {
	const [ready, setReady] = useState(false);
	const loadedRef = useRef(false);

	useEffect(() => {
		// Declared before the relay starts: a session page must never claim general
		// work, and the relay reads this on its first drain.
		if (sessionId) {
			setEditorRealmRole("session");
			adoptEditorSession(sessionId, templateId ?? null);
		}
		const instanceId =
			instanceIdProp ||
			(window as unknown as { __workerInstanceId?: string })
				.__workerInstanceId ||
			new URLSearchParams(window.location.search).get("instanceId");
		(window as unknown as { __workerInstanceId?: string }).__workerInstanceId =
			instanceId ?? undefined;
		(window as unknown as { __isSaladWorker?: boolean }).__isSaladWorker = true;
		// This page may run the plugins the site's owner approved for cloud render, and no
		// others (packages/actioneditor-editor/services/plugins/cloud-render.ts). The mark
		// alone starts nothing: with the owner's switch off no plugin is ever added here.
		markCloudRenderPluginsPage();

		// The box told the page its card (context-pool.mjs). The browser AI
		// manager then budgets VRAM from that figure instead of the adapter's
		// buffer limit, so a vision job on a 12 GB card evicts the Qwen and
		// reloads it after rather than failing the load.
		const vramMiB = (window as unknown as { __workerVramMiB?: number }).__workerVramMiB;
		if (typeof vramMiB === "number" && vramMiB > 0) {
			configureBudget({ vramBudgetOverride: Math.round(vramMiB * 0.8) * 1024 * 1024 });
		}
		// Worker-only: use the big GPU model for social-text generation
		// (clip ideas + content writing). Never affects real user devices.
		const text = workerTextChoice();
		setWorkerTaskModel("clipping", text);
		setWorkerTaskModel("contentWriting", text);
		// SVG must not fall through to in-Chrome WebLLM/wllama (40% "Drawing…"
		// hang). llama-server is the only backend; drain waits until it is up.
		setWorkerTaskModel("svgGraphics", {
			modelId: "qwen38-27b",
			backendId: "remote",
		});
		const deviceId = getDeviceId();

		// Install the direct-invocation bridge (raw TTS/STT/LLM/SVG + generic
		// relay-tool runner) the REST shim calls via page.evaluate.
		installWorkerBridge({ getRelayHandler: getMcpRelayHandler, loadRelayHandlers: ensureDefaultMcpRelayHandlers });

		const isSessionRealm = Boolean(sessionId);
		// One after another: a hello that overtook a goodbye would leave a page online that is not.
		let said: Promise<void> = Promise.resolve();
		const say = (action: "connect" | "heartbeat" | "disconnect") => {
			said = said.then(() => postPresence(action, deviceId, getMcpRelayActiveCount() > 0, instanceId, isSessionRealm));
			return said;
		};
		void say("connect").then(() => {
			startMcpRelay(userId);
			setReady(true);
		});

		// The machine's program (workers/ai-image-video/src/context-pool.mjs rest) says here when the site
		// leaves the machine alone and when that is over. A page that rests asks for no work and is not
		// online, so nobody's job waits for it; told to go on, it looks at once and is online again.
		const w = window as unknown as { __workerRest?: (on: boolean) => boolean };
		let resting = false;
		w.__workerRest = (on) => {
			const was = resting;
			resting = setMcpRelayResting(on);
			if (resting !== was) void say(resting ? "disconnect" : "connect");
			return resting;
		};

		const timer = setInterval(() => {
			if (!resting) void say("heartbeat");
		}, HEARTBEAT_MS);

		return () => {
			clearInterval(timer);
			w.__workerRest = undefined;
			stopMcpRelay();
			if (sessionId) releaseEditorSession();
			void say("disconnect");
		};
	}, [userId, sessionId, templateId, instanceIdProp]);

	// Same idle rule as a hidden browser realm: save, park the session, then flag
	// the page so the container can close it and give the box its memory back.
	// `__parkSession` is the same thing on demand — the pool calls it before
	// reclaiming a session page, so eviction can never discard unsaved edits.
	useEffect(() => {
		if (!sessionId) return;
		const w = window as unknown as {
			__sessionHibernated?: boolean;
			__parkSession?: () => Promise<boolean>;
		};
		const markParked = () => {
			w.__sessionHibernated = true;
		};
		const stop = startSessionIdleHibernation({
			onHibernated: markParked,
		});
		w.__parkSession = async () => {
			const ok = await parkHeldSession();
			if (ok) markParked();
			return ok;
		};
		return () => {
			stop();
			w.__parkSession = undefined;
		};
	}, [sessionId]);

	// A session page loads its template up front, the same way a hidden browser
	// realm does, so the first agent edit lands on a hydrated timeline.
	useEffect(() => {
		if (!sessionId || !templateId || loadedRef.current) return;
		loadedRef.current = true;
		let cancelled = false;
		void (async () => {
			try {
				const { loadSessionTemplate } = await import(
					"@/packages/actioneditor-editor/services/editor-session-load"
				);
				await loadSessionTemplate({
					sessionId,
					templateId,
					isCancelled: () => cancelled,
				});
			} catch (err) {
				console.warn("[worker] failed to load session template", err);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [sessionId, templateId]);

	// Expose a tiny status the controller can read via page.evaluate for readiness
	// probing without scraping the DOM.
	useEffect(() => {
		const w = window as unknown as { __workerReady?: boolean };
		w.__workerReady = ready;
		const unsub = subscribeMcpRelayActivity(() => {
			(
				window as unknown as { __workerActiveJobs?: number }
			).__workerActiveJobs = getMcpRelayActiveCount();
		});
		return () => unsub();
	}, [ready]);

	return (
		<div style={{ fontFamily: "monospace", padding: 12 }}>
			<div>salad headless worker</div>
			<div>user: {userId}</div>
			<div>relay: {ready ? "online" : "starting…"}</div>
		</div>
	);
}

export default WorkerBoot;
