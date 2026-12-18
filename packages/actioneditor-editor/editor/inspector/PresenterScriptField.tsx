/**
 * PresenterScriptField — the words, and the topic that can write them.
 *
 * Shared by the add-a-presenter panel and the clip inspector so that generating
 * a script from a topic is available wherever a script is: an existing
 * presenter is the one most likely to need rewriting, and it was the surface
 * that did not offer it.
 */

import { Loader2, RotateCcw, Sparkles } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "use-intl";
import { ownKeyAnswers } from "@/lib/browser-ai/own-key-route";
import { BrowserLLMEngine, type LLMStatus } from "@/lib/llm/engine";
import { toast } from "../../stores/notification-store";
import { ScriptTranslationBox } from "./ScriptTranslationBox";

const GENERATE_SCRIPT_PROMPT = `You are a scriptwriter. The user will give you a topic. Write a short, engaging 30–60 second presenter script suitable for a video narration. The script should sound natural and conversational. Output ONLY the script text, no stage directions, no labels, no formatting.`;

const inputCls =
	"w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary text-text-primary placeholder:text-text-muted focus:ring-1 focus:ring-primary/50 outline-none";
const labelCls =
	"text-10px font-medium text-text-muted uppercase tracking-wider block mb-1";

/** Rough spoken length, at the ~2.5 words per second Kokoro averages. */
export function estimateScriptSeconds(script: string): number {
	const words = script.trim().split(/\s+/).filter(Boolean).length;
	return Math.round(words / 2.5);
}

export const PresenterScriptField: React.FC<{
	script: string;
	onScriptChange: (next: string) => void;
	/** Written under the box, e.g. a warning that the script outruns the timeline. */
	footer?: React.ReactNode;
	voiceId?: string;
	translation?: string;
	onTranslationChange?: (next: string) => void;
}> = ({ script, onScriptChange, footer, voiceId, translation, onTranslationChange }) => {
	const t = useTranslations("inspector.presenterScriptField");
	const scriptId = useId();
	const [topic, setTopic] = useState("");
	const [generating, setGenerating] = useState(false);
	// The answer so far, while a streaming backend writes it; null otherwise.
	const [draft, setDraft] = useState<string | null>(null);
	const [llmStatus, setLlmStatus] = useState<LLMStatus>("unloaded");

	useEffect(() => {
		const engine = BrowserLLMEngine.getInstance();
		setLlmStatus(engine.status);
		return engine.subscribe(setLlmStatus);
	}, []);

	const handleGenerateScript = useCallback(async () => {
		const topicText = topic.trim();
		if (!topicText) {
			toast.warning(t("topicRequiredTitle"), t("topicRequiredBody"));
			return;
		}
		setGenerating(true);
		setDraft("");
		try {
			if (BrowserLLMEngine.getInstance().status !== "ready" && !ownKeyAnswers("contentWriting")) {
				toast.info(t("loadingModelTitle"), t("loadingModelBody"));
			}
			// The lease guarantees the content-writing model for the whole
			// generation; the old "any model that happens to be ready" path wrote
			// scripts with whatever the clipper had loaded.
			const { withLlm } = await import("@/lib/browser-ai/llm-session");
			const result = await withLlm(
				{ task: "contentWriting", reason: "presenter script", priority: "interactive" },
				// Through the lease: the device's writing model, or the account's own key.
				(lease) =>
					lease.complete(`Topic: ${topicText}\n\nWrite the presenter script:`, {
						systemPrompt: GENERATE_SCRIPT_PROMPT,
						temperature: 0.7,
						maxTokens: 400,
						// A backend that streams (a plugin's can) shows the script as it is written.
						onDelta: (text) => setDraft((prev) => (prev ?? "") + text),
					}),
			);
			if (result) {
				onScriptChange(result.trim());
				toast.success(t("generatedTitle"), t("generatedBody"));
			} else {
				toast.warning(t("emptyTitle"), t("emptyBody"));
			}
		} catch (err) {
			console.error("[PresenterScriptField] script generation failed:", err);
			toast.error(t("failedTitle"), t("failedBody"));
		} finally {
			setGenerating(false);
			setDraft(null);
		}
	}, [topic, onScriptChange, t]);

	const words = script.trim().split(/\s+/).filter(Boolean).length;

	return (
		<div className="space-y-2">
			<label htmlFor={scriptId} className={labelCls}>{t("script")}</label>

			<div className="flex gap-1.5">
				<input
					type="text"
					value={topic}
					onChange={(e) => setTopic(e.target.value)}
					placeholder={t("topicPlaceholder")}
					className={`${inputCls} flex-1`}
					onKeyDown={(e) => {
						if (e.key === "Enter" && !generating) void handleGenerateScript();
					}}
				/>
				<button
					type="button"
					onClick={() => void handleGenerateScript()}
					disabled={generating || !topic.trim()}
					title={
						llmStatus === "ready"
							? t("generateTitle")
							: t("loadAndGenerateTitle")
					}
					className="shrink-0 px-2.5 py-1.5 rounded-lg text-1 font-medium bg-primary/10 text-primary hover:bg-primary/20 disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex items-center gap-1"
				>
					{generating ? (
						<Loader2 className="w-3.5 h-3.5 animate-spin" />
					) : (
						<Sparkles className="w-3.5 h-3.5" />
					)}
					{t("generate")}
				</button>
			</div>

			<textarea
				id={scriptId}
				value={generating && draft ? draft : script}
				readOnly={generating && !!draft}
				onChange={(e) => onScriptChange(e.target.value)}
				placeholder={t("scriptPlaceholder")}
				rows={4}
				className={`${inputCls} resize-none`}
			/>

			{script.trim() && (
				<div className="flex items-center justify-between">
					<span className="text-9px text-text-muted">
						{t("wordCount", { words, seconds: estimateScriptSeconds(script) })}
					</span>
					<button
						type="button"
						onClick={() => onScriptChange("")}
						className="text-10px text-text-muted hover:text-text-secondary flex items-center gap-0.5 transition-colors"
					>
						<RotateCcw className="w-2.5 h-2.5" /> {t("clear")}
					</button>
				</div>
			)}

			{voiceId && onTranslationChange ? (
				<ScriptTranslationBox
					script={script}
					voiceId={voiceId}
					translation={translation ?? ""}
					onTranslationChange={onTranslationChange}
				/>
			) : null}

			{footer}
		</div>
	);
};

export default PresenterScriptField;
