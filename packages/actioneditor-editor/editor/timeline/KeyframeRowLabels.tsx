/**
 * The header column's half of an expanded track's keyframe rows: per property,
 * its colour and name, and, for the clip under the playhead, the value there
 * and a diamond.
 *
 * The value is the clip's at the playhead, in the Inspector's units; editing
 * it sets the keyframe at the playhead, or adds one there when there is none.
 * The diamond is filled when a keyframe sits at the playhead (pressing it
 * removes that keyframe) and hollow otherwise (pressing it adds one holding the
 * value shown). With no clip of the track under the playhead a row is its name
 * alone. Each change is one `updateClipKeyframes`, so one undo step.
 *
 * There is no room in the 144px column for previous/next-keyframe arrows next
 * to the name, the value and the diamond, so there are none.
 */

import type React from "react";
import { useTranslations } from "use-intl";
import { keyframeEngine, type Keyframe, type Track } from "@actioneditor/core";
import { useProjectStore } from "../../stores/project-store";
import { useTimelineStore } from "../../stores/timeline-store";
import { animatableProperty, clipBaseValue } from "../keyframe-properties";
import {
	KEYFRAME_ROW_HEIGHT,
	type KeyframeRow,
	clipAtTime,
	keyframeAtTime,
	setValueAtTime,
	toggleKeyframeAtTime,
} from "./keyframe-rows";
import { KeyframeValueInput } from "./KeyframeValueInput";

interface KeyframeRowLabelsProps {
	track: Track;
	rows: readonly KeyframeRow<Keyframe>[];
	/** Track reordering drops here as on the header above. */
	onDragOver: (e: React.DragEvent) => void;
	onDrop: (e: React.DragEvent) => void;
}

export const KeyframeRowLabels: React.FC<KeyframeRowLabelsProps> = ({
	track,
	rows,
	onDragOver,
	onDrop,
}) => {
	const t = useTranslations("timeline.keyframes");
	const tk = useTranslations("inspector.keyframeProperties");
	const playhead = useTimelineStore((s) => s.playheadPosition);
	const updateClipKeyframes = useProjectStore((s) => s.updateClipKeyframes);
	const clip = clipAtTime(track.clips, playhead);
	const localTime = clip ? playhead - clip.startTime : 0;

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: continues the track header's drop target and stops a click from clearing the selection; the keyboard reorders tracks with Move up/Move down in the track's Options menu
		<div
			data-keyframe-labels={track.id}
			className="bg-background-tertiary/60"
			style={{ height: rows.length * KEYFRAME_ROW_HEIGHT }}
			onDragOver={onDragOver}
			onDrop={onDrop}
			// The timeline clears the selection on a click that reaches it.
			onClick={(e) => e.stopPropagation()}
		>
			{rows.map((row) => {
				const label = tk.has(`labels.${row.property}` as never)
					? tk(`labels.${row.property}` as never)
					: row.label;
				const property = animatableProperty(row.property);
				const keyframes = clip?.keyframes ?? [];
				const own = keyframeEngine.getKeyframesForProperty(
					keyframes,
					row.property,
				);
				const raw = !clip
					? undefined
					: own.length > 0
						? keyframeEngine.getValueAtTime(own, localTime).value
						: (clipBaseValue(clip, row.property) ?? property?.defaultValue);
				const value = typeof raw === "number" ? raw : undefined;
				const atPlayhead = clip
					? keyframeAtTime(keyframes, row.property, localTime)
					: undefined;
				const create = (next: number): Keyframe =>
					keyframeEngine.addKeyframe(
						clip?.id ?? "",
						row.property,
						localTime,
						next,
						"linear",
					);
				return (
					<div
						key={row.property}
						data-keyframe-label={row.property}
						className="flex items-center gap-1 pl-2.5 pr-1 border-b border-border/20"
						style={{ height: KEYFRAME_ROW_HEIGHT }}
						title={label}
					>
						<span
							className="w-1.5 h-1.5 rounded-full shrink-0"
							style={{ backgroundColor: row.color }}
						/>
						<span className="flex-1 min-w-0 truncate text-9px text-text-muted">
							{label}
						</span>
						{clip && value !== undefined && (
							<>
								<KeyframeValueInput
									property={property}
									value={value}
									disabled={track.locked}
									ariaLabel={t("valueAtPlayhead", { label })}
									onCommit={(next) =>
										updateClipKeyframes(
											clip.id,
											setValueAtTime(
												keyframes,
												row.property,
												localTime,
												next,
												create,
											),
										)
									}
									className="w-ui-46 shrink-0 rounded-sm border border-transparent bg-background-elevated/60 px-1 py-px text-right font-mono text-9px text-text-primary outline-none hover:border-border focus:border-primary disabled:opacity-60"
								/>
								<button
									type="button"
									disabled={track.locked}
									data-keyframe-toggle={atPlayhead ? "on" : "off"}
									onClick={() =>
										updateClipKeyframes(
											clip.id,
											toggleKeyframeAtTime(
												keyframes,
												row.property,
												localTime,
												value,
												create,
											),
										)
									}
									title={
										atPlayhead
											? t("removeKeyframe")
											: t("addKeyframe")
									}
									aria-label={
										atPlayhead
											? t("removeNamedKeyframe", { label })
											: t("addNamedKeyframe", { label })
									}
									aria-pressed={Boolean(atPlayhead)}
									className="shrink-0 w-4 h-4 flex items-center justify-center rounded hover:bg-background-elevated disabled:opacity-50"
								>
									<span
										className="block w-2 h-2 rotate-45 rounded-[1px] border"
										style={{
											borderColor: row.color,
											backgroundColor: atPlayhead ? row.color : "transparent",
										}}
									/>
								</button>
							</>
						)}
					</div>
				);
			})}
		</div>
	);
};

export default KeyframeRowLabels;
