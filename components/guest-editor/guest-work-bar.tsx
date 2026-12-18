"use client";

/**
 * guest-work-bar.tsx — the guest's version of the account bar in the
 * bottom-right corner (app/(workspace)/workspace/automation-status-bar.tsx).
 *
 * An account's bar lists its mcp_jobs rows; a guest has none, since every job
 * runs in this browser. This bar lists that work instead, this tab's and every
 * other tab's of this browser (services/browser-work.ts, shared tab to tab,
 * never through a server): the running job, then the queue in the order it
 * will run, each with a cancel. No Available/Busy toggle: nothing is relayed
 * to a guest's browser. Shares the corner with the help panel the same way the
 * account bar does.
 *
 * Under the running work, Upcoming: what this browser keeps to run later
 * (guest-upcoming-list.tsx). This bar starts the tab's runner for it.
 */

import { ChevronDown, ChevronUp } from "lucide-react";
import { useFormatter, useTranslations } from "use-intl";
import { useEffect, useRef, useState } from "react";
import { HELP_PANEL_EVENT, type HelpPanelDetail, queueOpenForHelp, requestCloseHelp } from "@/lib/help/panel-queue";
import { LocalWorkList, readJobQueueOpen, writeJobQueueOpen } from "@/app/(workspace)/workspace/job-queue-panel";
import { BrowserAiStatus } from "@/packages/actioneditor-editor/components/browser-ai/BrowserAiStatus";
import { countedWork, useBrowserWork } from "@/packages/actioneditor-editor/services/browser-work";
import type { LocalWorkItem } from "@/packages/actioneditor-editor/services/local-work";
import { isMobileBrowser } from "@/lib/device/mobile";
import { startLocalScheduledTicker, useLocalScheduled } from "@/packages/actioneditor-editor/services/local-scheduled-work";
import { registerBuiltInLocalRunners } from "@/packages/actioneditor-editor/services/local-scheduled-runners";
import { GuestUpcomingList } from "./guest-upcoming-list";

/** How many of every tab's jobs of this browser are running and queued. A row that repeats another (`counted: false`) is not counted twice. */
export function guestWorkCounts(items: Array<Pick<LocalWorkItem, "status"> & { counted?: boolean }>): {
	running: number;
	queued: number;
} {
	const jobs = countedWork(items);
	const running = jobs.filter((i) => i.status === "running").length;
	return { running, queued: jobs.length - running };
}

/**
 * Counts the jobs of every tab of this browser, in English: "Nothing running
 * on this computer", "1 running, 2 queued on this phone". The bar itself says
 * the same in the reader's language (guest.workBar).
 */
export function guestWorkSubtitle(
	items: Array<Pick<LocalWorkItem, "status"> & { counted?: boolean }>,
	device: "computer" | "phone" = "computer",
): string {
	const { running, queued } = guestWorkCounts(items);
	if (running === 0 && queued === 0) return `Nothing running on this ${device}`;
	const parts: string[] = [];
	if (running > 0) parts.push(`${running} running`);
	if (queued > 0) parts.push(`${queued} queued`);
	return `${parts.join(", ")} on this ${device}`;
}

export function GuestWorkBar() {
	const t = useTranslations("guest.workBar");
	const format = useFormatter();
	const items = useBrowserWork();
	const [open, setOpen] = useState(readJobQueueOpen);
	const [helpOpen, setHelpOpen] = useState(false);
	const openRef = useRef(open);
	const savedBeforeHelp = useRef<boolean | null>(null);
	openRef.current = open;

	const running = items.some((i) => i.status === "running");
	const upcoming = useLocalScheduled();
	const next = upcoming.find((i) => i.status === "scheduled");

	const subtitle = () => {
		const device = isMobileBrowser() ? "phone" : "computer";
		const { running, queued } = guestWorkCounts(items);
		if (running > 0 && queued > 0) return t("runningQueued", { running, queued, device });
		if (running > 0) return t("running", { running, device });
		if (queued > 0) return t("queued", { queued, device });
		return t("nothingRunning", { device });
	};

	useEffect(() => {
		registerBuiltInLocalRunners();
		return startLocalScheduledTicker();
	}, []);

	const toggleOpen = () => {
		const next = !open;
		setOpen(next);
		writeJobQueueOpen(next);
	};

	const showOverHelp = () => {
		savedBeforeHelp.current = null;
		openRef.current = true;
		writeJobQueueOpen(true);
		setOpen(true);
		requestCloseHelp();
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

	return (
		<div
			data-guest-work-bar={open ? "open" : "closed"}
			className={`fixed pointer-events-auto bottom-0 left-0 right-24 min-[640px]:bottom-6 min-[640px]:left-auto min-[640px]:right-[8.5rem] min-[640px]:max-w-[calc(100vw-8.5rem)] ${
				helpOpen ? "z-[calc(var(--layer-hub)+10)]" : "z-(--layer-bar)"
			} ${open ? "min-[640px]:w-96" : "min-[640px]:w-auto"}`}
		>
			<div className="bg-gray-1 border-t border-gray-a5 shadow-lg overflow-hidden text-2 min-[640px]:border min-[640px]:rounded-lg flex flex-col-reverse">
				<div className="px-3 py-2 flex items-center gap-2">
					<span
						className={`size-2 rounded-full shrink-0 ${running ? "bg-green-9 animate-pulse" : "bg-green-9"}`}
					/>
					<button
						type="button"
						onClick={helpOpen ? showOverHelp : toggleOpen}
						className="flex flex-col leading-tight min-w-0 text-left"
					>
						<span className="text-gray-12 font-medium">{running ? t("working") : t("ready")}</span>
						<span className="text-1 text-gray-11 truncate">
							{subtitle()}
							{!running && next
								? t("next", {
										time: format.dateTime(new Date(next.at), { hour: "numeric", minute: "2-digit" }),
										label: next.label.toLowerCase(),
									})
								: ""}
						</span>
					</button>
					<button
						type="button"
						onClick={helpOpen ? showOverHelp : toggleOpen}
						aria-expanded={open}
						aria-label={open ? t("collapse") : t("expand")}
						className="shrink-0 p-1 text-gray-11 hover:text-gray-12"
					>
						{open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
					</button>
					<BrowserAiStatus variant="chip" className="hidden min-[640px]:block shrink-0 ml-auto" />
				</div>

				{open ? <GuestUpcomingList /> : null}
				{open ? <LocalWorkList items={items} /> : null}
			</div>
		</div>
	);
}

export default GuestWorkBar;
