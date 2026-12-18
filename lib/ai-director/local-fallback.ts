/**
 * When Built In AI cannot answer (no language box up, or the cloud call failed),
 * the director loads Qwen 3.5 4B in this tab. On a phone — an iOS webview
 * especially — that 2.7 GB download gets the tab killed, so phones get a clear
 * error instead. A computer without WebGPU still runs it, on the CPU, and is
 * told that it will be slower.
 */

export interface BrowserQwenDevice {
	isMobile: boolean;
	webgpu: boolean;
}

/** Why this device must not load the browser fallback, or null when it may. */
export function browserQwenBlockedReason(device: BrowserQwenDevice): string | null {
	if (device.isMobile) {
		return "Built In AI is busy right now, and a phone can't run the AI model itself. Try again in a few minutes, or open this on a computer.";
	}
	return null;
}

/** What to tell the user while the browser model loads, when it is worth saying. */
export function browserQwenNote(device: BrowserQwenDevice): string | null {
	if (device.isMobile) return null;
	if (!device.webgpu) {
		return "Loading Built In AI on the CPU (no WebGPU here, so it will be slower)…";
	}
	return null;
}
