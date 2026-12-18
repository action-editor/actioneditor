/**
 * pipeline-settings-schema.ts — the allowlist of pipeline generation-settings
 * the AI Director may change (affecting *future* clips), with per-path type /
 * enum coercion.
 *
 * The AI proposes a `set_pipeline_setting` op carrying a dot-path + value; this
 * module validates the path against the allowlist and coerces the value to the
 * correct type. Anything not listed here is rejected (the op falls back to a
 * `clarify`). Paths are dot-paths into `pipeline_configs.generation_settings`
 * (reframe, required text and AI copy shapes: lib/pipeline/pipeline-settings.ts).
 *
 * `topLevelKey` is the first path segment; the apply path PATCHes the WHOLE
 * affected top-level object (the API shallow-merges top-level keys).
 */

export type SettingType = "number" | "boolean" | "string" | "enum" | "string[]";

export interface SettingSpec {
	type: SettingType;
	/** First path segment — the top-level generation-settings key to PATCH. */
	topLevelKey: string;
	enumValues?: string[];
	min?: number;
	max?: number;
	/** Human label for the confirmation card. */
	label: string;
}

export const PIPELINE_SETTING_ALLOWLIST: Record<string, SettingSpec> = {
	// Slideshow / AI Video Template keys (videoTemplate.*, videoTemplateGeneration)
	// and legacy generation_settings.whiteboard.* are intentionally omitted: the
	// live product never mounts that panel, generate ignores leftover JSON, and
	// MCP must not write dead slide/whiteboard settings.

	// ── Top-level toggles / analysis ──
	videoGeneration: { type: "boolean", topLevelKey: "videoGeneration", label: "video clip generation" },
	imageGeneration: { type: "boolean", topLevelKey: "imageGeneration", label: "image generation" },
	minClipLength: { type: "number", topLevelKey: "minClipLength", min: 1, max: 600, label: "minimum clip length" },
	maxClipLength: { type: "number", topLevelKey: "maxClipLength", min: 1, max: 600, label: "maximum clip length" },

	// ── Auto-reframe / export aspect ratios (applies to generated clips) ──
	"reframe.enabled": { type: "boolean", topLevelKey: "reframe", label: "auto-reframe" },
	"reframe.targetRatios": {
		type: "string[]",
		topLevelKey: "reframe",
		label: "export aspect ratios (e.g. 9:16, 1:1, 16:9, 4:5, 4:3, 21:9)",
	},
	"reframe.outputQuality": {
		type: "enum",
		topLevelKey: "reframe",
		enumValues: ["4k", "1440p", "1080p", "720p", "auto"],
		label:
			"output resolution (auto≈1080p; higher = sharper but slower/larger). Note: the Generate section uses bulkGenerate.reframe.outputQuality — set that to control Generate outputs",
	},
	"reframe.followSubject": { type: "boolean", topLevelKey: "reframe", label: "subject tracking" },
	"reframe.forceZoomedOut": { type: "boolean", topLevelKey: "reframe", label: "force zoom-out" },
	"reframe.padding": { type: "number", topLevelKey: "reframe", min: 0, max: 1, label: "reframe padding" },
	"reframe.textAwareExpansion": { type: "number", topLevelKey: "reframe", min: 0, max: 1, label: "text-safe crop expansion" },
	"reframe.expandedFillMode": {
		type: "enum",
		topLevelKey: "reframe",
		enumValues: ["blur", "black"],
		label: "expanded fill mode",
	},
	"reframe.trackingSpeed": { type: "number", topLevelKey: "reframe", min: 0, max: 1, label: "tracking speed" },
	"reframe.smoothing": { type: "number", topLevelKey: "reframe", min: 0, max: 1, label: "tracking smoothing" },
	"reframe.centerBias": { type: "number", topLevelKey: "reframe", min: 0, max: 1, label: "center bias" },
	"reframe.jitterThreshold": { type: "number", topLevelKey: "reframe", min: 0, max: 1, label: "jitter threshold" },

	// ── AI social copy ──
	"aiSettings.tone": {
		type: "enum",
		topLevelKey: "aiSettings",
		enumValues: ["professional", "casual", "witty", "inspirational", "educational", "bold", "friendly"],
		label: "copy tone",
	},
	"aiSettings.length": {
		type: "enum",
		topLevelKey: "aiSettings",
		enumValues: ["short", "medium", "long"],
		label: "copy length",
	},
	"aiSettings.language": {
		type: "enum",
		topLevelKey: "aiSettings",
		enumValues: ["en", "es", "fr", "hi", "it", "ja", "pt", "zh"],
		label: "copy language",
	},
	"aiSettings.hashtagCount": { type: "number", topLevelKey: "aiSettings", min: 0, max: 30, label: "hashtag count" },
	"aiSettings.includeEmojis": { type: "boolean", topLevelKey: "aiSettings", label: "include emojis" },
	"aiSettings.includeCTA": { type: "boolean", topLevelKey: "aiSettings", label: "include call-to-action" },
	"aiSettings.minChars": { type: "number", topLevelKey: "aiSettings", min: 0, max: 5000, label: "minimum characters" },
	"aiSettings.maxChars": { type: "number", topLevelKey: "aiSettings", min: 0, max: 5000, label: "maximum characters" },

	// ── Generate section — output quality and (legacy) reframe knobs.
	//    The selected group's assigned templates *are* the run. Do not write
	//    `bulkGenerate.templatesByRatio` here (that is a group slot; use
	//    pipeline_set_generate_section / pipeline_set_template_group).
	//    `bulkGenerate.reframe.targetRatios` is kept so old clients can still
	//    store a hint list; generate ignores it. `exportRatios` is an alias. ──
	"bulkGenerate.reframe.enabled": { type: "boolean", topLevelKey: "bulkGenerate", label: "Generate auto-reframe" },
	"bulkGenerate.reframe.targetRatios": {
		type: "string[]",
		topLevelKey: "bulkGenerate",
		label:
			"Legacy Generate aspect-ratio hint list (ignored by generate_run; the selected group's assigned templates are the run)",
	},
	"bulkGenerate.reframe.outputQuality": {
		type: "enum",
		topLevelKey: "bulkGenerate",
		enumValues: ["4k", "1440p", "1080p", "720p", "auto"],
		label:
			"Generate output resolution (auto≈1080p; 720p=fast preview, 1080p=social default, 1440p/4k=hero, slower + larger). Bitrate auto-scales to the resolution and the encoder steps down gracefully if the device can't handle the requested size",
	},
	"bulkGenerate.reframe.followSubject": { type: "boolean", topLevelKey: "bulkGenerate", label: "Generate subject tracking" },
	"bulkGenerate.reframe.forceZoomedOut": { type: "boolean", topLevelKey: "bulkGenerate", label: "Generate force zoom-out" },
	"bulkGenerate.reframe.padding": { type: "number", topLevelKey: "bulkGenerate", min: 0, max: 1, label: "Generate reframe padding" },
	"bulkGenerate.reframe.textAwareExpansion": { type: "number", topLevelKey: "bulkGenerate", min: 0, max: 1, label: "Generate text-safe crop expansion" },
	"bulkGenerate.reframe.expandedFillMode": {
		type: "enum",
		topLevelKey: "bulkGenerate",
		enumValues: ["blur", "black"],
		label: "Generate expanded fill mode",
	},
	"bulkGenerate.reframe.trackingSpeed": { type: "number", topLevelKey: "bulkGenerate", min: 0, max: 1, label: "Generate tracking speed" },
	"bulkGenerate.reframe.smoothing": { type: "number", topLevelKey: "bulkGenerate", min: 0, max: 1, label: "Generate tracking smoothing" },
	"bulkGenerate.reframe.centerBias": { type: "number", topLevelKey: "bulkGenerate", min: 0, max: 1, label: "Generate center bias" },
	"bulkGenerate.reframe.jitterThreshold": { type: "number", topLevelKey: "bulkGenerate", min: 0, max: 1, label: "Generate jitter threshold" },
	"bulkGenerate.exportRatios": {
		type: "string[]",
		topLevelKey: "bulkGenerate",
		label:
			"Generate aspect ratios (alias for bulkGenerate.reframe.targetRatios; e.g. 9:16, 16:9)",
	},
	// `inputMode` and `trackCount` belonged to the retired slide planner. There is
	// no separate CSV-vs-clips mode now — one Merge Data table always drives the
	// run, and `clipMatch.expand` is the only choice left about it.
	"bulkGenerate.clipMatch.expand": {
		type: "enum",
		topLevelKey: "bulkGenerate",
		enumValues: ["rows", "clips×rows"],
		label:
			"Generate expansion ('rows' = one video per Merge Data row; 'clips×rows' = every liked clip against every row)",
	},
	"bulkGenerate.clipMatch.defaultClipId": {
		type: "string",
		topLevelKey: "bulkGenerate",
		label: "Generate fallback liked clip for media fields a row leaves empty",
	},

	"agent.enabled": { type: "boolean", topLevelKey: "agent", label: "Auto generation" },
	"agent.ideasPerRun": {
		type: "number",
		topLevelKey: "agent",
		min: 1,
		max: 20,
		label: "legacy alias of brandIdeasPerRun",
	},
	"agent.brandIdeasPerRun": {
		type: "number",
		topLevelKey: "agent",
		min: 0,
		max: 20,
		label: "own-brand ideas per Auto generation run (documents first, then footage)",
	},
	"agent.timezone": { type: "string", topLevelKey: "agent", label: "generation timezone" },
	"agent.activeDays": { type: "string[]", topLevelKey: "agent", label: "generation active weekdays" },
	"agent.publish": {
		type: "enum",
		topLevelKey: "agent",
		enumValues: ["review", "post_now", "next_slot", "scheduled_for"],
		label: "auto-posting mode",
	},
	"agent.autoApprove": { type: "boolean", topLevelKey: "agent", label: "auto-posting auto-approve" },
	"agent.accountIds": { type: "string[]", topLevelKey: "agent", label: "auto-posting accounts" },
	"agent.delayDays": { type: "number", topLevelKey: "agent", label: "auto-posting delay days" },
	"agent.delayHours": { type: "number", topLevelKey: "agent", label: "auto-posting delay hours" },
	"agent.notes": { type: "string", topLevelKey: "agent", label: "generation notes" },
	"agent.claimStrength": {
		type: "number",
		topLevelKey: "agent",
		min: 1,
		max: 5,
		label: "claim strength (1 most careful – 5 boldest)",
	},
	"agent.joinedClipIdeas": {
		type: "boolean",
		topLevelKey: "agent",
		label: "joined clip ideas (one hook + body + payoff idea per video, from different places in it)",
	},
	"agent.cardIdeas": {
		type: "boolean",
		topLevelKey: "agent",
		label: "clip ideas from cards (brand ideas are put together from the file's cards and their links; faster, without the detector's quality passes)",
	},
	"agent.style": {
		type: "string",
		topLevelKey: "agent",
		label: "video style the Director uses (a style id such as testimonial-stack or three-reasons, a saved style's id, or auto to let it choose)",
	},
	"agent.savedStyles": {
		type: "string[]",
		topLevelKey: "agent",
		label: "saved video styles, each a JSON string {name, summary, slots:[{role, brief, fills, evidence}]}",
	},
	"agent.narrateSlides": {
		type: "boolean",
		topLevelKey: "agent",
		label: "narrate slides",
	},
	"agent.karaokeCaptions": {
		type: "boolean",
		topLevelKey: "agent",
		label: "karaoke captions",
	},
	"agent.karaoke.enabled": {
		type: "boolean",
		topLevelKey: "agent",
		label: "karaoke captions",
	},
	"agent.karaoke.presetId": {
		type: "string",
		topLevelKey: "agent",
		label: "karaoke preset",
	},
	"agent.karaoke.animationStyle": {
		type: "string",
		topLevelKey: "agent",
		label: "karaoke animation",
	},
	"agent.karaoke.textColor": {
		type: "string",
		topLevelKey: "agent",
		label: "karaoke text color",
	},
	"agent.karaoke.highlightColor": {
		type: "string",
		topLevelKey: "agent",
		label: "karaoke highlight color",
	},
	"agent.karaoke.backgroundColor": {
		type: "string",
		topLevelKey: "agent",
		label: "karaoke background color",
	},
	"agent.karaoke.backgroundOpacity": {
		type: "number",
		topLevelKey: "agent",
		min: 0,
		max: 1,
		label: "karaoke background opacity",
	},
	"agent.karaoke.fontScale": {
		type: "number",
		topLevelKey: "agent",
		min: 0.5,
		max: 2,
		label: "karaoke font scale",
	},
	"agent.karaoke.fontFamily": {
		type: "string",
		topLevelKey: "agent",
		label: "karaoke font",
	},
	"agent.posting.enabled": { type: "boolean", topLevelKey: "agent", label: "Auto posting" },
	"agent.posting.timezone": { type: "string", topLevelKey: "agent", label: "auto-posting timezone" },
	"agent.posting.activeDays": {
		type: "string[]",
		topLevelKey: "agent",
		label: "auto-posting active weekdays",
	},
	"agent.posting.publish": {
		type: "enum",
		topLevelKey: "agent",
		enumValues: ["review", "post_now", "next_slot", "scheduled_for"],
		label: "auto-posting mode",
	},
	"agent.posting.autoApprove": {
		type: "boolean",
		topLevelKey: "agent",
		label: "auto-posting auto-approve",
	},
	"agent.posting.accountIds": {
		type: "string[]",
		topLevelKey: "agent",
		label: "auto-posting accounts",
	},
	"agent.posting.delayDays": {
		type: "number",
		topLevelKey: "agent",
		label: "auto-posting delay days",
	},
	"agent.posting.delayHours": {
		type: "number",
		topLevelKey: "agent",
		label: "auto-posting delay hours",
	},
};

export interface CoerceOk {
	ok: true;
	path: string;
	spec: SettingSpec;
	value: number | boolean | string | string[];
}
export interface CoerceErr {
	ok: false;
	error: string;
}

/** Validate a dot-path against the allowlist and coerce `raw` to its type. */
export function coercePipelineSetting(path: string, raw: unknown): CoerceOk | CoerceErr {
	const spec = PIPELINE_SETTING_ALLOWLIST[path];
	if (!spec) {
		return { ok: false, error: `"${path}" isn't a changeable pipeline setting.` };
	}

	switch (spec.type) {
		case "number": {
			const n = typeof raw === "number" ? raw : Number(String(raw).trim());
			if (!Number.isFinite(n)) return { ok: false, error: `${spec.label} needs a number.` };
			if (spec.min != null && n < spec.min) return { ok: false, error: `${spec.label} must be ≥ ${spec.min}.` };
			if (spec.max != null && n > spec.max) return { ok: false, error: `${spec.label} must be ≤ ${spec.max}.` };
			return { ok: true, path, spec, value: n };
		}
		case "boolean": {
			let b: boolean;
			if (typeof raw === "boolean") b = raw;
			else {
				const s = String(raw).trim().toLowerCase();
				if (["true", "yes", "on", "1", "enable", "enabled"].includes(s)) b = true;
				else if (["false", "no", "off", "0", "disable", "disabled"].includes(s)) b = false;
				else return { ok: false, error: `${spec.label} needs on/off.` };
			}
			return { ok: true, path, spec, value: b };
		}
		case "enum": {
			const s = String(raw).trim();
			const match = (spec.enumValues ?? []).find((v) => v.toLowerCase() === s.toLowerCase());
			if (!match) {
				return { ok: false, error: `${spec.label} must be one of: ${(spec.enumValues ?? []).join(", ")}.` };
			}
			return { ok: true, path, spec, value: match };
		}
		case "string[]": {
			const arr = Array.isArray(raw)
				? raw.map((x) => String(x).trim())
				: String(raw)
						.split(",")
						.map((x) => x.trim())
						.filter(Boolean);
			return { ok: true, path, spec, value: arr };
		}
		default: {
			return { ok: true, path, spec, value: String(raw).trim() };
		}
	}
}

/** A compact list of allowed paths + types for the interpreter prompt. */
export function describeAllowedPaths(): string {
	return Object.entries(PIPELINE_SETTING_ALLOWLIST)
		.map(([path, spec]) => {
			const t = spec.type === "enum" ? (spec.enumValues ?? []).join("|") : spec.type;
			return `${path}=<${t}>`;
		})
		.join(", ");
}

/** Deep-set a dot-path on a (cloned) object, returning the new object. */
export function deepSetPath<T extends Record<string, unknown>>(
	obj: T,
	path: string,
	value: unknown,
): T {
	const parts = path.split(".");
	const next = { ...(obj ?? {}) } as Record<string, unknown>;
	let cursor = next;
	for (let i = 0; i < parts.length - 1; i++) {
		const key = parts[i];
		cursor[key] = { ...((cursor[key] as Record<string, unknown>) ?? {}) };
		cursor = cursor[key] as Record<string, unknown>;
	}
	cursor[parts[parts.length - 1]] = value;
	return next as T;
}

/** Read a dot-path's current value (for prev/revert). */
export function deepGetPath(obj: Record<string, unknown> | undefined, path: string): unknown {
	if (!obj) return undefined;
	const parts = path.split(".");
	let cursor: unknown = obj;
	for (const key of parts) {
		if (cursor == null || typeof cursor !== "object") return undefined;
		cursor = (cursor as Record<string, unknown>)[key];
	}
	return cursor;
}
