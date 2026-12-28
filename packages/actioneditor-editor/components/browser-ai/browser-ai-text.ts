"use client";

import { useFormatter, useTranslations } from "use-intl";
import type { ModelFamily } from "@/lib/browser-ai/types";
import { llmIdLabel } from "@/lib/llm/backends/own-models";

const GB = 1024 * 1024 * 1024;
const MB = 1024 * 1024;

/**
 * In-browser AI text in the reader's language, for BrowserAiStatus and
 * BrowserAiModelPicker. lib/browser-ai keeps its English (logs, the AI
 * Director and the MCP read it); these are the display copies, keyed under
 * `aiModels.browserAi`.
 */
/**
 * A plain translator for `aiModels.browserAi`. The family keys are built at run
 * time, and use-intl's key-checked signature on them is too deep for tsc (TS2589/TS2590).
 */
type BrowserAiT = {
	(key: string, values?: Record<string, string | number>): string;
	has(key: string): boolean;
};

export function useBrowserAiText() {
	const t = useTranslations("aiModels.browserAi") as unknown as BrowserAiT;
	const format = useFormatter();
	const num = (n: number) => format.number(n, { maximumFractionDigits: 1 });

	/** lib/browser-ai/types formatBytes, with the number in the reader's locale: "2,7 GB". */
	const bytes = (n: number): string => {
		if (!Number.isFinite(n) || n <= 0) return `${num(0)} MB`;
		if (n >= GB) {
			const gb = n / GB;
			return `${num(gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10)} GB`;
		}
		return `${num(Math.max(1, Math.round(n / MB)))} MB`;
	};

	/** A catalog size label ("~2.7 GB", "1.1 GB") with the number in the reader's locale; `about` spells out the "~". */
	const sizeLabel = (label: string | undefined, about = false): string | null => {
		const raw = label?.trim();
		if (!raw) return null;
		const m = /^(~\s*)?([\d.]+)\s*(GB|MB|KB)$/.exec(raw);
		if (!m) return about ? raw.replace(/^~\s*/, `${t("about")} `) : raw;
		const size = `${num(Number(m[2]))} ${m[3]}`;
		if (!m[1]) return size;
		return about ? t("aboutSize", { size }) : `~${size}`;
	};

	/** lib/browser-ai/model-manager labelFor, with the family's name translated. */
	const modelLabel = (family: ModelFamily, variant: string | null): string => {
		const key = `families.${family}`;
		const base = t.has(key) ? t(key) : family;
		if (family === "llm" && variant) {
			return llmIdLabel(variant.includes(":") ? variant.slice(variant.indexOf(":") + 1) : variant);
		}
		const at = variant ? variant.lastIndexOf("@") : -1;
		if (variant && at > 0 && family !== "llm") {
			const repo = variant.slice(0, at);
			return `${base} (${repo.slice(repo.lastIndexOf("/") + 1)}, ${variant.slice(at + 1).split(":")[0]})`;
		}
		return variant && family !== "llm" ? `${base} (${variant})` : base;
	};

	return { t, bytes, sizeLabel, modelLabel, num };
}
