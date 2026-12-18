"use client";

/**
 * How many editor sessions this browser may keep live.
 *
 * Reuses the capability snapshot the app already collects (the same
 * `detectDeviceCapabilities()` that sizes encode work) and adds the measurement
 * that actually matters for realms: live JS heap headroom. Same-origin iframes
 * share the top page's renderer process and its heap, so the question is never
 * "how many cores are there" but "how much of this one heap is left".
 *
 * Re-measured rather than measured once: a cap that only grows is how a tab OOMs
 * — losing every session at the same time, which is precisely what per-session
 * isolation was for.
 */

import {
	HEAP_PRESSURE_RATIO,
	maxLiveSessions,
} from "@/lib/mcp/editor-session-lifecycle";

interface HeapSnapshot {
	headroomMb: number | null;
	freeRatio: number | null;
}

/** Chrome-only, and deliberately optional: absent means "don't claim to know". */
function readHeap(): HeapSnapshot {
	const memory = (
		performance as unknown as {
			memory?: { jsHeapSizeLimit?: number; usedJSHeapSize?: number };
		}
	).memory;
	const limit = memory?.jsHeapSizeLimit;
	const used = memory?.usedJSHeapSize;
	if (typeof limit !== "number" || typeof used !== "number" || limit <= 0) {
		return { headroomMb: null, freeRatio: null };
	}
	return {
		headroomMb: Math.max(0, (limit - used) / (1024 * 1024)),
		freeRatio: Math.max(0, Math.min(1, (limit - used) / limit)),
	};
}

/** True when the renderer is close enough to its heap limit to give slots back. */
export function underHeapPressure(): boolean {
	const { freeRatio } = readHeap();
	return freeRatio != null && freeRatio < HEAP_PRESSURE_RATIO;
}

/**
 * The live-session cap for this machine, from tier, cores, and live heap
 * headroom. Hidden realms are always allowed up to that cap.
 */
export async function detectMaxLiveSessions(): Promise<number> {
	const heap = readHeap();
	try {
		const { detectDeviceCapabilities } = await import("@actioneditor/core");
		const profile = await detectDeviceCapabilities();
		return maxLiveSessions({
			multiSessionEnabled: true,
			tier: profile.overallTier,
			cpuCores: profile.cpu.cores,
			memoryGb: profile.memory.gb,
			heapHeadroomMb: heap.headroomMb,
			heapFreeRatio: heap.freeRatio,
		});
	} catch {
		// Capability detection touches WebGPU/codec probes; if any of that fails we
		// still have the heap reading, which is the constraint that matters most.
		return maxLiveSessions({
			multiSessionEnabled: true,
			heapHeadroomMb: heap.headroomMb,
			heapFreeRatio: heap.freeRatio,
		});
	}
}
