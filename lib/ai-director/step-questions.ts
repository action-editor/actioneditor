/**
 * What the Director asks a model about a person's message, apart from the loop
 * that acts on the answers (agent-loop.ts). The quality test of a model a
 * person added themselves (lib/browser-ai/own-model-test.ts) puts the same
 * questions to it, so a model is not failed, or passed, on other words.
 */

import type { StructuredOpts } from "./structured";

export const PICK_SYSTEM =
	"You are the AI Director inside Action Editor. Choose the one tool that does what the user asked, or none when a detail is missing. Reply with JSON only.";

export const ARGS_SYSTEM =
	"You fill in one tool's arguments from the user's words and the notes. Use ids from the notes; never invent a fileId, pipelineId, or url. Reply with JSON only.";

export interface StepsSoFar {
	/** The open project with what the steps changed marked in it (timeline-since.ts), or "". */
	timeline: string;
	message: string;
	/** A line for each step: its tool, what it was given and what came back. */
	done: readonly string[];
	/** The tools the next step may use, and what the model is told about them. */
	tools: readonly string[];
	toolNotes: string;
	/** In place of the notes: every question of the turn begins with this (open-video-questions.ts). */
	desk?: string;
}

/** "Nothing", as models write it out in the languages the app speaks. */
const NOTHING =
	"null|none|nothing|nil|undefined|n/a|ninguno|ninguna|nada|rien|aucun|aucune|nenhum|nenhuma|niente|nessuno|nessuna|कुछ नहीं|कुछ भी नहीं|なし|無し|ありません|无|無|没有|沒有";
const NOTHING_LEFT = new RegExp(
	// The word alone, or with a reason behind it: "None - the title is red now". Not "None of the captions are red yet".
	`^(?:${NOTHING})(?:$|\\s*[-–—:;,.(。、，（])|^(?:done|all done|empty|no)$|^nothing (?:else|more|further|left|is left|remains|remaining|to do|is needed|needed)\\b|^no (?:more |other |further |remaining )*(?:parts?|steps?|work|tasks?|actions?)\\b`,
	"iu",
);

/**
 * Whether what a model wrote under "remaining" says that nothing remains. The
 * question asks for null then, and small models also write it as a word: that
 * was read as work left to do, and a step nobody asked for ran.
 */
export function nothingLeft(remaining: unknown): boolean {
	if (typeof remaining !== "string") return true;
	const said = remaining.replace(/^[\s"'“”‘’([*_]+|[\s"'“”‘’)\]*_.!。]+$/gu, "");
	return said === "" || NOTHING_LEFT.test(said);
}

/** Is any part of the message left to do? The answer is the tool that does it, or null when all is done. */
export function whatIsLeft({
	timeline,
	message,
	done,
	tools,
	toolNotes,
	desk,
}: StepsSoFar): Pick<StructuredOpts<string | null>, "prompt" | "maxTokens" | "schema" | "validate"> {
	return {
		prompt: `${desk ?? ""}${timeline}USER: ${message}\n\nDONE SO FAR for this message:\n${done.join("\n")}\n\n${desk ? "" : `TOOLS: ${tools.join(", ")}\n${toolNotes}\n`}The message was written before these steps. The timeline shows in "status" what they did, and a deleted clip keeps its place there: "the second clip" is the one that was second when the message was written.\nCompare the user's message with what is done so far. In "parts", write out everything the message asks for, done or not: one entry for each clip or text it means ("every clip except the first" means each of the others), and whether a step above did it. In "remaining", name the first part that is not done (null when all are done). In "tool", pick the one tool that does that part (null when nothing remains, or when it needs something you do not have). Never repeat a step that is done.`,
		// Over 128 tokens: Claude's usual tier, which reads the whole request, not the quick one.
		maxTokens: 600,
		schema: {
			type: "object",
			properties: {
				// Not read here. Asked only what is left, Qwen 3.5 4B called "the first and the third clip"
				// done after the first; with the parts written out before it, it goes on to the third.
				parts: {
					type: "array",
					// "Delete all captions" must not write itself past the token limit; no turn has more steps than this.
					maxItems: 12,
					items: {
						type: "object",
						properties: { part: { type: "string" }, done: { type: "boolean" } },
						required: ["part", "done"],
						additionalProperties: false,
					},
				},
				remaining: { type: ["string", "null"] },
				tool: { type: ["string", "null"], enum: [...tools, null] },
			},
			required: ["parts", "remaining", "tool"],
			additionalProperties: false,
		},
		validate: (raw) => {
			const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
			const tool = typeof r.tool === "string" && r.tool ? r.tool : null;
			if (tool && !tools.includes(tool)) throw new Error("tool must be one of the listed tools or null");
			return nothingLeft(r.remaining) ? null : tool;
		},
	};
}
