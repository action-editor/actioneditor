/**
 * lib/mcp/validate-args.ts — Check a tool call's arguments against its
 * inputSchema before it runs, and hand back a corrected call when it is close.
 *
 * A large model reads "mergeKey is not a field, use key" from a skill. A small
 * model does not read the skill, sends `mergeKey`, gets an opaque error and
 * retries the same call. So the server does three things:
 *
 *   1. Coerce types the way ajv can ("3" → 3, "true" → true).
 *   2. Rename a top-level key that is a near miss of a declared property
 *      (edit distance ≤ 2, plus the known aliases below) when the declared
 *      key is absent.
 *   3. Snap an enum value to the declared spelling (case, separators, and the
 *      quality-tier aliases) when it is a near miss.
 *
 * What was corrected comes back in `corrections` so the route can say so in
 * the result, and a rejected call carries `retry` — the closest valid-looking
 * call — so the model's next turn is a copy, not a reasoning step.
 */

import Ajv2020, { type ValidateFunction } from "ajv/dist/2020";
import type { JsonSchema, ToolDef } from "./types";

const ajv = new Ajv2020({
	strict: false,
	allErrors: true,
	coerceTypes: true,
	useDefaults: false,
});
const cache = new Map<string, ValidateFunction | null>();

/** Argument names agents reach for that mean a declared one. */
const KEY_ALIASES: Record<string, string> = {
	mergeKey: "key",
	merge_key: "key",
	template_id: "templateId",
	pipeline_id: "pipelineId",
	project_id: "projectId",
	job_id: "jobId",
	clip_id: "clipId",
	track_id: "trackId",
	session_id: "sessionId",
	voice_id: "voiceId",
	media_id: "mediaId",
	query: "q",
	waypoints: "path",
	url: "src",
	videoUrl: "src",
	imageUrl: "src",
};

/** Arguments no tool takes any more; sent by an older agent, they are dropped. */
const RETIRED_KEYS = new Set(["projectId", "project_id", "projectIds", "project_ids"]);
/**
 * Arguments a tool gave up whose presence the relay answers itself (lib/mcp/
 * image-provider-rule.ts wantsImageEdit: editor_generate_image no longer edits
 * a picture). Compared without case or separators. They are never renamed to a
 * near-miss key: `restyle: true` once became `style: "true"` and drew a picture.
 */
const REFUSED_BY_RELAY_KEYS = new Set(["restyle", "initimage"]);

/** Enum spellings agents reach for that mean a declared one. */
const ENUM_ALIASES: Record<string, string> = {
	fast: "draft",
	full: "standard",
	high: "final",
	best: "final",
	low: "draft",
	medium: "standard",
	normal: "standard",
	vertical: "portrait",
	horizontal: "landscape",
	squared: "square",
};

export interface ArgCorrection {
	kind: "renamed" | "coerced" | "enum" | "dropped";
	from: string;
	to: string;
	/** The argument the correction applied to. */
	key: string;
}

export interface ValidatedArgs {
	ok: true;
	args: Record<string, unknown>;
	corrections: ArgCorrection[];
}

export interface RejectedArgs {
	ok: false;
	/** One line per problem, in the words the model needs to fix it. */
	problems: string[];
	/** Fields the schema requires that the call did not carry. */
	missing: string[];
	/** The closest call we could build; still missing the fields in `missing`. */
	retry: { tool: string; args: Record<string, unknown> };
	corrections: ArgCorrection[];
}

function levenshtein(a: string, b: string): number {
	if (a === b) return 0;
	const m = a.length;
	const n = b.length;
	if (!m) return n;
	if (!n) return m;
	let prev = Array.from({ length: n + 1 }, (_, i) => i);
	for (let i = 1; i <= m; i++) {
		const cur = [i];
		for (let j = 1; j <= n; j++) {
			cur[j] = Math.min(
				prev[j] + 1,
				cur[j - 1] + 1,
				prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1),
			);
		}
		prev = cur;
	}
	return prev[n];
}

const normalizeToken = (s: string) =>
	s.toLowerCase().replace(/[\s_\-.]/g, "");

function getValidator(tool: ToolDef): ValidateFunction | null {
	if (cache.has(tool.name)) return cache.get(tool.name) ?? null;
	try {
		const v = ajv.compile(tool.inputSchema);
		cache.set(tool.name, v);
		return v;
	} catch (err) {
		console.error(`[mcp] failed to compile inputSchema for ${tool.name}:`, err);
		cache.set(tool.name, null);
		return null;
	}
}

/**
 * An undeclared `mode` whose value names a declared boolean means that flag:
 * `mode: "removeBackground"` on editor_generate_image is `removeBackground:
 * true`. Any other `mode` value is left as sent.
 */
function fixModeFlag(
	schema: JsonSchema,
	args: Record<string, unknown>,
	corrections: ArgCorrection[],
) {
	const props = schema.properties as Record<string, { type?: unknown }> | undefined;
	if (!props || schema.additionalProperties === true || "mode" in props) return;
	const value = args.mode;
	if (typeof value !== "string") return;
	const wanted = normalizeToken(value);
	const flag = Object.keys(props).find(
		(k) => props[k]?.type === "boolean" && normalizeToken(k) === wanted,
	);
	if (!flag || args[flag] !== undefined) return;
	args[flag] = true;
	delete args.mode;
	corrections.push({ kind: "renamed", from: `mode: ${value}`, to: `${flag}: true`, key: flag });
}

/** Rename near-miss top-level keys in place. */
function fixKeys(
	schema: JsonSchema,
	args: Record<string, unknown>,
	corrections: ArgCorrection[],
) {
	const props = schema.properties;
	if (!props || schema.additionalProperties === true) return;
	const known = Object.keys(props);
	for (const key of Object.keys(args)) {
		if (key in props) continue;
		if (REFUSED_BY_RELAY_KEYS.has(key.toLowerCase().replace(/[^a-z]/g, ""))) continue;
		// Projects were removed: a project id sent by an older agent is dropped,
		// and never taken for a near-miss of another id argument.
		if (RETIRED_KEYS.has(key)) {
			if (KEY_ALIASES[key] && KEY_ALIASES[key] in props) {
				// e.g. project_id on a tool that still declares projectId.
			} else if ("saveToLibrary" in props && args.saveToLibrary === undefined && args[key]) {
				// On these tools a project id only ever meant "file it in the library too".
				delete args[key];
				args.saveToLibrary = true;
				corrections.push({ kind: "renamed", from: key, to: "saveToLibrary: true", key: "saveToLibrary" });
				continue;
			} else {
				delete args[key];
				corrections.push({ kind: "dropped", from: key, to: "(projects were removed)", key });
				continue;
			}
		}
		let target = KEY_ALIASES[key];
		if (!target || !(target in props)) {
			target = "";
			if (key.length >= 4) {
				let best = 3;
				for (const k of known) {
					const d = levenshtein(key.toLowerCase(), k.toLowerCase());
					if (d < best) {
						best = d;
						target = k;
					}
				}
			}
		}
		if (!target || target === key || args[target] !== undefined) continue;
		// Two words, not a misspelling: `mode: "restyle"` on a tool that declares `model`
		// stays a mode (the relay reads it), never a model id.
		if (key.toLowerCase() === "mode" && target === "model") continue;
		args[target] = args[key];
		delete args[key];
		corrections.push({ kind: "renamed", from: key, to: target, key: target });
	}
}

/**
 * Drop a top-level `null` for a property that is not declared nullable. A
 * read → write round trip (a link read back has `visitTtl: null`) otherwise fails
 * on a field the caller never meant to set.
 */
function dropNulls(
	schema: JsonSchema,
	args: Record<string, unknown>,
	corrections: ArgCorrection[],
) {
	const props = schema.properties as
		| Record<string, { type?: unknown; nullable?: boolean; enum?: unknown[] }>
		| undefined;
	if (!props) return;
	for (const [key, def] of Object.entries(props)) {
		if (args[key] !== null) continue;
		const types = Array.isArray(def?.type) ? def.type : def?.type ? [def.type] : [];
		const nullable =
			def?.nullable === true ||
			types.includes("null") ||
			(Array.isArray(def?.enum) && def.enum.includes(null)) ||
			types.length === 0;
		if (nullable) continue;
		delete args[key];
		corrections.push({ kind: "dropped", from: "null", to: "(omitted)", key });
	}
}

/** Snap near-miss enum values in place (top-level string properties only). */
function fixEnums(
	schema: JsonSchema,
	args: Record<string, unknown>,
	corrections: ArgCorrection[],
) {
	const props = schema.properties as
		| Record<string, { enum?: unknown[]; type?: unknown; anyOf?: Array<{ enum?: unknown[]; pattern?: unknown }> }>
		| undefined;
	if (!props) return;
	for (const [key, def] of Object.entries(props)) {
		const value = args[key];
		if (typeof value !== "string") continue;
		// "One of these names, or a registered id" (`anyOf [{enum}, {pattern}]`):
		// repair toward the names unless the value is already a well-formed id.
		const branches = Array.isArray(def?.anyOf) ? def.anyOf : [];
		const listed = Array.isArray(def?.enum) ? def.enum : branches.find((b) => Array.isArray(b?.enum))?.enum;
		if (!Array.isArray(listed)) continue;
		if (
			branches.some((b) => {
				if (typeof b?.pattern !== "string") return false;
				try {
					return new RegExp(b.pattern).test(value);
				} catch {
					return false;
				}
			})
		)
			continue;
		const options = listed.filter((e): e is string => typeof e === "string");
		if (!options.length || options.includes(value)) continue;
		const wanted = normalizeToken(value);
		let hit = options.find((o) => normalizeToken(o) === wanted);
		if (!hit && ENUM_ALIASES[wanted] && options.includes(ENUM_ALIASES[wanted]))
			hit = ENUM_ALIASES[wanted];
		if (!hit) {
			let best = 3;
			for (const o of options) {
				const d = levenshtein(wanted, normalizeToken(o));
				if (d < best && o.length >= 4) {
					best = d;
					hit = o;
				}
			}
		}
		if (!hit) continue;
		args[key] = hit;
		corrections.push({ kind: "enum", from: value, to: hit, key });
	}
}

/**
 * Validate and repair `rawArgs` for `tool`. Never throws; a schema that will
 * not compile passes the call through untouched.
 */
export function validateToolArgs(
	tool: ToolDef,
	rawArgs: Record<string, unknown>,
): ValidatedArgs | RejectedArgs {
	const args: Record<string, unknown> =
		rawArgs && typeof rawArgs === "object"
			? (structuredClone(rawArgs) as Record<string, unknown>)
			: {};
	const corrections: ArgCorrection[] = [];
	fixModeFlag(tool.inputSchema, args, corrections);
	fixKeys(tool.inputSchema, args, corrections);
	dropNulls(tool.inputSchema, args, corrections);
	fixEnums(tool.inputSchema, args, corrections);

	const validate = getValidator(tool);
	if (!validate) return { ok: true, args, corrections };

	const before = JSON.stringify(args);
	const valid = validate(args);
	// ajv coerced in place; report what changed at the top level.
	if (JSON.stringify(args) !== before) {
		for (const key of Object.keys(args)) {
			const was = (rawArgs as Record<string, unknown>)[key];
			if (was !== undefined && typeof was !== typeof args[key]) {
				corrections.push({
					kind: "coerced",
					from: String(was),
					to: String(args[key]),
					key,
				});
			}
		}
	}
	if (valid) return { ok: true, args, corrections };

	const problems: string[] = [];
	const missing: string[] = [];
	for (const err of validate.errors ?? []) {
		if (err.keyword === "required") {
			const field = String(
				(err.params as { missingProperty?: string }).missingProperty ?? "",
			);
			if (field) missing.push(field);
			const where = err.instancePath ? `${err.instancePath.slice(1)}.` : "";
			problems.push(`${where}${field} is required`);
			continue;
		}
		const path = err.instancePath ? err.instancePath.slice(1).replace(/\//g, ".") : "(root)";
		const allowed = (err.params as { allowedValues?: unknown[] }).allowedValues;
		problems.push(
			allowed
				? `${path} must be one of ${allowed.map(String).join(" | ")}`
				: `${path} ${err.message ?? "is invalid"}`,
		);
	}
	return {
		ok: false,
		problems: Array.from(new Set(problems)),
		missing: Array.from(new Set(missing)),
		retry: { tool: tool.name, args },
		corrections,
	};
}

/** The text block the route appends when a call was repaired on the way in. */
export function describeCorrections(corrections: ArgCorrection[]): string | null {
	if (!corrections.length) return null;
	const lines = corrections.map((c) =>
		c.kind === "renamed"
			? `argument "${c.from}" was read as "${c.to}"`
			: c.kind === "enum"
				? `${c.key}: "${c.from}" was read as "${c.to}"`
				: c.kind === "dropped"
					? c.from === "null"
						? `${c.key}: null was ignored (omit the field to leave it unchanged)`
						: `${c.key} was ignored: projects were removed, files go to your one library`
					: `${c.key}: ${c.from} was read as ${c.to}`,
	);
	return `Corrected arguments (use these spellings next time): ${lines.join("; ")}.`;
}
