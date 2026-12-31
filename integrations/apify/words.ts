/**
 * What is said in public videos, by the scrapers that read posts (posts.ts), with a person's key.
 * Facebook's gives no words.
 */
import type { FetchLike } from "@/lib/generators/types";
import { idText } from "@/lib/posting/post-fields";
import { cutText } from "@/lib/util/cut-text";
import { SCRAPERS } from "./posts";
import { capped, fileOf, type Item, runActor } from "./run";

interface Listener {
	/** Where another one than reads the posts. */
	actor?: string;
	/** The most US dollars a video costs, on Apify's free plan (store prices read 2026-12-30). */
	usd: number;
	/** A run is stopped at this many US dollars, where a video costs what it is long. */
	most?: number;
	input(urls: readonly string[]): unknown;
	said(item: Item, file: (address: unknown) => Promise<string>): unknown;
}

const listed = (v: unknown): Item[] => (Array.isArray(v) ? (v as Item[]) : []);
/** Of the languages a video has words in, English where there is one. */
const inEnglish = (tracks: readonly Item[]): Item | undefined => tracks.find((t) => /^en/i.test(String(t.language))) ?? tracks[0];
/** The words of a subtitle file, without its times. */
const cues = (vtt: string): string => vtt.split(/\r?\n/).filter((l) => l && !l.includes("-->") && !/^(WEBVTT.*|\d+)$/.test(l)).join(" ");

const LISTENERS: Record<string, Listener> = {
	youtube: {
		usd: 0.004,
		input: (urls) => ({ startUrls: urls.map((url) => ({ url })), maxResults: 1, transcriptionAndSubtitle: "ALWAYS_SUBTITLES", subtitlesLanguage: "any", subtitlesFormat: "plaintext" }),
		said: (i) => inEnglish(listed(i.subtitles))?.plaintext,
	},
	tiktok: {
		usd: 0.0037,
		// The subtitles TikTok made itself; a video without them is not written out for five cents a minute.
		input: (urls) => ({ postURLs: urls, resultsPerPage: 1, downloadSubtitlesOptions: "DOWNLOAD_SUBTITLES" }),
		said: async (i, file) => cues(await file(inEnglish(listed((i.videoMeta as Item | null)?.subtitleLinks))?.downloadLink)),
	},
	instagram: {
		actor: "apify~instagram-reel-scraper",
		// Two minutes of it: one that was begun counts whole.
		usd: 0.1,
		most: 0.25,
		input: (urls) => ({ username: urls, includeTranscript: true, resultsLimit: 1 }),
		said: (i) => i.transcript,
	},
};
export const apifyHears = (platform: string): boolean => Object.hasOwn(LISTENERS, platform);

const costOf = (platform: string, videos: number): number => Math.min(LISTENERS[platform].most ?? Number.POSITIVE_INFINITY, LISTENERS[platform].usd * videos) + 0.001;
/** The most US dollars it costs to hear so many videos, whichever platforms they are on. */
export const apifyWordsCost = (videos: number): number => Math.max(...Object.keys(LISTENERS).map((platform) => costOf(platform, videos)));

/** Characters kept of what is said: the start, and the end, where it says what to do next. */
const START = 4000;
const END = 1000;
const kept = (said: unknown): string => {
	const text = typeof said === "string" ? said.replace(/\s+/g, " ").trim() : "";
	return text.length > START + END ? `${cutText(text, START)} […] ${cutText(text.slice(-END), END)}` : cutText(text, START + END);
};

/** The words of each video, by its id: empty for one that says nothing, or whose words are not to be had. One that a stopped run did not come to is not among them. */
export async function readApifyWords(key: string, platform: string, videos: ReadonlyArray<{ id: string; url: string }>, fetchImpl: FetchLike = fetch): Promise<Map<string, string>> {
	const listener = LISTENERS[platform];
	if (!listener || videos.length === 0) return new Map();
	const { items, whole } = await runActor(key, listener.actor ?? SCRAPERS[platform].actor, listener.input(videos.map((v) => v.url)), listener.most ? capped(costOf(platform, videos.length)) : {}, fetchImpl);
	const said = new Map<string, string>(whole ? videos.map((v) => [v.id, ""]) : []);
	for (const item of items) said.set(idText(item.id), kept(await listener.said(item, (address) => fileOf(key, address, fetchImpl))));
	return said;
}
