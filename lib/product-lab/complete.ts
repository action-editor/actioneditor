/**
 * Occupied Qwen complete for Product Lab. Same in-Chrome Qwen 3.5 9B box as
 * lib/fleet/qwen9-chat-run.ts, with its own maxTokens (that one stays 1024).
 */

import {
	flattenChatMessages,
	pickQwen9ChromeBox,
	type ChatMessage,
} from "@/lib/fleet/qwen9-chat";
import { Qwen9ChatUnavailableError } from "@/lib/fleet/qwen9-chat-run";
import { machinesStillThere } from "@/lib/fleet/job-offer";
import { completeChromeQwen9 } from "@/lib/fleet/ops";
import {
	applyOccupancyUpdates,
	loadMachines,
	loadOccupancy,
} from "@/lib/fleet/registry";
import { getServiceSupabase } from "@/lib/supabase/service";
import { PRODUCT_LAB_MAX_TOKENS, PRODUCT_LAB_TEMPERATURE } from "./prompts";

export async function completeProductLabPlanner(opts: {
	userId: string;
	messages: ChatMessage[];
}): Promise<{ text: string; instanceId: string }> {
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
	try {
		const out = await completeChromeQwen9(box.instanceId, {
			prompt: flat.prompt,
			systemPrompt: flat.systemPrompt,
			userId: opts.userId,
			maxTokens: PRODUCT_LAB_MAX_TOKENS,
			temperature: PRODUCT_LAB_TEMPERATURE,
			timeoutMs: 110_000,
		});
		if (!out.text.trim()) {
			throw new Qwen9ChatUnavailableError("Cloud planner returned empty");
		}
		return { text: out.text, instanceId: box.instanceId };
	} finally {
		await applyOccupancyUpdates(
			[{ op: "release", userId: opts.userId, jobClass: "chrome_interactive" }],
			Date.now(),
			supabase,
		);
	}
}
