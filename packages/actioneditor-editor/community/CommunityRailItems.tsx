"use client";

/**
 * The Community section's squares in the rail: this site's boards in order. A square opens its board's panel;
 * choosing the open one again folds or reopens the panel. A locked board shows
 * a small lock and opens its sales page; choosing it again closes that. The site's owners also get a link to run the community in
 * /admin.
 */

import { Loader2, Lock, Shield } from "lucide-react";
import { useTranslations } from "use-intl";
import { useEffect } from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@actioneditor/ui";
import { learnSourceName } from "@/lib/learn/sources";
import { gradient, RailSquare, TIP } from "../editor/RailSquare";
import { lockedBoard, useCommunityStore } from "./community-store";

export function CommunityRailItems({ onChoose }: { onChoose: () => void }) {
	const t = useTranslations("community");
	const tAccess = useTranslations("access");
	// "{title} ({source})" for another source's item; this site's own keep their title.
	const sourceLabel = (title: string, source: string | null) => (source ? tAccess("fromSourceLabel", { title, source }) : title);
	const { boards, loading, load, activeBoardId, panelCollapsed, selectBoard, setPanelCollapsed, owner } = useCommunityStore();

	useEffect(() => {
		void load();
	}, [load]);

	const choose = (id: string) => {
		if (activeBoardId === id) {
			if (lockedBoard({ boards, activeBoardId })) {
				selectBoard(null);
				return;
			}
			setPanelCollapsed(!panelCollapsed);
			return;
		}
		onChoose();
		selectBoard(id);
	};

	return (
		<div className="flex flex-col items-center gap-1 w-full min-h-0 overflow-y-auto overflow-x-hidden scrollbar-none py-1">
			{boards.map((board, index) => (
				// A board from another source is named with that source (`learnSourceName`, lib/learn/sources.ts); keep in step with TrainingRailItems.tsx.
				<RailSquare
					key={board.id}
					label={sourceLabel(board.title, learnSourceName(board.source))}
					anchor="community-board"
					active={activeBoardId === board.id}
					collapsed={activeBoardId === board.id && panelCollapsed}
					onClick={() => choose(board.id)}
				>
					<div
						className={`relative w-8 h-8 rounded-lg bg-gradient-to-br ${gradient(board.color, index + 3)} flex items-center justify-center text-gray-12 text-1 font-bold shadow-sm ${
							board.published ? "" : "opacity-60"
						}`}
					>
						{(board.title.charAt(0) || "B").toUpperCase()}
						{board.source ? (
							<span
								aria-hidden="true"
								className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-primary ring-2 ring-background-secondary"
							/>
						) : null}
						{!board.open ? (
							<span className="absolute -bottom-1 -right-1 w-3.5 h-3.5 rounded-full bg-background-secondary flex items-center justify-center">
								<Lock size={9} className="text-text-muted" aria-hidden="true" />
							</span>
						) : null}
					</div>
				</RailSquare>
			))}
			{loading && !boards.length ? <Loader2 size={16} className="animate-spin text-text-muted my-2" aria-hidden="true" /> : null}
			{owner ? (
				<Tooltip>
					<TooltipTrigger asChild>
						<a
							href="/admin?tab=community"
							data-tour="community-admin"
							aria-label={t("runCommunity")}
							className="shrink-0 w-9 h-9 rounded-lg flex items-center justify-center text-text-muted hover:text-text-primary hover:bg-background-tertiary"
						>
							<Shield size={16} aria-hidden="true" />
						</a>
					</TooltipTrigger>
					<TooltipContent side="right" sideOffset={8} className={TIP}>
						{t("runCommunity")}
					</TooltipContent>
				</Tooltip>
			) : null}
		</div>
	);
}
