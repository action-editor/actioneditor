/**
 * Steer Clip Ideas with a saved Research list (lib/inspiration/clip-steer.ts).
 *
 * Everything is kept where the person's data lives: in the account for a
 * signed-in person, in this browser for a guest or an on-device pipeline.
 * - The list holds its own words: what it is for and a note per saved video
 *   (ResearchStore.setPurpose / setItemNote).
 * - The pipeline holds a reference to the list, `generation_settings.agent.steerList`,
 *   saved like every other pipeline setting.
 * - Whoever runs a Clip Ideas job reads the list and builds the line here.
 */

import { isLocalPipelineId } from "@/lib/editor/session";
import {
	buildSteerLine,
	CLIP_STEER_CHANGED_EVENT,
	parseSteerChoice,
	type SteerChoice,
	type SteerListWhere,
} from "@/lib/inspiration/clip-steer";
import { planLineFor } from "@/lib/business/client";
import { isPlanSteer, planIdeasLine } from "@/lib/business/plan";
import { normalizePipelineAgent } from "@/lib/pipeline/agent/settings";
import { accountResearchStore, deviceResearchStore, type ResearchStore } from "./research-store";

/** Asks an open pipeline drawer to take a new list choice into its own settings (it saves them). */
export const CLIP_STEER_SET_EVENT = "ec:clip-steer-set";

export interface SteerSetDetail {
	pipelineId: string;
	choice: SteerChoice | null;
	/** Set by the drawer that took the change. */
	handled: boolean;
}

export function storeFor(where: SteerListWhere): ResearchStore {
	return where === "device" ? deviceResearchStore : accountResearchStore;
}

function changed(): void {
	if (typeof window !== "undefined") window.dispatchEvent(new Event(CLIP_STEER_CHANGED_EVENT));
}

/** The list a pipeline's settings point at, or null. */
export function steerChoiceFromSettings(generationSettings: unknown): SteerChoice | null {
	const agent = (generationSettings as { agent?: { steerList?: unknown } } | null | undefined)?.agent;
	return parseSteerChoice(agent?.steerList);
}

/** A pipeline's saved settings, from this device or the account. */
export async function readPipelineSettings(pipelineId: string): Promise<Record<string, unknown> | null> {
	if (isLocalPipelineId(pipelineId)) {
		const { readLocalPipeline } = await import("../services/local-pipelines");
		const row = await readLocalPipeline(pipelineId);
		return (row?.generation_settings as Record<string, unknown> | undefined) ?? null;
	}
	const res = await fetch("/api/pipeline-configs", { credentials: "include" });
	if (!res.ok) return null;
	const data = (await res.json().catch(() => ({}))) as {
		configs?: Array<{ id: string; generation_settings?: Record<string, unknown> }>;
	};
	return data.configs?.find((c) => c.id === pipelineId)?.generation_settings ?? null;
}

/** The list a pipeline steers with, read from where the pipeline is saved. */
export async function readPipelineSteerChoice(pipelineId: string): Promise<SteerChoice | null> {
	if (!pipelineId) return null;
	try {
		return steerChoiceFromSettings(await readPipelineSettings(pipelineId));
	} catch {
		return null;
	}
}

/**
 * Point a pipeline at a list (or at none). An open drawer for that pipeline
 * takes it into its settings and saves it with the rest; with no drawer open,
 * it is written here, where the pipeline is saved.
 */
export async function setPipelineSteerChoice(pipelineId: string, choice: SteerChoice | null): Promise<void> {
	if (!pipelineId) return;
	const detail: SteerSetDetail = { pipelineId, choice, handled: false };
	window.dispatchEvent(new CustomEvent<SteerSetDetail>(CLIP_STEER_SET_EVENT, { detail }));
	if (!detail.handled) {
		const settings = (await readPipelineSettings(pipelineId)) ?? {};
		const agent = { ...normalizePipelineAgent(settings.agent), steerList: choice };
		if (isLocalPipelineId(pipelineId)) {
			const { patchLocalPipeline } = await import("../services/local-pipelines");
			await patchLocalPipeline(pipelineId, { generationSettings: { agent } });
		} else {
			const res = await fetch("/api/pipeline-configs", {
				method: "PATCH",
				headers: { "Content-Type": "application/json" },
				credentials: "include",
				body: JSON.stringify({ id: pipelineId, generationSettings: { agent } }),
			});
			if (!res.ok) throw new Error(`Could not save (${res.status})`);
		}
	}
	changed();
}

/** What the list is for, written on the list itself. */
export async function writeListPurpose(where: SteerListWhere, listId: string, purpose: string): Promise<void> {
	await storeFor(where).setPurpose(listId, purpose);
	changed();
}

/** A saved video's note, written on the list item itself. */
export async function writeListItemNote(
	where: SteerListWhere,
	listId: string,
	itemId: string,
	note: string,
): Promise<void> {
	await storeFor(where).setItemNote(listId, itemId, note);
	changed();
}

/** The style line from one list, or "" when the list is gone or says nothing yet. */
export async function steerLineForChoice(choice: SteerChoice | null | undefined): Promise<string> {
	const parsed = parseSteerChoice(choice);
	if (!parsed) return "";
	if (isPlanSteer(parsed.listId)) return planLineFor(parsed.listId, planIdeasLine);
	try {
		return buildSteerLine(await storeFor(parsed.where).openList(parsed.listId));
	} catch {
		return "";
	}
}

/**
 * The style line for a Clip Ideas run: from the list the job names, else the
 * list the pipeline's settings point at. "" when there is none.
 */
export async function steerLineForPipeline(pipelineId: string | undefined, fromJob?: unknown): Promise<string> {
	const named = parseSteerChoice(fromJob);
	if (named) return steerLineForChoice(named);
	if (!pipelineId) return "";
	return steerLineForChoice(await readPipelineSteerChoice(pipelineId));
}

export { CLIP_STEER_CHANGED_EVENT };
