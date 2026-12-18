/**
 * Which model wrote a Product Lab plan, kept on the plan itself so the panel (and an
 * agent reading the offer) can say so later. Browser-safe: no server imports.
 *
 *  - own_key: the person's own Claude/OpenAI/Gemini key, chosen for Content writing.
 *  - tab: a model running in the browser tab.
 *  - cloud: our cloud planner (Qwen 3.5 9B on a fleet box).
 *  - outline: no model; the type catalog's starter outline.
 *  - agent: an agent sent the whole plan through the MCP tools.
 */

import { getModelById } from "@/lib/llm/backends/model-catalog";

export const PLANNED_BY_WHERE = ["own_key", "tab", "cloud", "outline", "agent"] as const;
export type PlannedByWhere = (typeof PLANNED_BY_WHERE)[number];

export type ProductLabPlannedBy = {
	where: PlannedByWhere;
	/** The model id as the provider or catalog names it, e.g. "claude-opus-5-5". */
	model?: string;
	/** A readable model name for the note, e.g. "Claude Opus 5.5". */
	modelLabel?: string;
	/** "anthropic" | "openai" | "gemini" for own_key. */
	provider?: string;
	/** When the plan was written (ISO). */
	at?: string;
};

/** The cloud planner's model (lib/product-lab/complete.ts runs it). */
export const CLOUD_PLANNER_MODEL = { model: "qwen3.5-9b", modelLabel: "Qwen 3.5 9B" } as const;

const PROVIDER_LABELS: Record<string, string> = {
	anthropic: "Claude",
	openai: "OpenAI",
	gemini: "Gemini",
};

export function providerLabel(provider: string | undefined): string {
	return (provider && PROVIDER_LABELS[provider]) || provider || "";
}

/** "claude-opus-5-5" → "Claude Opus 5.5"; a catalog id → its label; anything else as given. */
export function modelLabelFor(model: string): string {
	const entry = getModelById(model);
	if (entry) return entry.label;
	const claude = /^claude-([a-z]+)-(\d+)-(\d+)(?:-\d{8})?$/.exec(model);
	if (claude) {
		const family = claude[1].charAt(0).toUpperCase() + claude[1].slice(1);
		return `Claude ${family} ${claude[2]}.${claude[3]}`;
	}
	return model;
}

export function plannedBy(where: PlannedByWhere, opts?: { model?: string; provider?: string }): ProductLabPlannedBy {
	const out: ProductLabPlannedBy = { where, at: new Date().toISOString() };
	if (opts?.model) {
		out.model = opts.model;
		out.modelLabel = modelLabelFor(opts.model);
	}
	if (opts?.provider) out.provider = opts.provider;
	return out;
}

export function cloudPlannedBy(): ProductLabPlannedBy {
	return { where: "cloud", ...CLOUD_PLANNER_MODEL, at: new Date().toISOString() };
}

const str = (v: unknown, max = 120): string | undefined =>
	typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined;

/** Read a stored or sent value; anything malformed is dropped. */
export function parsePlannedBy(raw: unknown): ProductLabPlannedBy | undefined {
	if (!raw || typeof raw !== "object") return undefined;
	const r = raw as Record<string, unknown>;
	if (!(PLANNED_BY_WHERE as readonly string[]).includes(r.where as string)) return undefined;
	const out: ProductLabPlannedBy = { where: r.where as PlannedByWhere };
	const model = str(r.model);
	const modelLabel = str(r.modelLabel);
	const provider = str(r.provider, 40);
	const at = str(r.at, 40);
	if (model) out.model = model;
	if (modelLabel) out.modelLabel = modelLabel;
	else if (model) out.modelLabel = modelLabelFor(model);
	if (provider) out.provider = provider;
	if (at && !Number.isNaN(Date.parse(at))) out.at = at;
	return out;
}
