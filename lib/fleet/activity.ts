/**
 * Derive a human-readable "currently doing" label for a GPU box.
 * Playlist livestream can overlap Chrome/Comfy; live compositor is exclusive.
 */

import { isVisionFamily } from "./browser-editor-replica";
import type { ImageFamily } from "./image-family";
import { PRESENCE_WINDOW_MS, type GpuMode, type MachineStatus } from "./types";

export type FleetActivityKind =
	| "provisioning"
	| "warming"
	| "unhealthy"
	| "draining"
	| "livestream_live"
	| "livestream_playlist"
	| "comfy"
	| "llm"
	| "chrome"
	| "idle"
	| "offline";

export interface FleetActivityInput {
	status: MachineStatus;
	enabled: boolean;
	gpuMode: GpuMode;
	contexts: number;
	livestreamMode?: "off" | "playlist" | "live";
	occupyingUsers?: number;
	lastSeenAt: number;
	now?: number;
	/** Set when the last attempt to open the worker page failed and no page is up. */
	chromeError?: string | null;
	/** Vision editors sit in gpuMode=llm for Qwen3-VL, not the 27B language model. */
	imageTag?: string | null;
	imageFamily?: ImageFamily | null;
}

export interface FleetActivity {
	kind: FleetActivityKind;
	label: string;
	detail: string;
}

export function deriveFleetActivity(input: FleetActivityInput): FleetActivity {
	const now = input.now ?? Date.now();
	const seenAgo = now - (input.lastSeenAt || 0);
	const online = seenAgo >= 0 && seenAgo <= PRESENCE_WINDOW_MS;

	if (input.status === "provisioning") {
		return { kind: "provisioning", label: "Provisioning", detail: "Renting / booting" };
	}
	if (input.status === "warming") {
		return { kind: "warming", label: "Warming", detail: "Capability probe in progress" };
	}
	if (input.status === "unhealthy") {
		return { kind: "unhealthy", label: "Unhealthy", detail: "Lost heartbeat or probe failed" };
	}
	if (input.status === "draining") {
		return { kind: "draining", label: "Draining", detail: "Finishing work, not taking new jobs" };
	}
	if (input.status === "terminated") {
		return { kind: "offline", label: "Terminated", detail: "Order cancelled" };
	}
	if (!online) {
		return { kind: "offline", label: "Offline", detail: "No heartbeat within 90s" };
	}

	if (input.livestreamMode === "live") {
		return {
			kind: "livestream_live",
			label: "Livestreaming",
			detail: "Live compositor holds Chrome + GPU",
		};
	}

	const occupying = (input.occupyingUsers ?? 0) > 0 || input.contexts > 0;
	const extras: string[] = [];
	if (input.livestreamMode === "playlist") extras.push("playlist livestream");

	if (input.gpuMode === "comfy") {
		return {
			kind: "comfy",
			label: "ComfyUI",
			detail: extras.length ? `ComfyUI + ${extras.join(", ")}` : "Locked workflow / generate",
		};
	}
	if (input.gpuMode === "llm") {
		if (isVisionFamily({ imageTag: input.imageTag ?? null, imageFamily: input.imageFamily })) {
			return {
				kind: "llm",
				label: "Qwen3-VL 8B",
				detail: extras.length
					? `llama-server Qwen3-VL + ${extras.join(", ")}`
					: "llama-server Qwen3-VL 8B",
			};
		}
		return {
			kind: "llm",
			label: "Qwen 3.8 27B",
			detail: extras.length
				? `llama-server + ${extras.join(", ")}`
				: "llama-server Qwen 3.8 27B",
		};
	}
	if (input.chromeError && input.contexts === 0) {
		return {
			kind: "idle",
			label: "Chrome failed",
			detail: input.chromeError,
		};
	}
	if (input.gpuMode === "chrome" && occupying) {
		return {
			kind: "chrome",
			label: "Content Rewards AI",
			detail: extras.length
				? `Chrome MCP / render + ${extras.join(", ")}`
				: "Headless Chrome MCP / render",
		};
	}
	if (input.livestreamMode === "playlist") {
		return {
			kind: "livestream_playlist",
			label: "Livestreaming",
			detail: "Playlist copy ingest (CPU)",
		};
	}
	return { kind: "idle", label: "Idle", detail: input.enabled ? "Ready" : "Cordoned" };
}
