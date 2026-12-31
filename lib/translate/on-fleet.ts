import { type FamilyMachine, isVisionFamily } from "@/lib/fleet/browser-editor-replica";
import { browserAiText } from "../i18n/page-text";
import { ownCloudControlTargets, startOwnCloudControl } from "@/lib/fleet/own-cloud";
import { OWN_CLOUD_REDIRECT, OWN_SPACE_TURNED_AWAY, ownCloudHeaders, spaceTurnedAway } from "@/lib/fleet/own-cloud-hosts";
import { controlAuthFor, loadMachines } from "@/lib/fleet/registry";
import { isWorkflowMachineId } from "@/lib/fleet/workflow-stamp";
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
		url: t.url,
		headers: ownCloudHeaders(t),
		timeoutMs: OWN_MACHINE_TRANSLATE_MS,
		redirect: OWN_CLOUD_REDIRECT as RequestRedirect,
		own: true,
	}));
	// A HighLevel workflow machine runs only jobs stamped for it, and a translation carries no stamp.
	const machines = (await loadMachines(supabase)).filter((m) => !isWorkflowMachineId(m.instanceId));
	const fleet = machines
		.filter((m) => m.controlUrl && (m.status === "ready" || m.status === "degraded"))
		.sort((a, b) => translateMachineRank(a) - translateMachineRank(b))
		.flatMap((m) => {
			const token = controlAuthFor(m);
			return m.controlUrl && token
				? [{ url: m.controlUrl, headers: ownCloudHeaders({ token }), timeoutMs: 45_000, redirect: "follow" as RequestRedirect, own: false }]
				: [];
		});
	let last = browserAiText("translate.noMachine");
	for (const { url, headers, timeoutMs, redirect, own: theirs } of [...own, ...fleet]) {
		try {
			const res = await fetch(`${url.replace(/\/$/, "")}/control/translate`, {
				method: "POST",
				headers,
				body: JSON.stringify(body),
				redirect,
				signal: AbortSignal.timeout(timeoutMs),
			});
			if (theirs && spaceTurnedAway(res)) {
				last = OWN_SPACE_TURNED_AWAY;
				continue;
			}
			const data = (await res.json().catch(() => ({}))) as {
				text?: string;
				error?: string;
			};
			if (res.ok && typeof data.text === "string" && data.text.trim()) {
				return data.text.trim();
			}
			last = typeof data.error === "string" && data.error.trim() ? data.error.trim() : browserAiText("translate.noAnswer");
		} catch {
			last = browserAiText("translate.noAnswer");
		}
	}
	// Their own machine was asleep: it is asked to start, and they are told so.
	if (userId && own.length === 0) last = (await startOwnCloudControl(supabase, userId).catch(() => null)) ?? last;
	throw new Error(last);
}
