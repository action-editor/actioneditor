/**
 * task-model-registry.ts — Central registry of AI task categories.
 *
 * Defines the 3 task categories, their default models, and provides
 * helpers for resolving the user's per-task model preference.
 *
 * Consumers call `ensureModelForTask(category)` on the engine to
 * automatically load the correct model for their task.
 */

import type { LLMBackendId } from "./types";
import {
	type ModelEntry,
	DEFAULT_MODEL_ID,
	DEFAULT_BACKEND,
	DEFAULT_SVG_MODEL_ID,
	getModelById,
	pickableModels,
} from "./model-catalog";
import { OWN_MODEL_JOBS, type OwnModelJob } from "./own-models";

// ─── Task Category Type ──────────────────────────────────────────────────────

export type TaskCategory =
	| "clipping"
	| "contentWriting"
	| "svgGraphics";

// ─── Task Category Metadata ──────────────────────────────────────────────────

export interface TaskCategoryMeta {
	/** Unique identifier. */
	id: TaskCategory;
	/** Human-readable label for the UI. */
	label: string;
	/** Short description shown below the label. */
	description: string;
	/** Lucide icon name for the UI card. */
	icon: string;
	/** Default model ID when no user preference is set. */
	defaultModelId: string;
	/** Default backend for the default model. */
	defaultBackend: LLMBackendId;
	/**
	 * Optional filter for which models (the catalog's and the person's own) are
	 * eligible for this category. When omitted, all models are available.
	 */
	modelFilter?: (model: ModelEntry) => boolean;
}

export const TASK_CATEGORIES: readonly TaskCategoryMeta[] = [
	{
		id: "clipping",
		label: "Clipping",
		description: "Clip detection, scoring, and boundary refinement",
		icon: "Search",
		defaultModelId: DEFAULT_MODEL_ID,
		defaultBackend: DEFAULT_BACKEND,
	},
	{
		id: "contentWriting",
		label: "Content Writing",
		description: "Social captions need at least a 4B model. Presenter scripts, AI Director, video templates, and slides",
		icon: "PenLine",
		defaultModelId: DEFAULT_MODEL_ID,
		defaultBackend: DEFAULT_BACKEND,
	},
	{
		id: "svgGraphics",
		label: "SVG Graphics",
		description: "Generate vector graphics from text descriptions",
		icon: "Shapes",
		defaultModelId: DEFAULT_SVG_MODEL_ID,
		defaultBackend: DEFAULT_BACKEND,
		modelFilter: (m) => m.svgCapable === true,
	},
] as const;

// ─── Per-Task Preference ─────────────────────────────────────────────────────

export interface TaskModelPreference {
	modelId: string;
	backendId: LLMBackendId;
}

/** The full map of per-task preferences. */
export type TaskModelPreferences = Record<TaskCategory, TaskModelPreference>;

/** Build the default preference map (used for initial store state). */
export function buildDefaultTaskPreferences(): TaskModelPreferences {
	const prefs = {} as TaskModelPreferences;
	for (const cat of TASK_CATEGORIES) {
		prefs[cat.id] = {
			modelId: cat.defaultModelId,
			backendId: cat.defaultBackend,
		};
	}
	return prefs;
}

// ─── Lookups ─────────────────────────────────────────────────────────────────

/** Get metadata for a task category by ID. */
export function getTaskCategory(id: TaskCategory): TaskCategoryMeta {
	const found = TASK_CATEGORIES.find((c) => c.id === id);
	if (!found) throw new Error(`Unknown task category: ${id}`);
	return found;
}

/**
 * The category behind each job of a person's own model. The Director's choice
 * is kept on its own (lib/ai-director/model-choice.ts).
 */
export const OWN_MODEL_SCOPE = {
	clips: "clipping",
	posts: "contentWriting",
	drawing: "svgGraphics",
} as const satisfies Record<Exclude<OwnModelJob, "director">, TaskCategory>;

/** Whether a model is offered for a category: the catalog's are for all of them, a person's own for the jobs it may do. */
function offeredFor(model: ModelEntry, category: TaskCategory): boolean {
	const { own } = model;
	return !own || OWN_MODEL_JOBS.some((job) => job !== "director" && OWN_MODEL_SCOPE[job] === category && own.jobs[job]);
}

/**
 * Get all compatible models for a task category, respecting the
 * category's model filter (e.g. SVG → svgCapable only).
 */
export function getCompatibleModels(category: TaskCategory): ModelEntry[] {
	const cat = getTaskCategory(category);
	const selectable = pickableModels().filter((m) => offeredFor(m, category));
	return cat.modelFilter ? selectable.filter(cat.modelFilter) : selectable;
}

/**
 * Resolve the effective model for a task category.
 *
 * Reads from the provided preferences (typically from the settings store).
 * If the stored model is invalid or no longer in the catalog, falls back to
 * the category default.
 */
export function resolveModelForTask(
	category: TaskCategory,
	preferences: Partial<TaskModelPreferences> | undefined,
): TaskModelPreference {
	const cat = getTaskCategory(category);
	const pref = preferences?.[category];

	if (pref) {
		// Validate: is the stored model still in the catalog?
		const entry = getModelById(pref.modelId);
		if (entry) {
			// If the category has a filter, ensure the model still passes it.
			if (!cat.modelFilter || cat.modelFilter(entry)) {
				return pref;
			}
		}
	}

	return {
		modelId: cat.defaultModelId,
		backendId: cat.defaultBackend,
	};
}
