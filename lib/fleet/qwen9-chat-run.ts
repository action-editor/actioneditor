/**
 * One chat completion on the in-Chrome Qwen 3.5 9B: occupy the box, complete,
 * release. Never starts llama-server or the fleet agent tool loop.
 */

import { machinesStillThere } from "@/lib/fleet/job-offer";
import { completeChromeQwen9 } from "@/lib/fleet/ops";
import {
	QWEN9_CHAT_MAX_TOKENS,
	QWEN9_CHAT_TEMPERATURE,
	type ChatMessage,
	flattenChatMessages,
	pickQwen9ChromeBox,
} from "@/lib/fleet/qwen9-chat";
import {
	applyOccupancyUpdates,
	loadMachines,
	loadOccupancy,
} from "@/lib/fleet/registry";
import { getServiceSupabase } from "@/lib/supabase/service";

/** No idle 9B box, or it answered with nothing. Callers fall back or answer 503. */
export class Qwen9ChatUnavailableError extends Error {
	constructor(message = "Cloud planner is not available yet.") {
		super(message);
		this.name = "Qwen9ChatUnavailableError";
	}
}

export async function completeQwen9Chat(opts: {
	userId: string;
	messages: ChatMessage[];
}): Promise<{
	text: string;
	instanceId: string;
}> {
	const supabase = getServiceSupabase();
	const now = Date.now();
	const [machines, occupancy] = await Promise.all([
		loadMachines(supabase),
		loadOccupancy(supabase, now),
	]);
	const pick = (up: typeof machines) => pickQwen9ChromeBox({ machines: up, occupancy, now, userId: opts.userId });
	const box = pick(await machinesStillThere(supabase, machines, pick));
	if (!box) throw new Qwen9ChatUnavailableError();

	const flat = flattenChatMessages(opts.messages);
	await applyOccupancyUpdates(
		[
			{
				op: "occupy",
				userId: opts.userId,
				instanceId: box.instanceId,
				jobsServedThisTurn: 1,
				jobClass: "chrome_interactive",
			},
		],
		now,
		supabase,
	);
	const started = Date.now();
	try {
		const out = await completeChromeQwen9(box.instanceId, {
			prompt: flat.prompt,
			systemPrompt: flat.systemPrompt,
			userId: opts.userId,
			maxTokens: QWEN9_CHAT_MAX_TOKENS,
			temperature: QWEN9_CHAT_TEMPERATURE,
			timeoutMs: 110_000,
		});
		console.info("[qwen9-chat]", {
			userId: opts.userId,
			instanceId: box.instanceId,
			ms: Date.now() - started,
			model: "qwen35-9b",
		});
		if (!out.text.trim()) {
			throw new Qwen9ChatUnavailableError("Cloud planner returned empty");
		}
		return {
			text: out.text,
			instanceId: box.instanceId,
		};
	} finally {
		await applyOccupancyUpdates(
			[{ op: "release", userId: opts.userId, jobClass: "chrome_interactive" }],
			Date.now(),
			supabase,
		);
	}
}
