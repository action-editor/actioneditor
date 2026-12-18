/**
 * Whether a chat message refers to a tool that a desktop plugin or a tool
 * server added (lib/desktop/plugin-tools.ts), and to which ones. The in-app
 * AI's router asks this before it sorts a message into "a question" or "a
 * task" (lib/ai-director/director-runtime.ts): a small model otherwise answers
 * "what does the deepwiki say about X" in its own words, with no tool offered.
 *
 * No model is asked. Everything here is word matching over the tools that are
 * registered and switched on, which the caller passes in. No imports, no DOM.
 *
 * The rules, in plain words. A message is cut into lower-case words; a name is
 * matched as it is written (no translation), on whole words only.
 *
 * NAMED (the router offers only these tools for the turn):
 *  1. The tool's full name (`plugin_ab12_secret_note`), or its own name
 *     written with its underscores (`secret_note`), anywhere in the message.
 *  2. A tool name of two or more words, written with spaces or dashes ("read
 *     the wiki structure", "secret-note") or run together ("secretnote"). The
 *     words must come in the name's order with only small words ("the", "of")
 *     between them, and at least one of them must be a distinctive word:
 *     `generate_image` or `ask_question` are never matched this way, since
 *     "generate an image" is how anyone asks for a picture.
 *  3. A tool name of one word:
 *     - a distinctive word of five letters or more ("geocode") matches as a
 *       whole word;
 *     - a short word that is not an editor word ("wait", "echo") needs to be
 *       called: "run wait", "call the echo", "the wait tool";
 *     - an editor word or a small word ("add", "list", "export") needs the
 *       word "tool" beside it: "the add tool". "Add a text clip" never
 *       matches a tool called `add`.
 *  4. The plugin's or server's display name: any distinctive word of it
 *     ("deepwiki" of "DeepWiki", "comfy" for "ComfyUI image": the start of a
 *     word counts when it is four letters or more and at least two thirds of
 *     the word). A name made only of generic words needs two or more of them,
 *     written together in order ("sample tools" for "Sample tools"); a server
 *     called "Tools" is never matched by its name. All that owner's tools are
 *     offered, the best fit first.
 *  When a tool is matched by its own name (1 to 3), only such tools are
 *  offered; otherwise the tools of the owners that were named (4).
 *
 * DESCRIBED (the router treats the message as a task and points at the tool,
 * with the whole tool list still on offer):
 *  5. No name, but the message shares at least three different distinctive
 *     words with the tool's description and name. A long description needs
 *     four points and a very long one five, where a word of the description
 *     is one point and a distinctive word of the tool's name is two. Small
 *     words and generic words never count, so "make", "image" or "video"
 *     cannot add up to a match.
 *
 * "Small words" are the stop-words below. "Generic words" are the verbs and
 * nouns any request to a video editor uses (add, get, make, tool, server,
 * plugin, sample, image, clip, text…). A "distinctive" word is neither, has
 * four letters or more (three when it has a digit, such as "n8n"; three is
 * also enough inside a description), and is not a number.
 *
 * What still slips through: a plugin whose display name holds an everyday
 * word that is not in the lists ("Black frames") is matched by that word.
 */

/** The fields of a registered tool (`PluginTool`) that the match reads. */
export interface PluginToolRef {
	/** `plugin_<short id>_<tool>`: the name the AI calls. */
	name: string;
	/** The tool's own name: `read_wiki_structure`. */
	tool: string;
	pluginId: string;
	/** The plugin's or the tool server's display name. */
	pluginName: string;
	description: string;
}

export interface PluginToolMatch {
	/** The names the AI calls, the best fit first. Never empty. */
	names: string[];
	/** `named`: the message names the tool or its owner. `described`: it only reads like the description. */
	strength: "named" | "described";
}

/** The most tools one match offers: what one server may add (lib/desktop/tool-server-tools.ts). */
export const PLUGIN_TOOL_MATCH_MAX = 8;
/** The most tools a description-only match offers. */
export const PLUGIN_TOOL_DESCRIBED_MAX = 3;
/** A message is read this far. */
const MESSAGE_MAX = 600;

const STOP_WORDS: ReadonlySet<string> = new Set(
	(
		"a an the of to for with and or but in on at by from into onto over under about as is are was were be been being am " +
		"do does did done doing have has had having can could should would will shall may might must " +
		"i me my mine we us our you your he she him her his they them their it its this that these those there here " +
		"what which who whom whose when where why how if then than so not no yes up out off down again also too very just only " +
		"please thanks thank say says said tell tells told want wants need needs like let lets some any all each every both more most much many " +
		"one ones thing things something anything way s t d ll re ve m " +
		"com org net io dev www http https"
	).split(" "),
);

/** Words any request to a video editor uses. They never make a name distinctive and never count in a description. */
const GENERIC_WORDS: ReadonlySet<string> = new Set(
	(
		"add adds get gets list lists make makes create creates generate generates set sets put run runs call calls use uses using show shows " +
		"read reads write writes open opens close find finds search look looks check checks remove delete edit edits change changes update updates " +
		"move moves cut cuts trim crop export exports import imports save saves load loads play stop start send sends fetch ask asks answer answers " +
		"return returns take takes give gives help new try view views turn turns apply insert replace render build try works work " +
		"tool tools server servers plugin plugins sample samples example examples test tests demo app apps mcp api service " +
		"image images picture pictures photo photos video videos clip clips text texts title titles caption captions subtitle subtitles " +
		"audio sound sounds music voice track tracks timeline project projects media file files frame frames scene scenes slide slides " +
		"template templates editor layer layers color colour font canvas ai model models question questions name names number numbers second seconds"
	).split(" "),
);

/** Beside a one-word tool name, these say it is the tool that is meant. */
const TOOL_NOUNS: ReadonlySet<string> = new Set(["tool", "command", "function"]);
/** Before a short tool name, these say it is being called. */
const CALL_VERBS: ReadonlySet<string> = new Set(["run", "call", "invoke", "execute", "use", "try", "trigger"]);

// A run of Latin letters and digits, or a run of letters of any other script: "用deepwiki查" is three words.
const WORD = /[\p{Script=Latin}\p{N}]+|(?:(?!\p{Script=Latin})\p{L})+/gu;
const NAME_CHAR = /[\p{L}\p{N}_]/u;

function words(text: string): string[] {
	return text.normalize("NFKC").toLowerCase().match(WORD) ?? [];
}

function isNumber(word: string): boolean {
	return /^\p{N}+$/u.test(word);
}

function isLatin(word: string): boolean {
	return /^[\p{Script=Latin}\p{N}]+$/u.test(word);
}

function isPlainWord(word: string): boolean {
	return !STOP_WORDS.has(word) && !GENERIC_WORDS.has(word) && !isNumber(word);
}

/** A word that can stand for a name on its own. */
function isDistinctive(word: string): boolean {
	if (!isPlainWord(word)) return false;
	if (!isLatin(word)) return word.length >= 2;
	return word.length >= 4 || (word.length === 3 && /\p{N}/u.test(word));
}

/** The same word, or its plain plural. */
function same(a: string, b: string): boolean {
	if (a === b) return true;
	if (a.length < 3 || b.length < 3) return false;
	return a === `${b}s` || b === `${a}s`;
}

/** `said` is the name's word, its plural, or a start of it that is most of it ("comfy" for "comfyui"). */
function saysName(said: string, name: string): boolean {
	if (same(said, name)) return true;
	return said.length >= 4 && name.startsWith(said) && said.length * 3 >= name.length * 2;
}

/** `text` holds `literal` with no letter, digit or "_" on either side. */
function holdsLiteral(text: string, literal: string): boolean {
	if (!literal) return false;
	let from = text.indexOf(literal);
	while (from !== -1) {
		const before = from > 0 ? text[from - 1] : "";
		const after = text[from + literal.length] ?? "";
		if (!(before && NAME_CHAR.test(before)) && !(after && NAME_CHAR.test(after))) return true;
		from = text.indexOf(literal, from + 1);
	}
	return false;
}

/**
 * Whether `phrase` is in `said` in order. Between two of its words there may
 * be up to `gap` small words and nothing else.
 */
function holdsPhrase(said: readonly string[], phrase: readonly string[], gap: number): boolean {
	if (phrase.length === 0) return false;
	for (let start = 0; start < said.length; start++) {
		if (!same(said[start], phrase[0])) continue;
		let at = start;
		let ok = true;
		for (let k = 1; k < phrase.length && ok; k++) {
			let next = at + 1;
			let skipped = 0;
			while (next < said.length && !same(said[next], phrase[k]) && STOP_WORDS.has(said[next]) && skipped < gap) {
				next++;
				skipped++;
			}
			if (next < said.length && same(said[next], phrase[k])) at = next;
			else ok = false;
		}
		if (ok) return true;
	}
	return false;
}

/** Rules 1 to 3: the message names this tool itself. */
function namesTool(tool: PluginToolRef, text: string, said: readonly string[]): boolean {
	const own = tool.tool.toLowerCase();
	if (holdsLiteral(text, tool.name.toLowerCase())) return true;
	const parts = words(own);
	if (parts.length === 0) return false;
	if (parts.length >= 2) {
		if (own.includes("_") && holdsLiteral(text, own)) return true;
		const distinctive = parts.filter(isDistinctive);
		if (distinctive.length === 0) return false;
		const joined = parts.join("");
		if (joined.length >= 6 && said.includes(joined)) return true;
		// "wiki structure" is enough for read_wiki_structure; one distinctive word needs the whole name.
		return holdsPhrase(said, distinctive.length >= 2 ? distinctive : parts, 2);
	}
	const word = parts[0];
	const plain = isPlainWord(word);
	if (plain && isDistinctive(word) && word.length >= 5 && said.some((w) => same(w, word))) return true;
	for (let i = 0; i < said.length; i++) {
		if (said[i] !== word) continue;
		if (TOOL_NOUNS.has(said[i + 1] ?? "") || TOOL_NOUNS.has(said[i - 1] ?? "")) return true;
		if (!plain) continue;
		const before = said[i - 1] === "the" ? said[i - 2] : said[i - 1];
		if (before && CALL_VERBS.has(before)) return true;
	}
	return false;
}

/** Rule 4: the message names the plugin or the server by its display name. */
function namesOwner(displayName: string, text: string, said: readonly string[]): boolean {
	const parts = words(displayName).filter((w) => !STOP_WORDS.has(w));
	if (parts.length === 0) return false;
	const distinctive = parts.filter(isDistinctive);
	if (distinctive.length === 0) {
		// "Sample tools": every word is generic, so only the words together say it.
		return parts.length >= 2 && holdsPhrase(said, parts, 0);
	}
	for (const name of distinctive) {
		if (!isLatin(name)) {
			// A script written without spaces: the name as written, anywhere.
			if (text.includes(name)) return true;
			continue;
		}
		for (let i = 0; i < said.length; i++) {
			if (saysName(said[i], name)) return true;
			// "deep wiki" for "DeepWiki".
			if (i + 1 < said.length && said[i].length >= 2 && said[i + 1].length >= 2 && said[i] + said[i + 1] === name) return true;
		}
	}
	// "deepwiki" for "Deep Wiki".
	const joined = parts.join("");
	return parts.length >= 2 && joined.length >= 6 && said.includes(joined);
}

interface Fit {
	/** How well the words fit, for the order of the offer. */
	score: number;
	/** Rule 5 is met. */
	described: boolean;
}

/** How many of the tool's name and description words the message has. */
function fit(tool: PluginToolRef, said: readonly string[]): Fit {
	const has = (word: string) => said.some((w) => same(w, word));
	const nameWords = [...new Set(words(tool.tool))];
	const nameDistinct = nameWords.filter(isDistinctive).filter(has);
	const nameGeneric = nameWords.filter((w) => !isDistinctive(w) && !STOP_WORDS.has(w) && !isNumber(w)).filter(has);
	const inDescription = [...new Set(words(tool.description))].filter((w) => isPlainWord(w) && w.length >= (isLatin(w) ? 3 : 2));
	const descriptionHits = inDescription.filter((w) => !nameDistinct.includes(w)).filter(has);
	const points = descriptionHits.length + 2 * nameDistinct.length;
	const need = inDescription.length <= 12 ? 3 : inDescription.length <= 40 ? 4 : 5;
	return {
		score: 3 * nameDistinct.length + nameGeneric.length + descriptionHits.length,
		described: points >= need && descriptionHits.length + nameDistinct.length >= 3,
	};
}

/**
 * The tools among `tools` that `message` refers to, or null when it refers to
 * none. `tools` are the ones registered and switched on: a tool that is
 * switched off is not passed in, so it is never matched.
 */
export function matchPluginTools(message: string, tools: readonly PluginToolRef[]): PluginToolMatch | null {
	if (tools.length === 0 || typeof message !== "string") return null;
	const raw = message.trim();
	// A background job's note is the app's own words, not a request.
	if (!raw || /^BACKGROUND JOB/.test(raw)) return null;
	const text = raw.slice(0, MESSAGE_MAX).normalize("NFKC").toLowerCase();
	const said = words(text);
	if (said.length === 0) return null;

	const fits = new Map<string, Fit>();
	const order = new Map<string, number>();
	tools.forEach((tool, i) => {
		fits.set(tool.name, fit(tool, said));
		order.set(tool.name, i);
	});
	const ranked = (list: readonly PluginToolRef[], max: number): string[] =>
		[...list]
			.sort((a, b) => (fits.get(b.name)?.score ?? 0) - (fits.get(a.name)?.score ?? 0) || (order.get(a.name) ?? 0) - (order.get(b.name) ?? 0))
			.slice(0, max)
			.map((tool) => tool.name);

	const byName = tools.filter((tool) => namesTool(tool, text, said));
	if (byName.length > 0) return { names: ranked(byName, PLUGIN_TOOL_MATCH_MAX), strength: "named" };

	const owners = new Map<string, boolean>();
	const byOwner = tools.filter((tool) => {
		let named = owners.get(tool.pluginId);
		if (named === undefined) {
			named = namesOwner(tool.pluginName, text, said);
			owners.set(tool.pluginId, named);
		}
		return named;
	});
	if (byOwner.length > 0) return { names: ranked(byOwner, PLUGIN_TOOL_MATCH_MAX), strength: "named" };

	const described = tools.filter((tool) => fits.get(tool.name)?.described);
	if (described.length > 0) return { names: ranked(described, PLUGIN_TOOL_DESCRIBED_MAX), strength: "described" };
	return null;
}
