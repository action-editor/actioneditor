/** Has Claude write the scripts of a plan's ideas: what is said, what each picture shows, and the post's text. */
import { withoutEmphasis } from "@/lib/video-template/text-clean";
import { type Asker, line, list, object, rowsIn, text, UNTRUSTED } from "./answers";
import type { ClientReport } from "./client-plan";
import type { Built } from "./plan";
import { type Length, readDraft, type Script, shotsFor, SHOT_SECONDS } from "./idea-video";

const SCHEMA = object({
	videos: list(object({ idea: { type: "integer" }, shots: list(object({ line: text, prompt: text, motion: text, real: { type: "boolean" } })), title: text, caption: text, hashtags: list(text) })),
});

export interface IdeaToWrite {
	opening: string;
	style: string;
	platform?: string;
	why?: string;
	/** What the plan found on a page of its subject, which the script may state. */
	facts?: string;
	/** How the video it was taken from is built. */
	built?: Built;
	/** What people ask that it answers. */
	asked?: string;
}

/** Pure: the question. No web: it may only use what the plan says, so nothing new is claimed. */
export function scriptPrompt(ideas: readonly IdeaToWrite[], a: { name: string; website: string; report: ClientReport | null; length: Length; language: string }): string {
	const n = shotsFor(a.length);
	const r = a.report;
	return [
		`The business: ${a.name}${a.website ? `, ${a.website}` : ""}.${r?.audience ? ` Its videos are for ${r.audience}.` : ""}`,
		r?.summary ? `What its plan says: ${r.summary}` : "",
		r?.reviews.length ? `What is on its pages: ${r.reviews.map((x) => x.there).filter(Boolean).join(" ")}` : "",
		r?.rules.length ? `Rules a video must keep:\n${r.rules.map((x) => `- ${x.rule}`).join("\n")}` : "",
		`The ideas (number: first line; how to film it):\n${ideas.map((i, k) => `${k + 1}: ${JSON.stringify(i.opening)}; ${i.style}${i.why ? ` (${i.why})` : ""}${i.platform ? ` For ${i.platform}.` : ""}${i.asked ? ` It answers what people ask: ${JSON.stringify(i.asked)}` : ""}${i.facts ? ` Facts it may state: ${i.facts}` : ""}${i.built ? ` Taken from a video built so: ${[i.built.opening, i.built.story, i.built.ask].filter(Boolean).join(" / ")}` : ""}`).join("\n")}`,
		`Write one video of about ${a.length} seconds for each idea. A voice reads it over pictures an image model draws, so nobody has to film.`,
		ideas.some((i) => i.built) ? "Where it says how another video is built, build this one the same way: the same kind of start, order and ending, about this business and in words of your own." : "",
		ideas.some((i) => i.asked) ? "Where it says what people ask, the lines answer that, as far as the facts do, for somebody who may never buy." : "",
		`shots: exactly ${n}. line: what the voice says while that picture is shown, 11 to 14 words, which take ${SHOT_SECONDS} seconds. The first line is the idea's own first line, word for word. Together the lines are one natural text that keeps the promise of the first line and ends by asking for one small thing, such as a comment. Write numbers and symbols the way they are said.`,
		"prompt: what the picture shows, in English, 25 to 45 words: the subject, the place, the light, how close the camera is. It is a realistic photo that shows exactly what the line talks about, and it is understood without the lines before it. Name only things that are in the picture. Where a person is needed, show hands or someone from behind. The same plant, thing or place looks the same in every prompt it is in. A product the business designs or makes itself, such as a garment, a tool or its package, is never drawn, nor anything a viewer would take for it, since the image model would draw one that looks different. There, and where real is true, the picture shows what is around it instead: the place, the hands, the material or the moment.",
		"motion: what moves in it, in English, under 15 words, slow and simple.",
		"real: true where the line tells of one certain real thing of the business, such as a home it sells, a dish it makes, its shop or somebody who works there, or shows its product worn or in use: the person is asked for a photo of their own to show it. The prompt of such a shot shows something general around the subject, such as the kind of street, hands at work or the time of day, and nothing that could pass for the thing itself. Otherwise false.",
		`title, caption and hashtags: the post's text. title: under 70 characters. caption: two or three sentences and one question. hashtags: four to six, without the # sign.`,
		`Write line, title, caption and hashtags in ${a.language}, in plain words.`,
		"idea: its number.",
	]
		.filter(Boolean)
		.join("\n\n");
}

/** What is said and posted shows no Markdown. */
const plain = (value: unknown) => (typeof value === "string" ? withoutEmphasis(value) : value);

/** Pure: the scripts of an answer by the idea's first line; one with a line or a picture missing is left out. */
export function scriptsIn(json: unknown, ideas: readonly IdeaToWrite[], length: Length): Map<string, Script> {
	const made = new Map<string, Script>();
	for (const v of rowsIn(json, "videos", ideas.length)) {
		const idea = ideas[Number(v.idea) - 1];
		const shots = rowsIn(v, "shots", shotsFor(length)).map((s) => ({ line: line(plain(s.line), 400), prompt: line(s.prompt, 800), motion: line(s.motion, 300), ...(s.real === true ? { real: true } : {}) }));
		const draft = readDraft({ shots, post: { title: plain(v.title), caption: plain(v.caption), hashtags: v.hashtags } });
		if (idea && draft && !made.has(idea.opening) && shots.length >= 2 && shots.every((s) => s.line && s.prompt)) made.set(idea.opening, { shots: draft.shots, post: draft.post });
	}
	return made;
}

export async function askForScripts(ask: Asker, ideas: readonly IdeaToWrite[], a: Parameters<typeof scriptPrompt>[1]): Promise<Map<string, Script>> {
	const { json } = await ask({
		system: `You write short vertical videos for one business from the content plan it was given. ${UNTRUSTED} Say nothing about the business that the plan does not say. About the subject itself, say only what is common knowledge and safe to repeat; state no number, date, study, result, price, rule or health effect that is not in the plan. Where the facts leave out what a line would need, the line does without it. Give the speaker no opinion, feeling, memory or habit that the plan does not give. Every line is still true months from now: a year by its number, never "this year".`,
		prompt: scriptPrompt(ideas, a),
		schema: SCHEMA,
		maxFetches: 0,
		maxSearches: 0,
		maxTokens: 16_000,
		timeoutMs: 180_000,
	});
	return scriptsIn(json, ideas, a.length);
}
