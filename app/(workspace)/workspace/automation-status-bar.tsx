"use client";

/**
 * automation-status-bar.tsx — Global Available/Busy toggle + job queue.
 *
 * Mounted once per experience (next to McpRelayMount). Per-device Available/Busy
 * defers interactive relay work. The chevron expands this account's live
 * mcp_jobs (Comfy, upscale, transcription, renders) with pause / cancel / reorder,
 * and under them what will run (upcoming-list.tsx): scheduled posts and
 * projected Auto generation / Auto post wakes, by day then time.
 */

import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronUp } from "lucide-react";
import { useTranslations } from "use-intl";
import {
	HELP_PANEL_EVENT,
	queueOpenForHelp,
	requestCloseHelp,
	type HelpPanelDetail,
} from "@/lib/help/panel-queue";
import { setMcpAvailability } from "@/packages/actioneditor-editor/services/mcp-relay-availability";
import { useMcpAvailability } from "@/packages/actioneditor-editor/services/use-mcp-relay-activity";
import { BrowserAiStatus } from "@/packages/actioneditor-editor/components/browser-ai/BrowserAiStatus";
import { countedWork, useBrowserWork } from "@/packages/actioneditor-editor/services/browser-work";
import { isMobileBrowser } from "@/lib/device/mobile";
import {
	chunkTaskCount,
	JobQueuePanel,
	localWorkNotListed,
	readJobQueueOpen,
	useMcpJobQueue,
	writeJobQueueOpen,
} from "./job-queue-panel";
import { nextUpcomingSubtitle, UpcomingList, useUpcoming } from "./upcoming-list";
import { PostHistoryList } from "./post-history-list";

/**
 * "1 running, 2 queued on this computer", counting the jobs of every tab of
 * this browser (a row that repeats another, `counted: false`, once): the guest
 * bar's wording.
 */
export function localWorkSubtitle(
	items: { status: "running" | "queued"; counted?: boolean }[],
	device: "computer" | "phone" = "computer",
): string {
	const jobs = countedWork(items);
	const running = jobs.filter((i) => i.status === "running").length;
	const queued = jobs.length - running;
	const parts: string[] = [];
	if (running > 0) parts.push(`${running} running`);
	if (queued > 0) parts.push(`${queued} queued`);
	return `${parts.join(", ")} on this ${device}`;
}

export function AutomationStatusBar({
	userId,
}: {
	userId?: string | null;
} = {}) {
	const t = useTranslations("workspace.statusBar");
	const availability = useMcpAvailability();
	const [open, setOpen] = useState(readJobQueueOpen);
	const [helpOpen, setHelpOpen] = useState(false);
	const openRef = useRef(open);
	const savedBeforeHelp = useRef<boolean | null>(null);
	openRef.current = open;
	const [pauseConfirm, setPauseConfirm] = useState(false);
	const queue = useMcpJobQueue({ open });
	// What will run (scheduled posts, projected Auto wakes), listed under the
	// running jobs when the bar is open.
	const upcoming = useUpcoming(open, Boolean(userId));
	const [editingUpcoming, setEditingUpcoming] = useState(false);
	// Expanded: what will post (Upcoming) or what was sent and what each service answered (History).
	const [postsTab, setPostsTab] = useState<"upcoming" | "history">("upcoming");

	// Work in this browser's tabs that has no job row (an idle transcription, a
	// voiceover, an export): listed under "On this computer" and counted here.
	const localExtra = localWorkNotListed(useBrowserWork(), queue.jobs);
	const localRunning = localExtra.some((i) => i.status === "running");

	const busy = availability === "busy";
	const runningJobs = queue.jobs.filter((j) => j.status === "running");
	const canPause = queue.jobs.some((j) => j.status === "pending" || j.status === "running");
	const count = chunkTaskCount(queue.jobs);
	const running = runningJobs.length > 0 || localRunning;

	const localSubtitle = () => {
		const jobs = countedWork(localExtra);
		const runningHere = jobs.filter((i) => i.status === "running").length;
		const queuedHere = jobs.length - runningHere;
		const values = { running: runningHere, queued: queuedHere, device: isMobileBrowser() ? t("thisPhone") : t("thisComputer") };
		if (runningHere > 0 && queuedHere > 0) return t("localWorkBoth", values);
		return runningHere > 0 ? t("localWorkRunning", values) : t("localWorkQueued", values);
	};
	const subtitle = busy
		? count > 0
			? t("tasksWaiting", { count })
			: t("paused")
		: runningJobs.length > 0
			? t("running")
			: localRunning
				? localSubtitle()
				: count > 0
					? t("tasksQueued", { count })
					: (nextUpcomingSubtitle(upcoming.data) ?? t("ready"));

	const toggleOpen = () => {
		const next = !open;
		setOpen(next);
		writeJobQueueOpen(next);
	};

	const showQueueOverHelp = () => {
		savedBeforeHelp.current = null;
		openRef.current = true;
		writeJobQueueOpen(true);
		setOpen(true);
		requestCloseHelp();
	};

	const onQueueClick = () => {
		if (helpOpen) {
			showQueueOverHelp();
			return;
		}
		toggleOpen();
	};

	useEffect(() => {
		const onHelp = (event: Event) => {
			const helpIsOpen = (event as CustomEvent<HelpPanelDetail>).detail?.open === true;
			setHelpOpen(helpIsOpen);
			const next = queueOpenForHelp(helpIsOpen, openRef.current, savedBeforeHelp.current);
			savedBeforeHelp.current = next.savedBeforeHelp;
			openRef.current = next.open;
			if (!helpIsOpen) writeJobQueueOpen(next.open);
			setOpen(next.open);
		};
		window.addEventListener(HELP_PANEL_EVENT, onHelp);
		return () => window.removeEventListener(HELP_PANEL_EVENT, onHelp);
	}, []);

	const pauseAll = async () => {
		try {
			const res = await fetch("/api/mcp/jobs/pause-all", {
				method: "POST",
				credentials: "include",
			});
			if (!res.ok) {
				const json = (await res.json().catch(() => ({}))) as { error?: string };
				throw new Error(json.error || t("couldNotPause"));
			}
			setPauseConfirm(false);
			queue.setError(null);
			await queue.refresh();
		} catch (e) {
			queue.setError(e instanceof Error ? e.message : t("couldNotPause"));
		}
	};

	return (
		// min-[640px], not sm: the app's breakpoints (app/theme/tailwind.css) make
		// `sm` 768px, so between 640 and 767 this was a full-width bottom bar while
		// the editor, which goes phone-layout below 640, reserved no room for it.
		// The account and help launchers use the same breakpoint.
		<div
			data-tour="status-bar"
			className={`fixed pointer-events-auto bottom-0 left-0 right-24 min-[640px]:bottom-6 min-[640px]:left-auto min-[640px]:right-[8.5rem] min-[640px]:max-w-[calc(100vw-8.5rem)] ${
				helpOpen ? "z-[calc(var(--layer-hub)+10)]" : "z-(--layer-bar)"
			} ${
				open
					? editingUpcoming
						? "min-[640px]:w-[40rem]"
						: "min-[640px]:w-[28rem]"
					: "min-[640px]:w-auto"
			}`}
		>
			<div className="bg-gray-1 border-t border-gray-a5 shadow-lg overflow-hidden text-2 min-[640px]:border min-[640px]:rounded-lg flex flex-col-reverse">
				<div className="px-3 py-2 flex items-center gap-2">
					<span
						className={`size-2 rounded-full shrink-0 ${
							busy
								? "bg-amber-9"
								: running
									? "bg-green-9 animate-pulse"
									: "bg-green-9"
						}`}
					/>
					{helpOpen ? (
						<button
							type="button"
							onClick={showQueueOverHelp}
							className="flex flex-col leading-tight min-w-0 text-left"
						>
							<span className="text-gray-12 font-medium">
								{busy ? t("busy") : t("available")}
							</span>
							<span className="text-1 text-gray-11 truncate">{subtitle}</span>
						</button>
					) : (
						<div className="flex flex-col leading-tight min-w-0">
							<span className="text-gray-12 font-medium">
								{busy ? t("busy") : t("available")}
							</span>
							<span className="text-1 text-gray-11 truncate">{subtitle}</span>
						</div>
					)}
					<button
						type="button"
						onClick={onQueueClick}
						aria-expanded={open}
						aria-label={open ? t("collapseQueue") : t("expandQueue")}
						className="shrink-0 p-1 text-gray-11 hover:text-gray-12"
					>
						{open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
					</button>
					<BrowserAiStatus variant="chip" className="hidden min-[640px]:block shrink-0" />
					{!open && canPause ? (
						<button
							type="button"
							onClick={() => {
								if (runningJobs.length > 0) setPauseConfirm(true);
								else void pauseAll();
							}}
							className="shrink-0 rounded-md border border-gray-a5 px-2 py-1 text-1 font-medium text-gray-12 hover:bg-gray-a3 transition-colors"
						>
							{t("pauseAll")}
						</button>
					) : null}
					<button
						type="button"
						onClick={() => setMcpAvailability(busy ? "available" : "busy")}
						aria-pressed={busy}
						title={busy ? t("goAvailableTitle") : t("goBusyTitle")}
						className="ml-auto shrink-0 rounded-md border border-gray-a5 px-2 py-1 text-1 font-medium text-gray-12 hover:bg-gray-a3 transition-colors"
					>
						{busy ? t("goAvailable") : t("goBusy")}
					</button>
				</div>

				{!open && pauseConfirm ? (
					<div className="px-3 py-2 border-b border-gray-a4 text-1 text-gray-11 space-y-1.5">
						<p>{t("pauseConfirm", { count: runningJobs.length })}</p>
						<div className="flex gap-2">
							<button
								type="button"
								onClick={() => void pauseAll()}
								className="rounded-md border border-gray-a5 px-2 py-0.5 text-gray-12 hover:bg-gray-a3"
							>
								{t("pauseAll")}
							</button>
							<button
								type="button"
								onClick={() => setPauseConfirm(false)}
								className="rounded-md px-2 py-0.5 text-gray-11 hover:bg-gray-a3"
							>
								{t("cancel")}
							</button>
						</div>
					</div>
				) : null}

				{open ? (
					<div role="tablist" aria-label={t("postsTabs")} className="flex gap-1 px-3 pt-2 border-b border-gray-a4">
						{(["upcoming", "history"] as const).map((tab) => (
							<button
								key={tab}
								type="button"
								role="tab"
								aria-selected={postsTab === tab}
								onClick={() => setPostsTab(tab)}
								className={`px-2 py-1 text-1 font-medium -mb-px border-b-2 ${
									postsTab === tab ? "border-gray-12 text-gray-12" : "border-transparent text-gray-11 hover:text-gray-12"
								}`}
							>
								{tab === "upcoming" ? t("tabUpcoming") : t("tabHistory")}
							</button>
						))}
					</div>
				) : null}

				{open && postsTab === "history" ? <PostHistoryList /> : null}

				{open && postsTab === "upcoming" ? (
					<UpcomingList
						data={upcoming.data}
						loading={upcoming.loading}
						error={upcoming.error}
						refresh={upcoming.refresh}
						onEditingChange={setEditingUpcoming}
					/>
				) : null}

				{open ? (
					<JobQueuePanel
						jobs={queue.jobs}
						error={queue.error}
						onRefresh={queue.refresh}
						onError={queue.setError}
					/>
				) : null}
			</div>
		</div>
	);
}

export default AutomationStatusBar;
