/**
 * What the files in a chat say, for a question the Director answers without
 * tools ("summarize this file", "what is the second video about").
 *
 * The plain answer (agent-loop.ts explainDirectorStep) is given the message
 * and nothing of the files, so a model asked to summarize one answered that it
 * was not transcribed when it was. For the tab Director (the Claude
 * artifact's, a website guest's), whose files are on This computer, the
 * transcripts are read here with the tab's own tool and handed to that answer
 * as facts. Nothing is sent anywhere but to the model that answers.
 */

import type { DirectorClipFile } from "./clip-sources";

/** Files read for one answer, and the most of each transcript that is handed over. */
export const FACT_FILES = 3;
export const FACT_CHARS = 2400;

/** A question that is about what files hold, in the words people use. */
const ABOUT_FILES = /\b(summar\w*|transcri\w*|recap|gist|what (?:is|are|does|do|did|was|were)\b.*\b(?:say|said|about|talk\w*|mention\w*)|(?:this|that|the|my|these|those) (?:file|video|clip|recording|audio|footage|interview|episode)s?)\b/i;

/** Pure: whether a question is one to read the files for. */
export function asksAboutFiles(request: string, named: number): boolean {
	return named > 0 || ABOUT_FILES.test(request);
}

type Invoke = (tool: string, args: Record<string, unknown>) => Promise<{ ok: boolean; result?: unknown; error?: string }>;

/**
 * The facts block: each file's name with what is said in it, or that it has no
 * transcript yet. Empty when there are no files to read. Never throws: a file
 * that cannot be read is left out.
 */
export async function filesSayFacts(files: readonly DirectorClipFile[], invoke: Invoke): Promise<string> {
	const lines: string[] = [];
	for (const file of files.slice(0, FACT_FILES)) {
		try {
			const res = await invoke("source_get_transcript", { fileId: file.fileId });
			if (!res.ok) continue;
			const r = (res.result ?? {}) as { status?: unknown; text?: unknown; wordCount?: unknown };
			const text = typeof r.text === "string" ? r.text.replace(/\s+/g, " ").trim() : "";
			if (r.status === "done" && text) {
				const cut = text.length > FACT_CHARS ? `${text.slice(0, FACT_CHARS).trimEnd()}… (cut here; the rest is not shown)` : text;
				lines.push(`- ${file.name} (transcribed): "${cut}"`);
			} else if (r.status === "none") {
				lines.push(`- ${file.name}: not transcribed yet (Transcribe on the file in Sources makes its transcript).`);
			}
		} catch {
			/* left out */
		}
	}
	if (!lines.length) return "";
	const more = files.length > FACT_FILES ? `\n(${files.length - FACT_FILES} more file${files.length - FACT_FILES === 1 ? "" : "s"} not read for this answer.)` : "";
	return `WHAT THE FILES SAY (their transcripts, read just now; answer from these, and say a file is not transcribed only where this says so):\n${lines.join("\n")}${more}`;
}
