"use client";

import { useTranslations } from "use-intl";
import React, { useCallback, useMemo } from "react";
import { AlertTriangle, Clock } from "lucide-react";
import { useProjectStore } from "../../stores/project-store";
import { useEngineStore } from "../../stores/engine-store";
import {
	DEFAULT_CLIP_TIMING,
	type ClipTimingPolicy,
} from "@/lib/clip/timing";

/**
 * How long this clip is, and what its start is measured from.
 *
 * A template built for bulk generation does not know its own duration — the
 * middle footage arrives with a merge row. So instead of absolute seconds, a clip
 * says "I am as long as my source" or "I sit 5s before the end", and the ruler
 * grows a `//` gutter where the unknown span lives.
 */
const LENGTH_OPTIONS: ReadonlyArray<ClipTimingPolicy["length"]> = ["fixed", "source", "fill"];

export const ClipTimingSection: React.FC<{ clipId: string }> = ({ clipId }) => {
	const t = useTranslations("inspector.clipTiming");
	const project = useProjectStore((s) => s.project);
	const updateClipTiming = useProjectStore((s) => s.updateClipTiming);

	const { clip, sourceClips } = useMemo(() => {
		let found: { timing?: ClipTimingPolicy; duration: number } | undefined;
		const sources: Array<{ id: string; label: string }> = [];
		project.timeline.tracks.forEach((track, ti) => {
			track.clips.forEach((c, ci) => {
				if (c.id === clipId) found = c;
				if (c.timing?.length === "source" && c.id !== clipId) {
					sources.push({ id: c.id, label: t("sourceClipLabel", { track: ti + 1, clip: ci + 1 }) });
				}
			});
		});
		// Titles are the clips most likely to span the whole video or hug its tail,
		// so they get the same control — they just live in the title engine.
		if (!found) {
			const tc = useEngineStore.getState().getTitleEngine()?.getTextClip(clipId);
			if (tc) found = tc;
		}
		return { clip: found, sourceClips: sources };
		// biome-ignore lint/correctness/useExhaustiveDependencies: modifiedAt is
		// the signal that engine-owned clips changed.
	}, [project.timeline.tracks, project.modifiedAt, clipId, t]);

	const timing: ClipTimingPolicy = clip?.timing ?? DEFAULT_CLIP_TIMING;

	const apply = useCallback(
		(patch: Partial<ClipTimingPolicy>) => {
			const next: ClipTimingPolicy = { ...timing, ...patch };
			// Clearing back to the default drops the marker entirely so the template
			// round-trips exactly as it did before anyone touched timing.
			const isDefault = next.length === "fixed" && next.anchor === "start";
			updateClipTiming(clipId, isDefault ? null : next);
		},
		[clipId, timing, updateClipTiming],
	);

	// Shapes, SVGs and stickers have no timing policy yet; a dead control is
	// worse than none.
	if (!clip) return null;

	const danglingAfter =
		timing.anchor === "after" &&
		!!timing.afterClipId &&
		!sourceClips.some((s) => s.id === timing.afterClipId);

	return (
		<div className="space-y-2 pt-1 border-t border-border">
			<span className="flex items-center gap-1 text-10px text-text-secondary">
				<Clock size={11} className="text-primary" /> {t("heading")}
			</span>

			<div className="grid grid-cols-3 gap-1">
				{LENGTH_OPTIONS.map((value) => (
					<button
						key={value}
						type="button"
						title={t(`lengths.${value}.hint`)}
						onClick={() => apply({ length: value })}
						className={[
							"px-1.5 py-1 text-9px font-medium rounded-lg border transition-colors",
							timing.length === value
								? "border-primary/60 bg-primary/15 text-text-primary"
								: "border-border bg-background-tertiary text-text-secondary hover:text-text-primary",
						].join(" ")}
					>
						{t(`lengths.${value}.label`)}
					</button>
				))}
			</div>

			{timing.length !== "fill" && (
				<>
					<div className="grid grid-cols-3 gap-1">
						<button
							type="button"
							title={t("fromStartHint")}
							onClick={() => apply({ anchor: "start" })}
							className={[
								"px-1.5 py-1 text-9px font-medium rounded-lg border transition-colors",
								timing.anchor === "start"
									? "border-primary/60 bg-primary/15 text-text-primary"
									: "border-border bg-background-tertiary text-text-secondary hover:text-text-primary",
							].join(" ")}
						>
							{t("fromStart")}
						</button>
						<button
							type="button"
							title={t("fromEndHint")}
							onClick={() =>
								apply({
									anchor: "end",
									fromEndSec: timing.fromEndSec ?? Math.max(1, clip.duration),
								})
							}
							className={[
								"px-1.5 py-1 text-9px font-medium rounded-lg border transition-colors",
								timing.anchor === "end"
									? "border-primary/60 bg-primary/15 text-text-primary"
									: "border-border bg-background-tertiary text-text-secondary hover:text-text-primary",
							].join(" ")}
						>
							{t("fromEnd")}
						</button>
						<button
							type="button"
							disabled={sourceClips.length === 0}
							title={
								sourceClips.length === 0
									? t("afterClipDisabledHint")
									: t("afterClipHint")
							}
							onClick={() =>
								apply({
									anchor: "after",
									afterClipId: timing.afterClipId ?? sourceClips[0]?.id,
								})
							}
							className={[
								"px-1.5 py-1 text-9px font-medium rounded-lg border transition-colors disabled:opacity-40 disabled:cursor-not-allowed",
								timing.anchor === "after"
									? "border-primary/60 bg-primary/15 text-text-primary"
									: "border-border bg-background-tertiary text-text-secondary hover:text-text-primary",
							].join(" ")}
						>
							{t("afterClip")}
						</button>
					</div>

					{timing.anchor === "end" && (
						<div className="flex items-center justify-between gap-2">
							<span className="text-10px text-text-secondary">
								{t("secondsBeforeEnd")}
							</span>
							<input
								type="number"
								min={0}
								step={0.5}
								value={timing.fromEndSec ?? 0}
								onChange={(e) =>
									apply({ fromEndSec: Math.max(0, Number(e.target.value) || 0) })
								}
								className="w-20 text-10px font-mono bg-background-tertiary border border-border rounded-lg px-2 py-1 text-text-primary focus:outline-none focus:border-primary"
							/>
						</div>
					)}

					{timing.anchor === "after" && (
						<div className="space-y-1">
							<span className="text-10px text-text-secondary">{t("follows")}</span>
							<select
								value={timing.afterClipId ?? ""}
								onChange={(e) => apply({ afterClipId: e.target.value })}
								className="w-full text-10px bg-background-tertiary border border-border rounded-lg px-2 py-1 text-text-primary focus:outline-none focus:border-primary"
							>
								{sourceClips.map((s) => (
									<option key={s.id} value={s.id}>
										{s.label}
									</option>
								))}
							</select>
						</div>
					)}
				</>
			)}

			{danglingAfter && (
				<p className="flex items-start gap-1 text-9px text-amber-11 leading-tight">
					<AlertTriangle size={10} className="shrink-0 mt-px" />
					{t("danglingAfter")}
				</p>
			)}

			{timing.length === "source" && (
				<p className="text-9px text-text-muted leading-tight">
					{t.rich("sourceGutter", {
						mono: (chunks) => <span className="font-mono">{chunks}</span>,
					})}
				</p>
			)}
		</div>
	);
};

export default ClipTimingSection;
