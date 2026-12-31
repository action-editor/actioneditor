/**
 * Short chat completions on the in-Chrome Qwen 3.5 9B (`llm_qwen9b` on a
 * browser-editor box), not llama-server. Pure helpers: which box to use and
 * how to flatten a conversation for /control/llm/complete. The I/O that
 * occupies the box is in ./qwen9-chat-run.ts.
 */

import { isFullEditor } from "@/lib/fleet/browser-editor-replica";
import { occupyingOn } from "@/lib/fleet/scheduler";
import {
	PRESENCE_WINDOW_MS,
	type MachineView,
	type OccupancyRow,
} from "@/lib/fleet/types";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";

export const QWEN9_CHAT_MAX_TOKENS = 1024;
export const QWEN9_CHAT_TEMPERATURE = 0.3;

export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
	role: ChatRole;
	content: string;
}

/** Flatten for /control/llm/complete, which takes only prompt + systemPrompt. */
export function flattenChatMessages(messages: ChatMessage[]): {
	systemPrompt?: string;
	prompt: string;
} {
	const systems = messages
		.filter((m) => m.role === "system")
		.map((m) => m.content)
		.filter((t) => t.trim());
	const rest = messages.filter((m) => m.role !== "system");
	let prompt: string;
	if (rest.length === 1 && rest[0].role === "user") {
		prompt = rest[0].content;
	} else {
		prompt = rest
			.map((m) =>
				m.role === "assistant" ? `Assistant: ${m.content}` : `User: ${m.content}`,
			)
			.join("\n\n");
	}
	return {
		systemPrompt: systems.length > 0 ? systems.join("\n\n") : undefined,
		prompt,
	};
}

function isReachable(m: MachineView, now: number): boolean {
	if (!m.enabled || m.status !== "ready" || !m.controlUrl) return false;
	if (m.livestreamMode === "live") return false;
	if (now - m.lastSeenAt > PRESENCE_WINDOW_MS) return false;
	return true;
}

/**
 * In-Chrome Qwen 3.5 9B. Idle or already in Chrome is fine — /v1/llm opens
 * Chrome. Llama mode and Comfy own the GPU for something else. A HighLevel
 * workflow machine runs only jobs stamped for it, and a chat carries no stamp.
 */
export function isQwen9ChromeBox(m: MachineView, now: number): boolean {
	if (isWorkflowMachineId(m.instanceId)) return false;
	if (!isReachable(m, now)) return false;
	if (m.gpuMode === "comfy" || m.gpuMode === "llm") return false;
	if (!isFullEditor(m)) return false;
	return m.features.llm_qwen9b === "pass";
}

/** Idle browser-editor with the 9B loaded. Dedicated box for this user first. */
export function pickQwen9ChromeBox(opts: {
	machines: MachineView[];
	occupancy: OccupancyRow[];
	now: number;
	userId?: string | null;
}): MachineView | null {
	const ready = opts.machines.filter(
		(m) =>
			isQwen9ChromeBox(m, opts.now) &&
			occupyingOn(opts.occupancy, m.instanceId, opts.now).length === 0,
	);
	const userId = opts.userId ?? "";
	const dedicated = userId
		? ready.find((m) => m.dedicatedUserId === userId)
		: undefined;
	if (dedicated) return dedicated;
	return ready.find((m) => !m.dedicatedUserId) ?? null;
}
