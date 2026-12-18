"use client";

import type { Track } from "@actioneditor/core";
import { Popover, PopoverContent, PopoverTrigger } from "@actioneditor/ui";
import { Captions, Wand2 } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useState } from "react";
import { CaptionGeneratePanel } from "../inspector/CaptionGeneratePanel";

interface TrackCaptionButtonProps {
	/**
	 * The track being captioned, or absent when there is no captions track yet
	 * and the answer is "the whole timeline".
	 */
	track?: Track;
	/**
	 * `icon` is the track header's button; `lane` is the labelled pill an empty
	 * captions lane offers instead of leaving the user to find the AI tab.
	 */
	variant?: "icon" | "lane";
}

/**
 * "Caption" on a track header.
 *
 * On a track with audio it captions that track; on a captions track it is that
 * track's settings, so the source can be the whole video or any other track. It
 * opens rather than fires because the source and the replace-or-append choice
 * are the whole point — a one-click generate would only ever mean one of them.
 *
 * With no track at all it defaults to the whole timeline and lets the panel
 * create the captions track. That is the empty-lane case, which used to be sent
 * to the Inspector's clip-scoped Auto-Captions section instead — a section that
 * needed a clip selected, and only ever read one clip's audio, when the source
 * picker here already covers every audible track.
 */
export const TrackCaptionButton: React.FC<TrackCaptionButtonProps> = ({
	track,
	variant = "icon",
}) => {
	const t = useTranslations("timeline.trackCaptionButton");
	const [open, setOpen] = useState(false);
	const isCaptionsTrack = !track || track.type === "captions";

	const label = isCaptionsTrack
		? t("captionSettings")
		: t("captionTrack", { track: track.name || track.type });

	return (
		<Popover open={open} onOpenChange={setOpen}>
			<PopoverTrigger asChild>
				{variant === "lane" ? (
					<button
						type="button"
						title={label}
						className="flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-9/20 border border-amber-8/30 text-amber-11 text-10px font-medium hover:bg-amber-10/30 transition-colors"
						onClick={(e) => e.stopPropagation()}
						onMouseDown={(e) => e.stopPropagation()}
					>
						<Wand2 size={10} />
						{t("generateFromAudio")}
					</button>
				) : (
					<button
						type="button"
						data-tour="track-caption-btn"
						title={label}
						aria-label={label}
						onClick={(e) => e.stopPropagation()}
						onMouseDown={(e) => e.stopPropagation()}
						className={`p-1 rounded transition-colors ${
							open
								? "text-amber-11 bg-amber-9/10"
								: "text-text-muted hover:bg-background-elevated hover:text-amber-11"
						}`}
					>
						<Captions size={12} />
					</button>
				)}
			</PopoverTrigger>
			<PopoverContent
				side="right"
				align="start"
				className="w-64 p-3 bg-background-secondary border-border"
				onClick={(e) => e.stopPropagation()}
				onMouseDown={(e) => e.stopPropagation()}
			>
				<div className="flex items-center gap-2 mb-3">
					<Captions size={13} className="text-amber-11" />
					<span className="text-11px font-semibold text-text-primary">
						{isCaptionsTrack ? t("captions") : t("captionThisTrack")}
					</span>
				</div>
				<CaptionGeneratePanel
					defaultSource={
						track && !isCaptionsTrack
							? { kind: "track", trackId: track.id }
							: { kind: "timeline" }
					}
					targetTrackId={track?.type === "captions" ? track.id : undefined}
					replaceDefault={track?.type === "captions"}
					onDone={() => setOpen(false)}
				/>
			</PopoverContent>
		</Popover>
	);
};
