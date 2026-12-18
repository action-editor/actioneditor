import { type FamilyMachine, isVisionFamily } from "@/lib/fleet/browser-editor-replica";
import { browserAiText } from "../i18n/page-text";
import { ownCloudControlTargets } from "@/lib/fleet/own-cloud";
import { controlAuthFor, loadMachines } from "@/lib/fleet/registry";
import { getServiceSupabase } from "@/lib/supabase/service";

/** The vision box answers first. Translation runs on the CPU, so it does not take the card from Qwen3-VL. */
export function translateMachineRank(machine: FamilyMachine): number {
	return isVisionFamily(machine) ? 0 : 1;
}

/** How long the user's own machine has to answer (lib/fleet/own-cloud.ts ownCloudControlTargets). */
export const OWN_MACHINE_TRANSLATE_MS = 115_000;

/**
 * Translate on a fleet box (opus-mt / M2M100, workers/ai-image-video/src/translate-box.mjs;
 * Argos on an image from before them). The browser never sees the control
 * URL or token. Throws when no box can answer, so the caller can leave the
 * translation box empty for a person to type.
 */
export async function translateOnFleet(input: {
	text: string;
	source: string;
	target: string;
	/** Whose text it is: their own Hugging Face Space (lib/fleet/own-cloud.ts) is asked first. */
	userId?: string | null;
}): Promise<string> {
	const { userId, ...body } = input;
	const supabase = getServiceSupabase();
	// A CPU Space's first load of the pair's model takes longer than a box's
	// (the box itself allows 120 s); our boxes keep the 45 s they had.
	const own = (userId ? await ownCloudControlTargets(supabase, userId).catch(() => []) : []).map((t) => ({
		...t,
		timeoutMs: OWN_MACHINE_TRANSLATE_MS,
		// The person's own Space answers what its owner makes it answer: a
		// redirect from it is an error, never followed to another address.
		redirect: "error" as const,
	}));
	const machines = await loadMachines(supabase);
	const fleet = machines
		.filter((m) => m.controlUrl && (m.status === "ready" || m.status === "degraded"))
		.sort((a, b) => translateMachineRank(a) - translateMachineRank(b))
		.map((m) => ({ url: m.controlUrl, token: controlAuthFor(m), timeoutMs: 45_000, redirect: "follow" as const }));
	let last = browserAiText("translate.noMachine");
	for (const { url, token, timeoutMs, redirect } of [...own, ...fleet]) {
		if (!token || !url) continue;
		try {
			const res = await fetch(`${url.replace(/\/$/, "")}/control/translate`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
				redirect,
				signal: AbortSignal.timeout(timeoutMs),
			});
			const data = (await res.json().catch(() => ({}))) as {
				text?: string;
				error?: string;
			};
			if (res.ok && typeof data.text === "string" && data.text.trim()) {
				return data.text.trim();
			}
			if (typeof data.error === "string" && data.error.trim())
				last = data.error.trim();
		} catch {
			last = browserAiText("translate.noAnswer");
		}
	}
	throw new Error(last);
}
