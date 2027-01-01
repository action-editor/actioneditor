import { plain } from "@/lib/ai-director/translate-request";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { hasUnspaced, searchWords } from "@/lib/text/words";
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
        keywords: [title, ...tips, ...english],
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
const SHOW_ME_STOP_ELSEWHERE = new Set(
	plain(
		`como come cual quale qual que che quoi quel quelle cosa donde dove onde cuando quando quand para por per pour con com avec una uno une uma los las les del della dei degli dos das des
		puedo puedes puede puis peux peut posso puoi puo pode podes quiero quisiera veux voudrais voglio vorrei quero queria hacer hago hace hacen faire fais fait fare faccio fazer faco faz
		est sont esta estan este esto estos cette ces questo questa questi isso esse essa mis mon mes miei mio mia meu meus minha minhas dans sur nel nella sul sulla não
		कैसे क्या कहाँ कहां कब कौन करें करूँ करूं करना करते करता करो करे हैं हूँ हूं मैं मुझे मेरे मेरी मेरा में को का की के से और यह इस उस वह अपने अपनी अपना जाता सकता सकते सकती चाहता चाहती चाहिए लिए कोई एक`,
	).split(/\s+/),
);
/** The same in Japanese and Chinese, as the dictionary cuts them: "どう すれ ば いい です か", "怎么", "我 想". */
const SHOW_ME_STOP_UNSPACED = new Set(
	`する して した しよう すれ しま します です ます でし まし いい よい どう どこ どの どれ いつ なに なぜ この その あの これ それ ある あり いる でき できる できます たい ほしい 欲しい ください 下さい よう こと もの ため には では とは から まで ので だけ
	何 方 方法 教え 教えて 私 自分 中 場合 如何 怎么 怎麼 怎样 怎樣 什么 什麼 哪里 哪裡 哪儿 可以 能 能够 能夠 会 會 我 我的 你 您 想 要 想要 请 請 请问 請問 这 這 这个 這個 那 那个 那個 一 一个 一個 给 給 把 将 將 在 里 裡 上 吗 嗎 呢 吧 的 地 得 了 是 有 做 让 讓 才 才能 到 和 与 與 或 就 也 都 不 没 沒 为 為 用 从 從 对 對`.split(/\s+/),
);
const saysNothing = (term: string): boolean =>
	hasUnspaced(term) ? SHOW_ME_STOP_UNSPACED.has(term) || (term.length < 2 && !/\p{sc=Han}/u.test(term)) : term.length < 3 || SHOW_ME_STOP.has(term) || SHOW_ME_STOP_ELSEWHERE.has(term);
/** "Exporto", "exporter", "exportar": the help has another form of the word. */
const ITS_ENDING = /^(\p{sc=Latin}{4,}?)(?:[aei]?ndo|iamo|[aei]re|[aei]r|ez|[aeio]s|[aeios])$/u;
/** "書き出す", where the help has "書き出し". */
const ITS_KANA = /(?<=.\p{sc=Han}|\p{sc=Han}\p{sc=Hiragana}\p{sc=Han})\p{sc=Hiragana}{1,2}$/u;
/** What the help calls it. */
const CALLED: Readonly<Record<string, string>> = { subtitle: "caption", subtitles: "caption", subtitling: "caption", キャプション: "字幕", テロップ: "字幕" };

/**
 * A word of a question as it stands in the app's texts: from the start of a word ("switch" in "Switcher"), a short
 * one whole ("red" is not in "Shared"), and "captions" for "caption" too. Japanese and Chinese show no such start.
 */
function wordIn(term: string): RegExp {
	if (hasUnspaced(term)) return new RegExp(term, "u");
	const stem = term.length > 3 ? term.replace(/s$/, "") : term;
	return new RegExp(`(?<![\\p{L}\\p{M}\\p{N}])${stem}${stem.length > 3 ? "" : "s?(?![\\p{L}\\p{M}\\p{N}])"}`, "u");
}

/** The words of a question that say something, as they stand in the app's texts. */
function termsOf(query: string): RegExp[] {
	const said = searchWords(plain(query));
	// "Comment ajouter une image ?" asks how, "Reply to a comment" does not.
	const elsewhere = said[0] === "comment" || said.some((term) => SHOW_ME_STOP_ELSEWHERE.has(term));
	const asked = said.filter((term, i) => !saysNothing(term) && (i > 0 || term !== "comment"));
	return [...new Set(asked.map((term) => CALLED[term] ?? (elsewhere ? term.replace(ITS_ENDING, "$1") : term.replace(ITS_KANA, ""))))].map(wordIn);
}

/** The tip of a step that has a word of the question which its name and text lack: "S splits at the playhead". */
export function tipFor(query: string, item: SearchableItem): string {
	const shown = plain(`${item.label} ${item.description}`);
	const missing = termsOf(query).filter((term) => !term.test(shown));
	const has = (tip: string) => missing.filter((term) => term.test(plain(tip))).length;
	const [best] = item.keywords.filter((tip) => tip.length > 8 && has(tip) > 0).sort((a, b) => has(b) - has(a));
	return best ?? "";
}

/** The weight of a word that one item in seven has. */
const RARE = Math.log(1 + 7) ** 2;

export interface RankedItem {
	item: SearchableItem;
	/** Three for a word in the item's name, one for a word in its text. */
	hits: number;
	/** The same, by how few items have each word. */
	score: number;
	/** It has all of the question's words, or one that few items have: with "clip" alone it speaks of something else. */
	fits: boolean;
}

/**
 * The items a question speaks of, best first. A word few items have counts for much more than one that stands in
 * many: by the number of words alone "How do I add captions to my video?" went to whatever had "add" and "video"
 * in it (2026-12-30).
 */
export function rankItems(query: string, items: SearchableItem[]): RankedItem[] {
	const terms = termsOf(query);
	const found = items.map((item) => {
		const label = plain(item.label);
		const text = plain([item.description, ...item.keywords, item.tourLabel ?? ""].join(" "));
		return { item, words: terms.map((term) => (term.test(label) ? 3 : term.test(text) ? 1 : 0)) };
	});
	const weights = terms.map((_, i) => Math.log(1 + items.length / Math.max(1, found.filter(({ words }) => words[i]).length)) ** 2);
	return found
		.map(({ item, words }) => ({
			item,
			hits: words.reduce((sum: number, hit) => sum + hit, 0),
			score: words.reduce((sum: number, hit, i) => sum + hit * weights[i], 0),
			fits: words.every((hit) => hit > 0) || words.some((hit, i) => hit > 0 && weights[i] >= RARE),
		}))
		.filter(({ hits }) => hits > 0)
		.sort((a, b) => b.score - a.score);
}

/**
 * Tour steps that match a question, best first. One step per tour, so a reply
 * can offer a few Show me buttons instead of a mode switch.
 */
export function showMeTargets(
	query: string,
	items: SearchableItem[],
	limit = 3,
): SearchableItem[] {
	const best = new Map<string, SearchableItem>();
	const steps = items.filter((item) => item.type === "tour-step" && item.tourId && item.stepIndex != null);
	for (const { item, hits } of rankItems(query, steps)) {
		if (hits >= 3 && item.tourId && !best.has(item.tourId)) best.set(item.tourId, item);
	}
	return [...best.values()].slice(0, limit);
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
