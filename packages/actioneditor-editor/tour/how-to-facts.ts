/**
 * How something is done, in the app's own words: the walkthroughs, the Inspector's sections and the keyboard
 * shortcuts that speak of what the person asks. The Director answers from these. Without them a browser's model
 * made the app up: "navigate to the Text tool in the toolbar" for captions, which the Captions track's own button
 * makes (2026-12-30).
 */
import type { FeatureText } from "../editor/search-registry-text";
import { buildSearchIndex, rankItems, type SearchableItem, tipFor } from "./SearchableRegistry";
import type { TourWords } from "./use-tour-words";

/** Enough for an answer, and read in a few seconds by a model in the browser. */
const LINES = 5;
/** A line this far below the best one shares only a common word with the question ("add"). */
const FITS = 0.5;

/** The Inspector's sections and the shortcuts, each with its place as `category`. Loaded when asked for: the shortcuts need a browser. */
async function editorItems(features: FeatureText): Promise<SearchableItem[]> {
	const [{ SECTION_REGISTRY }, { keyboardShortcuts, shortcutLabel }] = await Promise.all([
		import("../editor/search-registry"),
		import("../services/keyboard-shortcuts"),
	]);
	const sections = SECTION_REGISTRY.map((section) => ({
		type: "feature" as const,
		id: section.id,
		label: features.name(section),
		description: features.description(section),
		keywords: section.keywords,
		category: section.visibleFor.includes("all") ? "Inspector" : "Select the clip, then Inspector",
	}));
	const shortcuts = keyboardShortcuts.getAllShortcuts().flatMap(({ id, name, description }) => {
		const keys = shortcutLabel(id);
		return keys ? [{ type: "feature" as const, id, label: name, description, keywords: [], category: `Keyboard ${keys}` }] : [];
	});
	return [...sections, ...shortcuts];
}

export async function howToFacts(question: string, words: TourWords, features: FeatureText): Promise<string> {
	const steps = buildSearchIndex(words).filter((item) => item.type === "tour-step");
	const ranked = rankItems(question, [...steps, ...(await editorItems(features))]).filter(({ fits }) => fits);
	const lines = ranked
		.filter(({ score }) => score >= ranked[0].score * FITS)
		.slice(0, LINES)
		.map(({ item }) => `- ${item.tourLabel ?? item.category} → ${item.label}: ${[item.description, tipFor(question, item)].filter(Boolean).join(" ")}`);
	return lines.length ? `From the app's own help. Answer from the lines that fit, with the names they use:\n${lines.join("\n")}` : "";
}
