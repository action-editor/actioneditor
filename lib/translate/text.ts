/**
 * Translate a script for the voice that reads it. One call for every surface:
 * the translation box, speech before it is synthesized, the Director's
 * storyboard. A guest translates in this tab (opus-mt or M2M100 through
 * transformers.js, `packages/actioneditor-editor/services/browser-translate`); an
 * account with cloud compute asks the server (the same models on a box) and falls back
 * to this tab when the server cannot; a Free account is sent back to this tab
 * whenever it can translate here (a phone cannot, so it keeps the server). Browser-safe.
 */

import { browserAiText, pageLanguageName } from "../i18n/page-text";
import type { DownloadMode } from "../browser-ai/download-consent";
import { planTranslation, TRANSLATE_LANGS, translationRoute } from "../browser-ai/translate-models";
import { getEditorHost } from "@/packages/editor-host";
import { type ClaudePlan, claudeChoice, claudePlan } from "../llm/backends/claude-plan-backend";
import { isMobileBrowser } from "../device/mobile";
import { phoneRefusedMessage } from "../device/phone-local-ai";
import { detectScriptLang, LANG_NAME } from "../speech/script-lang";

/** The languages captions and social copy can be made in: what the models here and on the boxes speak. */
export const OUTPUT_LANGUAGES: ReadonlyArray<{ code: string; name: string }> = TRANSLATE_LANGS.map((code) => ({
	code,
	name: LANG_NAME[code] ?? code,
}));

/** A language's name for a prompt or a label; the code when unknown. */
export function languageName(code: string | null | undefined): string {
	const key = (code ?? "").split("-")[0].toLowerCase();
	return LANG_NAME[key] ?? key;
}

/** The same for a language outside the list, which Claude can translate too: "German". */
function anyLanguageName(code: string): string {
	return LANG_NAME[code] ?? new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
}

export interface TranslateTextInput {
	text: string;
	/** Two-letter code; detected from the text when missing. */
	source?: string;
	target: string;
	signal?: AbortSignal;
	onStatus?: (text: string) => void;
	/**
	 * A translation model's first use in this tab is a download (about 110 MB
	 * a pair, 610 MB for M2M100): "ask" (the default) shows the question,
	 * "never" translates here only with a model that is here already.
	 */
	download?: DownloadMode;
}

export interface TranslateTextResult {
	text: string;
	/** Where it was done. */
	where: "tab" | "server" | "space";
}

/** Whether this tab could translate the pair at all (the model list is the limit). */
export async function canTranslateInTab(source: string, target: string): Promise<boolean> {
	const { planTranslation } = await import("@/lib/browser-ai/translate-models");
	return planTranslation(source, target) !== null;
}

async function inTab(input: TranslateTextInput & { source: string }): Promise<TranslateTextResult> {
	// On a phone a translation model loads only when its browser can hold it
	// (lib/device/local-ai-fit.ts: a pair with its own small model fits even an
	// iPhone). No prompt: the translation box asks on its own, without a
	// click, and shows this line.
	const refused = phoneRefusedMessage(
		(translationRoute(input.source, input.target) ?? []).some(
			(leg) => planTranslation(leg.source, leg.target)?.kind === "m2m100",
		)
			? "translate-m2m100"
			: "translate",
	);
	if (refused) throw new Error(`${refused} Type the translation.`);
	const { translateInTab } = await import("@/packages/actioneditor-editor/services/browser-translate/client");
	const out = await translateInTab({
		text: input.text,
		source: input.source,
		target: input.target,
		signal: input.signal,
		download: input.download,
		onProgress: (p) => input.onStatus?.(p.message),
	});
	return { text: out.text.trim(), where: "tab" };
}

/**
 * In the copy published as a Claude artifact no translation model can be
 * downloaded: Claude translates, on the person's own Claude plan
 * (lib/llm/backends/claude-plan-backend.ts), any pair of languages.
 */
async function withClaude(input: TranslateTextInput & { source: string }, plan: ClaudePlan): Promise<TranslateTextResult> {
	const picked = claudeChoice();
	const out = await plan.complete(
		`Translate the text between the lines of dashes from ${anyLanguageName(input.source)} to ${anyLanguageName(input.target)}. Keep the line breaks exactly: one line out for each line in, in the same order. Reply with the translation only, no quotes and no notes.\n-----\n${input.text}\n-----`,
		{
			signal: input.signal,
			modelTier: "default",
			...(picked.model ? { model: picked.model } : {}),
			...(picked.effort ? { effort: picked.effort } : {}),
		},
	);
	const text = out.text.replace(/^\s*-{3,}\s*\n?|\n?\s*-{3,}\s*$/g, "").trim();
	if (!text) throw new Error(browserAiText("translate.empty"));
	return { text, where: "tab" };
}

async function onServer(input: TranslateTextInput & { source: string }, tabCan: boolean): Promise<TranslateTextResult> {
	const res = await fetch("/api/ai-content/translate", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ text: input.text, source: input.source, target: input.target, tabCan }),
		signal: input.signal,
	});
	const data = (await res.json().catch(() => null)) as { text?: string; error?: string } | null;
	if (!res.ok) throw new Error(data?.error || browserAiText("translate.failed", { status: res.status }));
	const text = typeof data?.text === "string" ? data.text.trim() : "";
	if (!text) throw new Error(browserAiText("translate.empty"));
	return { text, where: "server" };
}

/** Pure: a text written in capitals throughout ("HOW TO BAKE BREAD"), as titles often are. */
export function inCapitals(text: string): boolean {
	return (text.match(/\p{Lu}/gu)?.length ?? 0) > 2 && !/\p{Ll}/u.test(text);
}

/** Pure: the same text as sentences: "How to bake bread". */
export function asSentences(text: string): string {
	return text
		.toLowerCase()
		.replace(/(^|[.!?…]\s+|\n\s*)(\p{L})/gu, (_all, before: string, letter: string) => before + letter.toUpperCase())
		.replace(/\bi\b(?=['’\s])/g, "I");
}

/** Pure: the translated block split back into as many lines as went in, or null when the count differs. */
export function splitTranslatedLines(translated: string, count: number): string[] | null {
	const lines = translated
		.split(/\r?\n/)
		.map((l) => l.trim())
		.filter(Boolean);
	return lines.length === count ? lines : null;
}

/**
 * Translate many short lines (caption cues) keeping them one to one. Lines go
 * over together, in batches, so neighbours give each other context; when the
 * model merges or splits lines the batch is redone line by line.
 */
export async function translateLines(
	lines: readonly string[],
	target: string,
	opts: { source?: string; signal?: AbortSignal; onStatus?: (text: string) => void; batch?: number; download?: DownloadMode } = {},
): Promise<string[]> {
	const out: string[] = [];
	const size = Math.max(1, opts.batch ?? 12);
	for (let i = 0; i < lines.length; i += size) {
		const batch = lines.slice(i, i + size);
		opts.onStatus?.(browserAiText("translate.captionsProgress", { done: Math.min(lines.length, i + batch.length), total: lines.length }));
		const joined = await translateText({ text: batch.join("\n"), target, source: opts.source, signal: opts.signal, download: opts.download });
		const split = splitTranslatedLines(joined.text, batch.length);
		if (split) {
			out.push(...split);
			continue;
		}
		for (const line of batch) {
			out.push((await translateText({ text: line, target, source: opts.source, signal: opts.signal, download: opts.download })).text || line);
		}
	}
	return out;
}

/**
 * The translation, or a throw with a line the box can show. Same language in
 * and out, or nothing to translate, returns the text as is.
 */
export async function translateText(input: TranslateTextInput): Promise<TranslateTextResult> {
	const text = input.text.trim();
	const target = input.target.split("-")[0].toLowerCase();
	const source = (input.source || detectScriptLang(text) || "en").split("-")[0].toLowerCase();
	if (!text || !target || source === target) return { text, where: "tab" };
	const req = { ...input, text, source, target };
	const plan = claudePlan();
	if (plan) return withClaude(req, plan);
	// The small models read capitals letter by letter: "HOW TO BAKE BREAD" came back as "CÓMO HACER EL MADERA"
	// (opus-mt en→es, 2026-12-30). They get a sentence, and its translation is set in capitals again.
	const calm = asSentences(text);
	if (inCapitals(text) && calm !== text) {
		const out = await translateText({ ...req, text: calm });
		return { ...out, text: out.text.toLocaleUpperCase(target) };
	}
	const cloud = getEditorHost().compute.cloud;
	const noModel = () => new Error(browserAiText("translate.noModel", { source: pageLanguageName(source), target: pageLanguageName(target) }));
	// No tab fallback for an account on a phone: the server's answer stands.
	const tabCan = cloud ? !isMobileBrowser() && (await canTranslateInTab(source, target)) : await canTranslateInTab(source, target);
	// The person's order (AI Models → Where work runs → Translation, lib/node-link/router.ts): with none
	// set, an account's cloud first, then this tab, then their Spaces; a guest's tab, then their Spaces.
	const { workPlan } = await import("../node-link/browser-spaces");
	const steps = typeof window === "undefined" ? [] : workPlan("translation", { deviceCan: tabCan, cloud });
	if (!steps.length) {
		if (!cloud) throw noModel();
		return onServer(req, tabCan);
	}
	let lastErr: unknown = null;
	for (const [i, step] of steps.entries()) {
		if (i > 0 && step.place === "device") input.onStatus?.(browserAiText("translate.inBrowser"));
		try {
			if (step.place === "device") return await inTab(req);
			// A Free account is sent back here by the server when this tab can do it.
			if (step.place === "cloud") return await onServer(req, tabCan);
			if (step.space) {
				const { translateOnSpace } = await import("@/packages/actioneditor-editor/services/peer-work");
				return { text: await translateOnSpace({ space: step.space, text, source, target, signal: input.signal, onStatus: input.onStatus }), where: "space" };
			}
		} catch (err) {
			if (input.signal?.aborted) throw err;
			lastErr = err;
		}
	}
	throw lastErr ?? noModel();
}
