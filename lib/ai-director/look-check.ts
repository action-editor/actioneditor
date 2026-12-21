/**
 * The tab Director looks at what it made. After a step that changes what the
 * video shows, a frame of the canvas is rendered the way the export draws it
 * and shown to the picture model with what the person asked; it answers
 * whether the frame is right and, if not, what to fix. In the Claude artifact
 * the picture model is Claude itself (lib/llm/backends/claude-plan-backend.ts:
 * pictures go with the question), so Claude judges its own edit: a lower third
 * came out too small to read and pressed against the caption, and the reply
 * said it was done (2026-12-20).
 *
 * The agent loop (agent-loop.ts) runs it once per message, then gives the
 * Director a step or two to fix what it found. Never for a model running in
 * this browser: a picture model there is a large download and slow.
 */

/** Tools whose result is seen on the canvas. */
export const LOOK_TOOLS: ReadonlySet<string> = new Set([
	"editor_add_text",
	"editor_set_text",
	"editor_edit_clip",
	"editor_add_media",
	"editor_add_svg",
	"editor_add_shape",
	"editor_add_captions",
	"editor_captions_from_audio",
	"editor_set_crop",
	"editor_set_motion",
	"editor_animate_text",
	"editor_set_props",
	"editor_set_look",
	"editor_set_effects",
	"editor_set_mask",
	"editor_set_keyframes",
	"editor_set_motion_path",
	"editor_set_project",
	"editor_add_lottie",
	"editor_add_particle",
	"editor_add_scene3d",
	"editor_add_object3d",
	"template_component_insert",
	"translate",
]);

/** Fix steps the Director may take after a look found a problem. */
export const LOOK_FIX_STEPS = 2;

/** Looks at most: the first, and one more after a fix to see that it worked. Each is one Claude call with the frames. */
export const LOOK_ROUNDS = 2;

/** One step the loop ran: its tool, its arguments and what came back. */
export interface LookStep {
	tool: string;
	ok: boolean;
	args: Record<string, unknown>;
	detail: string;
}

function num(v: unknown): number | null {
	return typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : null;
}

function field(text: string, name: string): number | null {
	const m = new RegExp(`"${name}"\\s*:\\s*([0-9]+(?:\\.[0-9]+)?)`).exec(text);
	return m ? Number(m[1]) : null;
}

/**
 * The times to look at: the middle of what the last canvas steps placed (their
 * start and duration, from the result or the arguments), at most two, the
 * latest first. A step with no time (the project's size, a translation) is
 * looked at one second in. Empty when no step changed the canvas.
 */
export function lookTimes(steps: readonly LookStep[]): number[] {
	const times: number[] = [];
	for (const step of [...steps].reverse()) {
		if (!step.ok || !LOOK_TOOLS.has(step.tool)) continue;
		const start = field(step.detail, "start") ?? num(step.args.start) ?? num(step.args.startTime);
		const duration = field(step.detail, "duration") ?? num(step.args.duration);
		const t = start === null ? 1 : start + Math.min(duration ?? 2, 10) / 2;
		const at = Math.round(t * 10) / 10;
		if (!times.some((x) => Math.abs(x - at) < 0.5)) times.push(at);
		if (times.length === 2) break;
	}
	return times;
}

const LOOK_SYSTEM =
	"You check a frame of a short video that an editor just changed for a user. Judge only what you see. A problem is something a viewer would notice: text too small to read on a phone, text or graphics overlapping each other, anything cut off at the edge or off the frame, text hard to read against what is behind it, or what the user asked for not visible at all. Style choices the user did not ask about are not problems.";

const LOOK_SCHEMA = {
	type: "object",
	properties: {
		ok: { type: "boolean" },
		problems: { type: ["string", "null"] },
	},
	required: ["ok", "problems"],
	additionalProperties: false,
} as const;

/** The verdict: null when the frames look right (or could not be looked at), else what to fix in plain words. */
export function lookVerdict(text: string): string | null {
	try {
		const raw = JSON.parse(text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "")) as { ok?: unknown; problems?: unknown };
		if (raw.ok === true) return null;
		const problems = typeof raw.problems === "string" ? raw.problems.trim() : "";
		return problems || null;
	} catch {
		return null;
	}
}

/**
 * Render the canvas at `times` and ask the picture model whether the frames
 * show what `message` asked for. What to fix, or null when they look right or
 * the look could not run (a frame that would not render, no picture model):
 * a failed look never stops the turn.
 */
export async function lookAtResult(message: string, steps: string, times: readonly number[], signal?: AbortSignal): Promise<string | null> {
	if (!times.length) return null;
	try {
		const { defaultMcpRelayHandlers } = await import("@/packages/actioneditor-editor/services/mcp-relay-handlers");
		const jpegs: ArrayBuffer[] = [];
		for (const time of times) {
			const still = (await defaultMcpRelayHandlers.editor_render_preview({ time, format: "jpg", width: 768 }, () => {}, signal)) as { imageUrl?: string };
			if (!still.imageUrl) return null;
			try {
				jpegs.push(await (await fetch(still.imageUrl)).arrayBuffer());
			} finally {
				if (still.imageUrl.startsWith("blob:")) URL.revokeObjectURL(still.imageUrl);
			}
		}
		const { withPictureModel } = await import("@/packages/actioneditor-editor/services/browser-understand");
		const text = await withPictureModel(
			() => {},
			"director look check",
			(ask) =>
				ask({
					system: LOOK_SYSTEM,
					prompt: `The user asked: ${message}\n\nThe editor did:\n${steps.slice(0, 3000)}\n\n${times.length === 1 ? `The picture is the video at ${times[0]} s.` : `The pictures are the video at ${times.join(" s and ")} s.`} Does it show what the user asked for, without a problem a viewer would notice? Reply with JSON: ok true when it does; otherwise ok false and problems naming each problem and the change that fixes it (for example "the name is too small: make it about twice as big").`,
					schema: LOOK_SCHEMA as unknown as Record<string, unknown>,
					images: jpegs,
					maxTokens: 300,
					temperature: 0,
				}),
			signal,
		);
		return lookVerdict(text);
	} catch (err) {
		if (signal?.aborted) throw err;
		return null;
	}
}
