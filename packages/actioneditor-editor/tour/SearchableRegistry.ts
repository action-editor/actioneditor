import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { getRegisteredTours } from "./TourRegistry";
import type { TourWords } from "./use-tour-words";

export interface SearchableItem {
  type: "tour-step" | "feature";
  id: string;
  label: string;
  description: string;
  keywords: string[];
  category: string;
  tourId?: string;
  tourLabel?: string;
  stepIndex?: number;
  sectionId?: string;
  handler?: () => void;
}

export interface FeatureEntry {
  id: string;
  name: string;
  description: string;
  keywords: string[];
  category: string;
  sectionId: string;
  handler?: () => void;
}

const featureEntries: FeatureEntry[] = [];

export function registerFeatures(entries: FeatureEntry[]) {
  for (const entry of entries) {
    if (!featureEntries.find((f) => f.id === entry.id)) {
      featureEntries.push(entry);
    }
  }
}

export function getRegisteredFeatures(): FeatureEntry[] {
  return featureEntries;
}

/**
 * Every tour step and feature, searchable. With `words` the labels are in the
 * person's language (useTourWords); the English stays in the keywords so an
 * English search still finds them.
 */
export function buildSearchIndex(words?: TourWords): SearchableItem[] {
  const items: SearchableItem[] = [];

  for (const tour of getRegisteredTours()) {
    const tourLabel = words ? words.tour(tour.config.id, tour.config.label) : tour.config.label;
    for (let i = 0; i < tour.config.steps.length; i++) {
      const step = tour.config.steps[i];
      // Steps the Claude artifact skips are not offered there either.
      if (step.artifactSkip && isClaudeArtifact()) continue;
      const title = words ? words.step(tour.config.id, step.id, "title", step.title) : step.title;
      const tips = (step.tips || []).map((tip, n) => (words ? words.step(tour.config.id, step.id, `tips.${n}`, tip) : tip));
      const english = words ? [step.title, step.description, tour.config.label, ...(step.tips || [])] : [];
      items.push({
        type: "tour-step",
        id: `${tour.config.id}:${step.id}`,
        label: title,
        description: words ? words.step(tour.config.id, step.id, "description", step.description) : step.description,
        keywords: [
          title.toLowerCase(),
          ...tips.map((t) => t.toLowerCase()),
          ...english.map((t) => t.toLowerCase()),
        ],
        category: tourLabel,
        tourId: tour.config.id,
        tourLabel,
        stepIndex: i,
      });
    }
  }

  for (const feature of featureEntries) {
    items.push({
      type: "feature",
      id: `feature:${feature.id}`,
      label: feature.name,
      description: feature.description,
      keywords: feature.keywords,
      category: feature.category,
      sectionId: feature.sectionId,
      handler: feature.handler,
    });
  }

  return items;
}

/** Words that name no part of the page. A term counts wherever it stands in a title: "her" found the Template Switcher. */
const SHOW_ME_STOP = new Set([
	"the",
	"and",
	"for",
	"with",
	"this",
	"that",
	"you",
	"your",
	"how",
	"can",
	"what",
	"when",
	"where",
	"from",
	"into",
	"about",
	"just",
	"want",
	"make",
	"please",
	"show",
	"are",
	"was",
	"has",
	"have",
	"not",
	"but",
	"does",
	"one",
	"our",
	"its",
	"his",
	"her",
	"him",
	"she",
	"they",
	"them",
	"their",
]);

/**
 * Tour steps that match a question, best first. One step per tour, so a reply
 * can offer a few Show me buttons instead of a mode switch.
 */
export function showMeTargets(
	query: string,
	items: SearchableItem[],
	limit = 3,
): SearchableItem[] {
	const terms = query
		.toLowerCase()
		.split(/[^\p{L}\p{N}]+/u)
		.filter((term) => term.length > 2 && !SHOW_ME_STOP.has(term));
	if (terms.length === 0) return [];
	const ranked: { item: SearchableItem; score: number }[] = [];
	for (const item of items) {
		if (item.type !== "tour-step" || !item.tourId || item.stepIndex == null) continue;
		const label = item.label.toLowerCase();
		const hay = [label, item.description, ...item.keywords, item.tourLabel ?? ""]
			.join(" ")
			.toLowerCase();
		let score = 0;
		for (const term of terms) {
			if (label.includes(term)) score += 3;
			else if (hay.includes(term)) score += 1;
		}
		if (score >= 3) ranked.push({ item, score });
	}
	ranked.sort((a, b) => b.score - a.score);
	const seen = new Set<string>();
	const out: SearchableItem[] = [];
	for (const row of ranked) {
		const tourId = row.item.tourId;
		if (!tourId || seen.has(tourId)) continue;
		seen.add(tourId);
		out.push(row.item);
		if (out.length >= limit) break;
	}
	return out;
}

export function searchItems(
  query: string,
  items: SearchableItem[],
): SearchableItem[] {
  if (!query.trim()) return [];

  const terms = query.toLowerCase().split(/\s+/);

  return items.filter((item) => {
    const searchText = [
      item.label,
      item.description,
      ...item.keywords,
      item.category,
      item.tourLabel || "",
    ]
      .join(" ")
      .toLowerCase();
    return terms.every((term) => searchText.includes(term));
  });
}
