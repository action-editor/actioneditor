/**
 * The question script for a topic video (§5): the fixed, ordered list the
 * Director asks before it writes a slideshow about a topic, each with a
 * default so an unattended run still has an answer. Pure: the slideshow
 * intent imports the helpers; the chat wires the UI.
 */

import { DEFAULT_LOOK, isLook, LOOKS, type Look } from "../template/components/motion";
import type { GraphicsDensity } from "@/packages/actioneditor-editor/editor/motion/types";

export const TOPIC_QUESTION_IDS = [
	"destination",
	"length",
	"voice",
	"look",
	"brand",
	"pictures",
	"density",
	"facts",
	"music",
] as const;

export type TopicQuestionId = (typeof TOPIC_QUESTION_IDS)[number];

export const TOPIC_DESTINATIONS = ["16:9", "9:16", "1:1", "4:5"] as const;
export type TopicDestination = (typeof TOPIC_DESTINATIONS)[number];
export const TOPIC_VOICE_MODES = ["explain", "read", "off"] as const;
export type TopicVoiceMode = (typeof TOPIC_VOICE_MODES)[number];
export const TOPIC_PICTURES = ["local", "ai", "stock", "none"] as const;
export type TopicPictures = (typeof TOPIC_PICTURES)[number];
export const TOPIC_FACTS = ["sources", "model", "web"] as const;
export type TopicFacts = (typeof TOPIC_FACTS)[number];
export const TOPIC_MUSIC = ["auto", "none", "url"] as const;
export type TopicMusic = (typeof TOPIC_MUSIC)[number];

export interface TopicAnswers {
	/** Aspect ratio of the destination. */
	destination?: TopicDestination;
	/** Seconds. */
	length?: number;
	voice?: TopicVoiceMode;
	/** Kokoro voice id, when the voice is on. */
	voiceId?: string;
	look?: Look;
	/** Brand guide id, "none", or a short description. */
	brand?: string;
	pictures?: TopicPictures;
	density?: GraphicsDensity;
	facts?: TopicFacts;
	music?: TopicMusic;
	musicUrl?: string;
}

export interface TopicQuestion {
	id: TopicQuestionId;
	/** What the chat asks. */
	prompt: string;
	options?: readonly string[];
	/** The answer an unattended run takes. */
	default: string | number;
}

export const TOPIC_DEFAULTS: Required<Pick<TopicAnswers, "destination" | "length" | "voice" | "voiceId" | "look" | "brand" | "pictures" | "density" | "facts" | "music">> = Object.freeze({
	destination: "16:9",
	length: 60,
	voice: "explain",
	voiceId: "af_heart",
	look: DEFAULT_LOOK,
	brand: "none",
	pictures: "local",
	density: "medium",
	facts: "sources",
	music: "auto",
});

export const TOPIC_QUESTIONS: readonly TopicQuestion[] = Object.freeze([
	{ id: "destination", prompt: "Where will it play? Landscape (16:9), vertical (9:16), square (1:1) or portrait (4:5).", options: TOPIC_DESTINATIONS, default: TOPIC_DEFAULTS.destination },
	{ id: "length", prompt: "How long, in seconds?", default: TOPIC_DEFAULTS.length },
	{ id: "voice", prompt: "A voice that explains each slide, one that reads the lines, or no voice?", options: TOPIC_VOICE_MODES, default: TOPIC_DEFAULTS.voice },
	{ id: "look", prompt: "Which look? Clean, punchy, playful, corporate or cinematic.", options: LOOKS, default: TOPIC_DEFAULTS.look },
	{ id: "brand", prompt: "Use a brand guide? Name one, or say none.", default: TOPIC_DEFAULTS.brand },
	{ id: "pictures", prompt: "Pictures from your files, AI pictures, stock, or none?", options: TOPIC_PICTURES, default: TOPIC_DEFAULTS.pictures },
	{ id: "density", prompt: "How many motion graphics? Light, medium or heavy.", options: ["light", "medium", "heavy"], default: TOPIC_DEFAULTS.density },
	{ id: "facts", prompt: "Facts from your sources only, from the model, or looked up on the web?", options: TOPIC_FACTS, default: TOPIC_DEFAULTS.facts },
	{ id: "music", prompt: "Music under it: auto-pick a bed, none, or paste a link?", options: TOPIC_MUSIC, default: TOPIC_DEFAULTS.music },
]);

function has(answers: TopicAnswers, id: TopicQuestionId): boolean {
	switch (id) {
		case "destination":
			return !!answers.destination;
		case "length":
			return typeof answers.length === "number" && answers.length > 0;
		case "voice":
			return !!answers.voice;
		case "look":
			return !!answers.look;
		case "brand":
			return typeof answers.brand === "string" && answers.brand.trim().length > 0;
		case "pictures":
			return !!answers.pictures;
		case "density":
			return !!answers.density;
		case "facts":
			return !!answers.facts;
		case "music":
			return !!answers.music;
	}
}

/** The questions still to ask, in order, skipping what is already known. */
export function pendingTopicQuestions(known: TopicAnswers = {}): TopicQuestion[] {
	return TOPIC_QUESTIONS.filter((q) => !has(known, q.id));
}

/** Every answer filled from the defaults, with unknown values dropped. */
export function applyTopicDefaults(answers: TopicAnswers = {}): Required<Omit<TopicAnswers, "musicUrl">> & Pick<TopicAnswers, "musicUrl"> {
	const destination = (TOPIC_DESTINATIONS as readonly string[]).includes(answers.destination ?? "") ? (answers.destination as TopicDestination) : TOPIC_DEFAULTS.destination;
	const length = typeof answers.length === "number" && Number.isFinite(answers.length) && answers.length >= 10 ? Math.min(600, Math.round(answers.length)) : TOPIC_DEFAULTS.length;
	const voice = (TOPIC_VOICE_MODES as readonly string[]).includes(answers.voice ?? "") ? (answers.voice as TopicVoiceMode) : TOPIC_DEFAULTS.voice;
	const voiceId = voice === "off" ? "" : answers.voiceId?.trim() || TOPIC_DEFAULTS.voiceId;
	const look = isLook(answers.look) ? answers.look : TOPIC_DEFAULTS.look;
	const brand = answers.brand?.trim() || TOPIC_DEFAULTS.brand;
	const pictures = (TOPIC_PICTURES as readonly string[]).includes(answers.pictures ?? "") ? (answers.pictures as TopicPictures) : TOPIC_DEFAULTS.pictures;
	const density = answers.density === "light" || answers.density === "medium" || answers.density === "heavy" ? answers.density : TOPIC_DEFAULTS.density;
	const facts = (TOPIC_FACTS as readonly string[]).includes(answers.facts ?? "") ? (answers.facts as TopicFacts) : TOPIC_DEFAULTS.facts;
	const music = (TOPIC_MUSIC as readonly string[]).includes(answers.music ?? "") ? (answers.music as TopicMusic) : TOPIC_DEFAULTS.music;
	const musicUrl = music === "url" && answers.musicUrl && /^https?:\/\//.test(answers.musicUrl) ? answers.musicUrl : undefined;
	return { destination, length, voice, voiceId, look, brand, pictures, density, facts, music: musicUrl ? "url" : music === "url" ? TOPIC_DEFAULTS.music : music, ...(musicUrl ? { musicUrl } : {}) };
}

/**
 * The one-line header the writer sees, stable for the same answers:
 * `FORMAT: 16:9 60s · VOICE: af_heart explain · LOOK: punchy · PICTURES: local · DENSITY: medium`.
 */
export function topicPlanHeader(answers: TopicAnswers = {}): string {
	const a = applyTopicDefaults(answers);
	const voice = a.voice === "off" ? "none" : `${a.voiceId} ${a.voice}`;
	const parts = [
		`FORMAT: ${a.destination} ${a.length}s`,
		`VOICE: ${voice}`,
		`LOOK: ${a.look}`,
		`PICTURES: ${a.pictures}`,
		`DENSITY: ${a.density}`,
	];
	if (a.brand !== "none") parts.push(`BRAND: ${a.brand}`);
	if (a.facts !== "sources") parts.push(`FACTS: ${a.facts}`);
	if (a.music !== "auto") parts.push(`MUSIC: ${a.musicUrl ?? a.music}`);
	return parts.join(" · ");
}

/** Read an answer typed in the chat for the question being asked. */
export function readTopicAnswer(id: TopicQuestionId, text: string): Partial<TopicAnswers> | null {
	const t = text.trim().toLowerCase();
	if (!t) return null;
	switch (id) {
		case "destination": {
			if (/\b(16:9|landscape|youtube|wide)\b/.test(t)) return { destination: "16:9" };
			if (/\b(9:16|vertical|tiktok|reels?|shorts?|portrait video)\b/.test(t)) return { destination: "9:16" };
			if (/\b(1:1|square)\b/.test(t)) return { destination: "1:1" };
			if (/\b(4:5|portrait)\b/.test(t)) return { destination: "4:5" };
			return null;
		}
		case "length": {
			const m = /(\d+(?:\.\d+)?)\s*(min|minute|minutes|m)\b/.exec(t) ?? null;
			if (m) return { length: Math.round(Number(m[1]) * 60) };
			const s = /(\d+)\s*(s|sec|secs|seconds?)?\b/.exec(t);
			return s ? { length: Number(s[1]) } : null;
		}
		case "voice": {
			if (/\b(no voice|none|silent|off|without)\b/.test(t)) return { voice: "off" };
			if (/\b(read|reads|lines)\b/.test(t)) return { voice: "read" };
			if (/\b(explain|explains|talk|narrat)/.test(t)) return { voice: "explain" };
			return null;
		}
		case "look": {
			const m = new RegExp(`\\b(${LOOKS.join("|")})\\b`).exec(t);
			return m ? { look: m[1] as Look } : null;
		}
		case "brand":
			return { brand: /\b(no|none|skip)\b/.test(t) ? "none" : text.trim().slice(0, 80) };
		case "pictures": {
			if (/\b(none|no pictures|text only)\b/.test(t)) return { pictures: "none" };
			if (/\b(ai|generate|generated)\b/.test(t)) return { pictures: "ai" };
			if (/\bstock\b/.test(t)) return { pictures: "stock" };
			if (/\b(mine|my files|local|files|uploads?)\b/.test(t)) return { pictures: "local" };
			return null;
		}
		case "density": {
			if (/\b(light|few|fewer|less)\b/.test(t)) return { density: "light" };
			if (/\b(heavy|many|lots|more)\b/.test(t)) return { density: "heavy" };
			if (/\b(medium|normal|some)\b/.test(t)) return { density: "medium" };
			return null;
		}
		case "facts": {
			if (/\b(web|internet|look (it )?up|search)\b/.test(t)) return { facts: "web" };
			if (/\b(model|ai|make (it|them) up|whatever)\b/.test(t)) return { facts: "model" };
			if (/\b(sources?|my files|only)\b/.test(t)) return { facts: "sources" };
			return null;
		}
		case "music": {
			const url = /https?:\/\/\S+/.exec(text.trim())?.[0];
			if (url) return { music: "url", musicUrl: url };
			if (/\b(none|no music|silent|without)\b/.test(t)) return { music: "none" };
			if (/\b(auto|pick|yes|some)\b/.test(t)) return { music: "auto" };
			return null;
		}
	}
}
