/**
 * `provider: "heygen" | "higgsfield"` on a generation tool: the call runs in the person's own
 * AI account, with their own key and balance, instead of on our engines.
 *
 * Pure: which tools take it, which ids mean it, and how a tool's own arguments are laid onto a
 * model's fields. The call itself is `runToolOnAccount` (tools/ai-accounts.ts), reached from
 * the top of the relay (relay.ts), so every way a tool is called goes through it.
 *
 * Only an explicit `provider` sends work to an account: leaving it out, or `auto`, never does.
 */

import type { ProviderModel } from "@/lib/generators/types";

/** The AI accounts a tool can name. The registry (lib/generators/registry.ts) is the list; a test keeps the two the same. */
export const ACCOUNT_PROVIDER_IDS = ["heygen", "higgsfield"] as const;

/** The generation tools that take an AI account as `provider`. */
export const ACCOUNT_PROVIDER_TOOLS: readonly string[] = ["editor_generate_image", "editor_animate_image", "editor_animate_scene"];

/** The schema text for `model` and `input` on those tools. One copy, to keep tools/list small. */
export const ACCOUNT_MODEL_ARG = {
	type: "string",
	description: "With provider heygen or higgsfield: a model id from ai_account op models.",
} as const;
export const ACCOUNT_INPUT_ARG = {
	type: "object",
	additionalProperties: true,
	description: "With provider heygen or higgsfield: more of the model's fields by key.",
} as const;

/** The AI account this call names, or null when it runs on our own engines. */
export function accountProviderOf(tool: string, args: Record<string, unknown> | null | undefined): string | null {
	if (!ACCOUNT_PROVIDER_TOOLS.includes(tool)) return null;
	const raw = typeof args?.provider === "string" ? args.provider.trim().toLowerCase() : "";
	return (ACCOUNT_PROVIDER_IDS as readonly string[]).includes(raw) ? raw : null;
}

const SHAPE_RATIO: Record<string, string> = { portrait: "9:16", square: "1:1", landscape: "16:9" };

const text = (v: unknown): string => (typeof v === "string" ? v.trim() : "");

export type AccountInput = { ok: true; input: Record<string, unknown> } | { ok: false; problem: string };

/**
 * The model's input for a call: `input` as given, then the tool's own arguments laid onto the
 * fields `input` left empty. The words go to the model's prompt field, the picture to its image
 * field, the shape to its aspect ratio and the seconds to its duration, each only where the
 * model has such a field and takes that value. The adapter's own check then says what is
 * missing or wrong.
 */
export function accountRequestInput(tool: string, args: Record<string, unknown>, model: Pick<ProviderModel, "fields">): AccountInput {
	const given = args.input;
	if (given !== undefined && (given === null || typeof given !== "object" || Array.isArray(given))) {
		return { ok: false, problem: '"input" must be an object: the model\'s field values by key.' };
	}
	const input: Record<string, unknown> = { ...((given as Record<string, unknown> | undefined) ?? {}) };
	const empty = (key: string) => input[key] === undefined || input[key] === null || input[key] === "";
	const field = (key: string) => model.fields.find((f) => f.key === key);
	const animates = tool !== "editor_generate_image";

	// The words.
	const style = text(args.style);
	const said = animates ? text(args.motionPrompt) || text(args.prompt) : text(args.prompt);
	const words = said && style && !animates ? `${said}, ${style}` : said;
	if (words) {
		const keys = animates ? ["motion_prompt", "prompt"] : ["prompt"];
		const target = keys.map(field).find((f) => f && (f.type === "text" || f.type === "textarea"));
		if (target && empty(target.key)) input[target.key] = words;
	}
	const script = text(args.script);
	if (script && field("script") && empty("script")) input.script = script;

	// The picture: an address the vendor can fetch. A mediaId means nothing to them.
	const picture = text(animates ? args.image : args.referenceImage);
	if (picture) {
		const images = model.fields.filter((f) => f.type === "image");
		const target = images.find((f) => f.required) ?? images[0];
		if (target && empty(target.key)) {
			if (!/^https:\/\//i.test(picture)) {
				return { ok: false, problem: "With an AI account as provider, the picture must be a public https URL (a library file's url), not a mediaId." };
			}
			input[target.key] = picture;
		}
	}

	// The shape, where the model offers that ratio.
	const ratio = SHAPE_RATIO[text(args.shape).toLowerCase()];
	const aspect = field("aspect_ratio");
	if (ratio && aspect && empty("aspect_ratio") && aspect.options?.some((o) => o.value === ratio)) input.aspect_ratio = ratio;

	// The seconds, where the model takes that many.
	const seconds = typeof args.durationSec === "number" && Number.isFinite(args.durationSec) ? args.durationSec : null;
	const duration = field("duration");
	if (animates && seconds !== null && duration && empty("duration")) {
		if (duration.options) {
			const hit = duration.options.find((o) => Number(o.value) === seconds);
			if (hit) input.duration = hit.value;
		} else if (duration.type === "number" && seconds >= (duration.min ?? 0) && seconds <= (duration.max ?? Number.POSITIVE_INFINITY)) {
			input.duration = seconds;
		}
	}
	return { ok: true, input };
}
