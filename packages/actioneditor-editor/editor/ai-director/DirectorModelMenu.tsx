"use client";

import React, { useEffect, useRef, useSyncExternalStore } from "react";
import { forgetDownloadDeclines, isDownloadConsentError } from "@/lib/browser-ai/download-consent";
import { useTranslations } from "use-intl";
import {
	CLAUDE_MODELS,
	type ClaudeEffort,
	claudeChoice,
	claudeFellBack,
	claudePlan,
	setClaudeChoice,
	subscribeClaude,
} from "@/lib/llm/backends/claude-plan-backend";
import type { LLMStatus } from "@/lib/llm/engine";
import {
	BUILTIN_AI_ID,
	BUILTIN_AI_LABEL,
	browserDirectorModels,
	directorModelLabel,
	getDirectorModelChoice,
	isBrowserDirectorChoice,
	setDirectorModelChoice,
	subscribeDirectorChoice,
} from "@/lib/ai-director/model-choice";
import { ensureDirectorLocalModel } from "@/lib/ai-director/director-runtime";
import { primeOwnKeysHere } from "@/lib/llm/own-keys/here";
import { OWN_KEY_DIRECTOR_ID } from "@/lib/llm/own-keys/uses";
import { BrowserAiModelPicker } from "../../components/browser-ai/BrowserAiModelPicker";
import { useBrowserAi } from "../../components/browser-ai/useBrowserAi";
import { useOwnModels } from "../../components/browser-ai/useOwnModels";

export function useDirectorModelChoice(): string {
	// The account's own key loads after the page: the subscription below fires
	// when it arrives, and the choice then reads "ownkey" on a device that picked it.
	useEffect(() => {
		primeOwnKeysHere();
	}, []);
	return useSyncExternalStore(
		subscribeDirectorChoice,
		getDirectorModelChoice,
		() => BUILTIN_AI_ID,
	);
}

/**
 * Built In AI, or one of the models this browser can load. The select is the
 * shared picker in its menu form; this wrapper keeps the Director's own
 * behaviour: a phone falls back to Built In AI, and a chosen browser model is
 * warmed through the shared session as soon as it is picked, after a yes to
 * its download when it is not in this browser yet. The account's own key is
 * neither: nothing loads here, and a phone may use it.
 */
export const DirectorModelMenu: React.FC<{
	className?: string;
	/** Dark editor chrome uses neutral colors. The help panel uses the app theme. */
	variant?: "app" | "editor";
}> = ({ className, variant = "app" }) => {
	const choice = useDirectorModelChoice();
	const { probe } = useBrowserAi();
	const isMobile = probe ? probe.isMobile : null;

	const tr = useTranslations("aiModels.picker");
	// In the Claude artifact every model here is answered by Claude on the
	// person's own plan (lib/llm/backends/claude-plan-backend.ts). The bridge
	// puts it on the page a moment after load, so look again for a while.
	const [claude, setClaude] = React.useState(false);
	useEffect(() => {
		if (claudePlan()) return setClaude(true);
		let tries = 0;
		const timer = setInterval(() => {
			if (claudePlan()) setClaude(true);
			if (claudePlan() || ++tries > 24) clearInterval(timer);
		}, 500);
		return () => clearInterval(timer);
	}, []);

	const picked = useSyncExternalStore(subscribeClaude, claudeChoice, claudeChoice);
	const fellBack = useSyncExternalStore(subscribeClaude, claudeFellBack, () => null);

	const ownModels = useOwnModels();
	const localModels = React.useMemo(() => {
		// browserDirectorModels reads the person's own models from where they are kept.
		void ownModels;
		return isMobile == null ? [] : browserDirectorModels({ isMobile });
	}, [isMobile, ownModels]);

	useEffect(() => {
		// Claude stands in for a model of this browser, so one has to be the choice.
		if (claude && choice === BUILTIN_AI_ID && localModels[0]) return setDirectorModelChoice(localModels[0].id);
		if (isMobile == null || !isBrowserDirectorChoice(choice)) return;
		if (localModels.some((model) => model.id === choice)) return;
		setDirectorModelChoice(BUILTIN_AI_ID);
	}, [choice, claude, isMobile, localModels]);

	// Showing the menu warms a model that is already downloaded and nothing
	// more. Picking one in the select asks before its download (onPicked); a
	// message to the Director asks too, when the model is still not here.
	const pickedRef = useRef<string | null>(null);
	useEffect(() => {
		if (isMobile == null || !isBrowserDirectorChoice(choice)) return;
		if (!localModels.some((model) => model.id === choice)) return;
		if (pickedRef.current === choice) return;
		void ensureDirectorLocalModel(choice, () => {}).catch((err) => {
			if (!isDownloadConsentError(err)) console.warn("[ai-director] browser model failed:", err);
		});
	}, [choice, isMobile, localModels]);

	const onPicked = (modelId: string) => {
		if (!isBrowserDirectorChoice(modelId) || !localModels.some((model) => model.id === modelId)) return;
		pickedRef.current = modelId;
		forgetDownloadDeclines();
		void ensureDirectorLocalModel(modelId, () => {}, { download: "ask" })
			.catch((err) => {
				if (!isDownloadConsentError(err)) console.warn("[ai-director] browser model failed:", err);
			})
			.finally(() => {
				if (pickedRef.current === modelId) pickedRef.current = null;
			});
	};

	const claudeSelect =
		variant === "editor"
			? "min-w-0 flex-1 rounded bg-gray-3 px-2 py-1 text-11px font-medium text-gray-12 outline-none"
			: "min-w-0 flex-1 text-11px px-2 py-1.5 rounded border border-border bg-background-secondary text-text-primary focus:outline-none focus:ring-1 focus:ring-primary/40";

	if (claude) {
		return (
			<div className={`flex min-w-0 flex-col gap-1 ${className ?? ""}`}>
				<div className="flex min-w-0 gap-1">
					<select
						aria-label={tr("menu.claudeModel")}
						value={picked.model ?? ""}
						onChange={(e) => setClaudeChoice({ ...picked, model: e.target.value || null })}
						className={claudeSelect}
					>
						<option value="">{tr("menu.claudeAutoModel")}</option>
						{CLAUDE_MODELS.map((m) => (
							<option key={m.id} value={m.id}>
								{m.label}
							</option>
						))}
					</select>
					<select
						aria-label={tr("menu.claudeEffort")}
						value={picked.effort ?? ""}
						onChange={(e) => setClaudeChoice({ ...picked, effort: (e.target.value || null) as ClaudeEffort | null })}
						className={claudeSelect}
					>
						<option value="">{tr("menu.claudeAutoEffort")}</option>
						<option value="low">{tr("menu.claudeEffortLow")}</option>
						<option value="medium">{tr("menu.claudeEffortMedium")}</option>
						<option value="high">{tr("menu.claudeEffortHigh")}</option>
					</select>
				</div>
				{fellBack ? (
					<p className="text-10px text-amber-11">
						{tr("menu.claudeFellBack", { model: CLAUDE_MODELS.find((m) => m.id === fellBack)?.label ?? fellBack })}
					</p>
				) : null}
				<p className="text-10px opacity-70">{tr("menu.claudePlanNote")}</p>
			</div>
		);
	}

	return (
		<BrowserAiModelPicker
			scope="director"
			variant="menu"
			tone={variant === "editor" ? "neutral" : "editor"}
			className={className}
			onPicked={onPicked}
		/>
	);
};

export function directorStatusLabel(choice: string, status: LLMStatus): string {
	if (choice === BUILTIN_AI_ID) return BUILTIN_AI_LABEL;
	// The account's key answers from the provider: nothing loads, so no loading or failed state.
	if (choice === OWN_KEY_DIRECTOR_ID) return directorModelLabel(choice);
	const name = directorModelLabel(choice);
	if (status === "loading") return `Loading ${name}…`;
	if (status === "error") return `${name} failed to load`;
	return name;
}
