/**
 * Stands in for lib/ai-director/director-complete.ts: the Director's questions
 * go to the model under test, not to whichever model the page would choose.
 * Everything else in that file is the real thing.
 */

import { type AskOpts, engine } from "./engine";

export * from "../../../lib/ai-director/director-complete";

/** The first answers of a turn, given in place of the model's, and how many it gives itself after them. */
let given: { answers: string[]; thenAsk: number } | null = null;

/** Play the start of a turn, ask the model `thenAsk` questions, and end the turn there. */
export async function playStart<T>(answers: unknown[], thenAsk: number, turn: () => Promise<T>): Promise<T> {
	given = { answers: answers.map((answer) => JSON.stringify(answer)), thenAsk };
	try {
		return await turn();
	} finally {
		given = null;
	}
}

export async function completeDirectorPrompt(opts: AskOpts): Promise<string> {
	// What comes before the choice of a tool, such as what kind of message it is, is the model's own.
	if (!given || !/^TOOLS?: /m.test(opts.prompt)) return engine.ask(opts);
	const answer = given.answers.shift();
	if (answer !== undefined) return answer;
	if (given.thenAsk-- > 0) return engine.ask(opts);
	throw new Error("the turn ends here");
}
