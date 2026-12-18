/**
 * "Make a video from my deck", asked of a guest's Director (actioneditor.com
 * with no account, the desktop app, the Claude artifact). The Director picks
 * one tool per message and is told never to invent a file id, so it cannot
 * list the files first and then import: the decks on This computer are shown
 * to it with the import's fields, and the one meant is filled in here when
 * the model left it out. After the import the new template is opened in place
 * (editor_open loads it into this page, which is what the artifact needs: it
 * has one page), and the reply says what came in, as the import window does.
 *
 * Pure: the caller lists the files and runs the tools.
 */

/** A file on This computer, as the local sources store lists it. */
export interface LocalDeckRow {
	id: string;
	name: string;
	type?: string;
}

export interface LocalDeck {
	fileId: string;
	name: string;
}

const PPTX_MIME = "application/vnd.openxmlformats-officedocument.presentationml.presentation";

/** Whether a file is a PowerPoint deck the import reads (.pptx; an old .ppt is not). */
export function isPptxDeck(row: Pick<LocalDeckRow, "name" | "type">): boolean {
	if (row.type?.toLowerCase() === PPTX_MIME) return true;
	return /\.pptx$/i.test(row.name.trim());
}

export function localDecksOf(rows: readonly LocalDeckRow[]): LocalDeck[] {
	return rows.filter(isPptxDeck).map((r) => ({ fileId: r.id, name: r.name }));
}

/** Said under the import's fields, so the model names a deck by its id. */
export function deckFieldsNote(decks: readonly LocalDeck[]): string {
	if (decks.length === 0) return "";
	const lines = decks.map((d) => `- ${d.name}: localFileId ${d.fileId}`);
	return `DECKS ON THIS COMPUTER (pass the one meant as localFileId):\n${lines.join("\n")}\n`;
}

/** What the Director answers when nobody has added a deck yet. Nothing is run. */
export const NO_DECK_REPLY =
	"I don't see a PowerPoint deck on this computer yet. Add the .pptx under Sources → This computer → Add files, then ask me again.";

/** Words any request or deck name may hold, which name no deck in particular. */
const COMMON = new Set(["the", "and", "from", "into", "with", "for", "this", "that", "make", "import", "turn", "deck", "decks", "slide", "slides", "presentation", "powerpoint", "pptx", "video", "file"]);

function words(text: string): string[] {
	return text
		.toLowerCase()
		.replace(/\.pptx$/i, "")
		.split(/[^\p{L}\p{N}]+/u)
		.filter((w) => w.length >= 3 && !COMMON.has(w));
}

/** The deck the message names: the one sharing the most words of its file name with it, if only one does best. */
export function deckNamedIn(message: string, decks: readonly LocalDeck[]): LocalDeck | null {
	const said = new Set(words(message));
	let best: LocalDeck | null = null;
	let bestScore = 0;
	let tie = false;
	for (const deck of decks) {
		const score = words(deck.name).filter((w) => said.has(w)).length;
		if (score > bestScore) {
			best = deck;
			bestScore = score;
			tie = false;
		} else if (score > 0 && score === bestScore) {
			tie = true;
		}
	}
	return bestScore > 0 && !tie ? best : null;
}

/**
 * Whether a message asks to bring a PowerPoint deck in, read before the
 * Director's other flows: "make a video from my Rutland deck" is otherwise a
 * new video to plan. A deck is named as one (pptx, PowerPoint, "my … deck"),
 * or by its file name with deck, slides or presentation in the message. A
 * slide deck to be written ("a slide deck from my notes") is not one.
 */
export function asksForDeckImport(message: string, decks: readonly LocalDeck[] = []): boolean {
	const text = message.toLowerCase();
	if (/\b(pptx|powerpoint|power point)\b/.test(text)) return true;
	if (/\b(my|the|this|that|our)\s+(?:[\p{L}\p{N}'’-]+\s+){0,3}(deck|presentation)\b/u.test(text) && !/\b(write|plan|draft|create|make)\s+(a|an|me a)\s+(slide\s+)?(deck|presentation)\b/.test(text)) {
		return true;
	}
	return /\b(deck|slides|presentation)\b/.test(text) && deckNamedIn(message, decks) !== null;
}

export type DeckChoice = { args: Record<string, unknown> } | { reply: string };

/**
 * The import's arguments with the deck settled, or the one question to ask.
 * A localFileId the model gave stands when it is one of the decks; otherwise
 * the deck the message names, or the only one. A url or Sources file the model
 * wrote is dropped: a guest's decks are on This computer, and the model was
 * shown no address.
 */
export function chooseDeck(args: Record<string, unknown>, message: string, decks: readonly LocalDeck[]): DeckChoice {
	if (decks.length === 0) return { reply: NO_DECK_REPLY };
	const { url: _url, fileId: _fileId, provider: _provider, sourceId: _sourceId, ...rest } = args;
	const given = typeof args.localFileId === "string" ? args.localFileId.trim() : "";
	const deck = decks.find((d) => d.fileId === given) ?? deckNamedIn(message, decks) ?? (decks.length === 1 ? decks[0] : null);
	if (!deck) {
		const names = decks.map((d) => `“${d.name}”`).join(", ");
		return { reply: `Which deck should I turn into a video: ${names}?` };
	}
	return { args: { ...rest, localFileId: deck.fileId } };
}

interface ImportResult {
	name?: unknown;
	scenes?: unknown;
	report?: { notes?: unknown; fontsReplaced?: unknown; narrated?: unknown };
}

/** The reply after the import: scenes and clips, the report's notes, and whether the new video is open. */
export function deckImportReply(result: unknown, opened: boolean): string {
	const r = (result && typeof result === "object" ? result : {}) as ImportResult;
	const name = typeof r.name === "string" && r.name.trim() ? `“${r.name.trim()}”` : "the deck";
	const scenes = Array.isArray(r.scenes) ? r.scenes : [];
	const clips = scenes.reduce<number>((n, s) => {
		const items = (s as { items?: unknown }).items;
		return n + (Array.isArray(items) ? items.length : 0);
	}, 0);
	const parts = [
		`I made ${name} into a video: ${scenes.length} scene${scenes.length === 1 ? "" : "s"}, one per slide, with ${clips} clip${clips === 1 ? "" : "s"}.`,
	];
	const fonts = Array.isArray(r.report?.fontsReplaced) ? r.report.fontsReplaced : [];
	const notes = (Array.isArray(r.report?.notes) ? r.report.notes : []).filter((n): n is string => typeof n === "string" && n.trim() !== "");
	if (notes.length) parts.push(notes.slice(0, 4).join(" "));
	else if (fonts.length) parts.push(`${fonts.length} font${fonts.length === 1 ? " was" : "s were"} swapped for a close match.`);
	parts.push(
		opened
			? "It's open in the editor now and saved on this device. Ask me to animate the slides, add a voiceover or export it."
			: "It's saved on this device; open it from the template menu.",
	);
	return parts.join(" ");
}
