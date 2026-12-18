"use client";

import { ChevronLeft, ChevronRight, Loader2, Moon, Plus, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { useEffect, useMemo, useRef } from "react";
import { canvasRatioId } from "@/lib/bulk-generate/row-templates";
import { getEditorHost } from "@/packages/editor-host";
import {
	buildEditorTabs,
	type EditorTab,
	type PipelineLike,
	pipelineIdForTemplate,
	type TabRatio,
	tabForSession,
} from "@/lib/editor/tab-groups";
import {
	activateEditorTab,
	adoptCurrentEditorTab,
	closeEditorTab,
	openEditorTab,
} from "../services/editor-tabs";
import { useEditorTabsStore } from "../stores/editor-tabs-store";
import { scrollAreaBy, useScrollEdges } from "../hooks/useScrollEdges";
import { useProjectStore } from "../stores/project-store";
import { MergeRowPicker } from "./MergeRowPicker";

/**
 * EditorTabBar — the open videos, one tab each, ratios as buttons inside.
 *
 * Reads the same `editor_sessions` rows that route MCP calls, so a template an
 * agent opened appears here and the tab the user is looking at is the session an
 * unqualified agent call resolves to. That shared list is the point: the bug this
 * replaces was an agent writing tracks into whichever template happened to be
 * loaded.
 *
 * One tab per template *group*, not per template — see lib/editor/tab-groups.ts.
 * It sits in the preview bar, where the old Aspect Ratios control was, so a
 * ratio is chosen once: the buttons on the open video's tab. Each ratio button
 * is a different template and therefore a different session, so the badge for
 * "an agent is working here" belongs on the ratio, not the tab.
 */

/** How often to re-read the registry: edits land from agents, not just from here. */
const REFRESH_MS = 10_000;

/** Beyond this, tabs are still open sessions — the bar just stops drawing them. */
const MAX_VISIBLE_TABS = 6;

function hostCreateBlankTemplate(): (() => Promise<void>) | undefined {
	return (window as unknown as Record<string, unknown>)
		.__mediaEditorCreateBlankTemplate as (() => Promise<void>) | undefined;
}

export function EditorTabBar({
	pipelines = [],
	activePipelineId = null,
	onSelectPipeline,
}: {
	pipelines?: PipelineLike[];
	/** The pipeline the rail is on, so the bar only moves it when it differs. */
	activePipelineId?: string | null;
	onSelectPipeline?: (pipelineId: string | null) => void;
}) {
	const t = useTranslations("toolbar.tabBar");
	const project = useProjectStore((s) => s.project);
	const scrollRef = useRef<HTMLDivElement | null>(null);
	const edges = useScrollEdges(scrollRef, "x");
	const sessions = useEditorTabsStore((s) => s.tabs);
	const activeSessionId = useEditorTabsStore((s) => s.activeSessionId);
	const refresh = useEditorTabsStore((s) => s.refresh);

	// Register whatever this realm already has open, so arriving by direct link or
	// by the host's own template switch still produces a tab — the group tab with
	// this aspect ratio selected. The rail selection is only a fallback for the
	// pipeline stamp; changing it must not re-adopt and steal the session.
	const railPipelineId = useRef(activePipelineId);
	railPipelineId.current = activePipelineId;
	useEffect(() => {
		void adoptCurrentEditorTab({
			templateId: project.id ?? null,
			title: project.name,
			pipelineId:
				pipelineIdForTemplate(pipelines, project.id) ?? railPipelineId.current,
		});
	}, [project.id, project.name, pipelines]);

	useEffect(() => {
		// A guest has no session registry to poll.
		if (!getEditorHost().sync.account) return;
		void refresh();
		const timer = setInterval(() => void refresh(), REFRESH_MS);
		return () => clearInterval(timer);
	}, [refresh]);

	const tabs = useMemo(
		() =>
			buildEditorTabs(
				sessions.map((s) => ({
					sessionId: s.sessionId,
					templateId: s.templateId,
					name: s.name,
					status: s.status,
					lastEditAt: s.lastEditAt,
					activity: s.activity ?? null,
					pipelineId: s.pipelineId ?? null,
				})),
				pipelines,
			),
		[sessions, pipelines],
	);

	const activeTab = tabForSession(tabs, activeSessionId);
	const activeTabKey = activeTab?.key ?? null;
	const tabPipelineId = activeTab?.pipelineId ?? null;

	// Follow the tab onto its pipeline. A video's sources, Generate settings and
	// publish targets all live on the pipeline that owns its template group, so
	// leaving the rail on the previous video's pipeline would show the wrong ones
	// for what is on the canvas.
	//
	// Keyed on the tab, not on the pipeline: following every change of
	// `activePipelineId` would mean the user could never open a *different*
	// pipeline in the rail while this video is on the canvas — it would snap back.
	const followedTab = useRef<string | null>(null);
	useEffect(() => {
		if (!onSelectPipeline || !tabPipelineId || !activeTabKey) return;
		if (followedTab.current === activeTabKey) return;
		followedTab.current = activeTabKey;
		if (tabPipelineId !== activePipelineId) onSelectPipeline(tabPipelineId);
	}, [activeTabKey, tabPipelineId, activePipelineId, onSelectPipeline]);

	const selectTabPipeline = (tab: EditorTab | null) => {
		const pipelineId =
			tab?.pipelineId ?? pipelineIdForTemplate(pipelines, project.id);
		if (pipelineId && pipelineId !== activePipelineId) {
			onSelectPipeline?.(pipelineId);
		}
	};

	const openRatio = async (ratio: TabRatio, tab?: EditorTab) => {
		if (ratio.sessionId) {
			await activateEditorTab({
				sessionId: ratio.sessionId,
				templateId: ratio.templateId,
			});
		} else {
			// Not open yet: opening the ratio is opening its template, which registers a
			// new session for it.
			await openEditorTab({
				templateId: ratio.templateId,
				title: ratio.ratio ? `${ratio.ratio}` : null,
				pipelineId: tab?.pipelineId ?? null,
			});
		}
		selectTabPipeline(tab ?? activeTab);
	};

	const closeTab = async (tab: EditorTab) => {
		// A tab stands for every ratio's session, so closing it closes all of them.
		const wasActive = tab.key === activeTab?.key;
		for (const sessionId of tab.sessionIds) await closeEditorTab(sessionId);
		if (!wasActive) return;
		// Closing the tab you are looking at has to land somewhere: show the next
		// most recently edited video rather than leaving its closed template on the
		// canvas with no tab selected.
		const next = tabs.find((t) => t.key !== tab.key);
		const ratio = next?.ratios.find((r) => r.sessionId) ?? next?.ratios[0];
		if (ratio) await openRatio(ratio, next);
	};

	// Keep the open video's tab in view when it changes or the bar narrows.
	// Scrolls only the strip: scrollIntoView would also move the editor's
	// overflow-hidden ancestors.
	// biome-ignore lint/correctness/useExhaustiveDependencies: the active tab
	// is read from the DOM; its key is what says it changed.
	useEffect(() => {
		const strip = scrollRef.current;
		const active = strip?.querySelector<HTMLElement>("[data-active-tab='true']");
		if (!strip || !active) return;
		const left = active.offsetLeft - strip.offsetLeft;
		const right = left + active.offsetWidth;
		if (left < strip.scrollLeft) strip.scrollLeft = left - 24;
		else if (right > strip.scrollLeft + strip.clientWidth) {
			strip.scrollLeft = right - strip.clientWidth + 24;
		}
	}, [activeTabKey]);

	const arrowClass =
		"absolute top-1/2 -translate-y-1/2 z-10 flex items-center justify-center w-5 h-6 rounded bg-background-secondary/95 text-text-muted hover:text-text-primary shadow-sm";

	// The tabs scroll; "+" does not. With "+" inside the scroll area it sat past
	// the visible end whenever more than a few tabs were open.
	return (
		<div
			data-tour="aspect-ratio-bar"
			className="flex-1 min-w-0 flex items-center gap-1 pl-2"
		>
			<div className="relative min-w-0 flex items-center">
				{edges.before && (
					<button
						type="button"
						onClick={() => scrollAreaBy(scrollRef.current, "x", -1)}
						aria-label={t("scrollLeft")}
						title={t("scrollLeft")}
						className={`${arrowClass} left-0`}
					>
						<ChevronLeft className="w-3.5 h-3.5" />
					</button>
				)}
				<div
					ref={scrollRef}
					className={`min-w-0 flex items-center gap-1 overflow-x-auto scrollbar-none py-1 ${
						edges.before ? "pl-5" : ""
					} ${edges.after ? "pr-5" : ""}`}
				>
			{tabs.slice(0, MAX_VISIBLE_TABS).map((tab) => {
				const isActive = tab.key === activeTab?.key;
				const busy = tab.ratios.find((r) => r.activity);
				return (
					<div
						key={tab.key}
						data-active-tab={isActive ? "true" : undefined}
						className={`group flex items-center gap-1.5 shrink-0 rounded-md px-1.5 transition-colors ${
							isActive
								? "bg-background text-text-primary ring-1 ring-border"
								: "text-text-secondary hover:bg-background-tertiary"
						}`}
					>
						<button
							type="button"
							onClick={() => {
								if (isActive) {
									selectTabPipeline(tab);
									return;
								}
								const ratio =
									tab.ratios.find((r) => r.sessionId === activeSessionId) ??
									tab.ratios.find((r) => r.sessionId) ??
									tab.ratios[0];
								if (ratio) void openRatio(ratio, tab);
							}}
							className="flex items-center gap-1.5 min-w-0 max-w-ui-160 py-1 text-1"
							title={
								busy?.activity
									? t("agentRunning", { label: tab.label, tool: busy.activity.tool })
									: tab.label
							}
						>
							<span className="truncate">{tab.label}</span>
						</button>

						{/* One button per aspect ratio: each is its own template, so this is
						    also how you pick which template the tab is showing. */}
						{tab.ratios.length > 0 && (
							<div className="flex items-center gap-0.5">
								{tab.ratios.map((ratio) => {
									// The canvas on screen is this session, not
									// `project.id`: that id is the local project,
									// and the button's id is the saved template.
									// Comparing them made a 9:16 canvas say "Video".
									const isCurrent =
										(ratio.sessionId != null &&
											ratio.sessionId === activeSessionId) ||
										ratio.templateId === project.id;
									const sizeLabel =
										ratio.ratio ??
										(isCurrent
											? canvasRatioId(
													project.settings.width,
													project.settings.height,
												)
											: t("video"));
									return (
										<button
											key={`${ratio.ratio ?? "src"}:${ratio.templateId}`}
											type="button"
											onClick={() => {
												if (isCurrent) {
													selectTabPipeline(tab);
													return;
												}
												void openRatio(ratio, tab);
											}}
											title={
												isCurrent
													? t("currentlyEditing", { size: sizeLabel })
													: ratio.sessionId
														? t("switchToOpen", { size: sizeLabel })
														: t("openTemplate", { size: sizeLabel })
											}
											className={`flex items-center gap-1 px-1.5 py-0.5 rounded text-10px font-medium tabular-nums transition-colors disabled:cursor-default ${
												isCurrent
													? "bg-primary/20 text-primary ring-1 ring-primary/40"
													: ratio.sessionId
														? "text-text-secondary bg-background-tertiary hover:text-text-primary"
														: "text-text-muted hover:text-text-primary hover:bg-background-tertiary"
											}`}
										>
											{ratio.activity ? (
												<Loader2 className="w-2.5 h-2.5 animate-spin text-primary" />
											) : ratio.hibernated ? (
												// Parked, not closed: the next edit wakes it with no
												// user action.
												<Moon className="w-2.5 h-2.5" />
											) : null}
											{sizeLabel}
										</button>
									);
								})}
							</div>
						)}

						{isActive && (
							<MergeRowPicker
								pipelineId={tab.pipelineId}
								groupId={tab.groupId}
							/>
						)}

						<button
							type="button"
							onClick={() => void closeTab(tab)}
							aria-label={t("closeTab", { label: tab.label })}
							title={t("closeTab", { label: tab.label })}
							className="shrink-0 p-0.5 rounded text-text-muted hover:text-text-primary hover:bg-background-tertiary"
						>
							<X className="w-3 h-3" />
						</button>
					</div>
				);
			})}
				</div>
				{edges.after && (
					<button
						type="button"
						onClick={() => scrollAreaBy(scrollRef.current, "x", 1)}
						aria-label={t("scrollRight")}
						title={t("scrollRight")}
						className={`${arrowClass} right-0`}
					>
						<ChevronRight className="w-3.5 h-3.5" />
					</button>
				)}
			</div>
			<button
				type="button"
				onClick={() => void hostCreateBlankTemplate()?.()}
				aria-label={t("newTemplateTab")}
				title={t("newTemplate")}
				className="shrink-0 self-center p-1 rounded text-text-muted hover:text-text-primary hover:bg-background-tertiary"
			>
				<Plus className="w-3.5 h-3.5" />
			</button>
		</div>
	);
}

export default EditorTabBar;
