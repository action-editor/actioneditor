"use client";

import { Film, Layers, Loader2, X } from "lucide-react";
import { useFormatter, useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import {
	addAiSceneHop,
	type ImportedHop,
	importAiSceneFromHops,
} from "../services/ai-scene-actions";
import { toast } from "../stores/notification-store";
import {
	EDITOR_MODAL_OVERLAY_CLASS,
	EditorModalPortal,
} from "./editor-modal-portal";

interface GenerationRow {
	id: string;
	pipeline_id: string | null;
	storyline_id: string | null;
	treat_as: string | null;
	created_at: string;
	updated_at: string;
}

interface SegmentRow {
	id: string;
	sort_order: number;
	version: number;
	motion_prompt: string | null;
	script: string | null;
	voice_id: string | null;
	speaker_avatar_id: string | null;
	duration_sec: number | null;
	start_frame_url: string | null;
	end_frame_url: string | null;
	last_frame_url: string | null;
	output_url: string | null;
	status: string | null;
}

interface OutputRow {
	id: string;
	storylineId: string;
	kind: string;
	url: string | null;
	clipUrls: string[];
	createdFromGenerationId: string | null;
	createdAt: string;
}

/** Keep the newest take per hop, the way the Sources cards do. */
function currentHops(segments: SegmentRow[]): SegmentRow[] {
	const latest = new Map<number, SegmentRow>();
	for (const segment of segments) {
		const prev = latest.get(segment.sort_order);
		if (!prev || segment.version > prev.version)
			latest.set(segment.sort_order, segment);
	}
	return [...latest.values()].sort((a, b) => a.sort_order - b.sort_order);
}

function hopFromSegment(segment: SegmentRow): ImportedHop | null {
	if (!segment.output_url) return null;
	return {
		url: segment.output_url,
		durationSec: segment.duration_sec,
		motionPrompt: segment.motion_prompt,
		script: segment.script,
		voiceId: segment.voice_id,
		speakerAvatarId: segment.speaker_avatar_id,
		startFrameUrl: segment.start_frame_url,
		endFrameUrl: segment.end_frame_url,
		lastFrameUrl: segment.last_frame_url,
		segmentId: segment.id,
		sortOrder: segment.sort_order,
	};
}

export interface AiHistoryPickerDialogProps {
	trackId?: string;
	startTime: number;
	/**
	 * When set, the pick is appended to that scene instead of starting a new one
	 * — the inspector's version of this dialog.
	 */
	sceneId?: string;
	onClose: () => void;
	onPlaced?: (clipId: string | null) => void;
}

/**
 * **Use existing…** — place already-rendered AI video on the timeline.
 *
 * Everything picked here lands as an AI Scene, never as a bare clip, so the hop
 * can still grow a sibling and be regenerated. Prompts, stills, narration and
 * voices come across with it when the source rows have them.
 */
export const AiHistoryPickerDialog: React.FC<AiHistoryPickerDialogProps> = ({
	trackId,
	startTime,
	sceneId,
	onClose,
	onPlaced,
}) => {
	const t = useTranslations("generate.history");
	const format = useFormatter();
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");
	const [generations, setGenerations] = useState<GenerationRow[]>([]);
	const [selectedGenerationId, setSelectedGenerationId] = useState<
		string | null
	>(null);
	const [segments, setSegments] = useState<SegmentRow[]>([]);
	const [segmentsLoading, setSegmentsLoading] = useState(false);
	const [outputs, setOutputs] = useState<OutputRow[]>([]);
	const [placing, setPlacing] = useState(false);

	// Escape closes the picker, the keyboard twin of a click on the backdrop.
	useEffect(() => {
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") onClose();
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [onClose]);

	useEffect(() => {
		let cancelled = false;
		(async () => {
			setLoading(true);
			setError("");
			try {
				const res = await fetch("/api/ai-content/generations", {
					credentials: "include",
				});
				const json = (await res.json()) as {
					generations?: GenerationRow[];
					error?: string;
				};
				if (!res.ok)
					throw new Error(json.error || t("loadGenerationsFailed"));
				if (cancelled) return;
				setGenerations(json.generations ?? []);
				setSelectedGenerationId(json.generations?.[0]?.id ?? null);
			} catch (e) {
				if (!cancelled) setError(e instanceof Error ? e.message : String(e));
			} finally {
				if (!cancelled) setLoading(false);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [t]);

	const selectedGeneration = useMemo(
		() => generations.find((g) => g.id === selectedGenerationId) ?? null,
		[generations, selectedGenerationId],
	);

	useEffect(() => {
		if (!selectedGenerationId) {
			setSegments([]);
			setOutputs([]);
			return;
		}
		let cancelled = false;
		(async () => {
			setSegmentsLoading(true);
			try {
				const res = await fetch(
					`/api/ai-content/generations/${encodeURIComponent(selectedGenerationId)}`,
					{ credentials: "include" },
				);
				const json = (await res.json()) as {
					segments?: SegmentRow[];
					error?: string;
				};
				if (!res.ok) throw new Error(json.error || t("loadSegmentsFailed"));
				if (!cancelled) setSegments(json.segments ?? []);
			} catch (e) {
				if (!cancelled) setError(e instanceof Error ? e.message : String(e));
			} finally {
				if (!cancelled) setSegmentsLoading(false);
			}

			const storylineId = selectedGeneration?.storyline_id;
			if (!storylineId) {
				if (!cancelled) setOutputs([]);
				return;
			}
			try {
				const res = await fetch(
					`/api/storylines/${encodeURIComponent(storylineId)}/outputs`,
					{ credentials: "include" },
				);
				const json = (await res.json()) as { outputs?: OutputRow[] };
				if (!cancelled) setOutputs(json.outputs ?? []);
			} catch {
				if (!cancelled) setOutputs([]);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [selectedGenerationId, selectedGeneration?.storyline_id, t]);

	const hops = useMemo(
		() => currentHops(segments).filter((s) => Boolean(s.output_url)),
		[segments],
	);

	const place = useCallback(
		async (picked: ImportedHop[], meta?: { sourceOutputId?: string }) => {
			if (picked.length === 0) return;
			setPlacing(true);
			try {
				if (sceneId) {
					// Appending into an open scene: one hop at a time, already rendered.
					const { landHopMedia } = await import("../services/ai-scene-actions");
					let lastClipId: string | null = null;
					for (const hop of picked) {
						const { clipId } = await addAiSceneHop(sceneId, {
							durationSec: hop.durationSec ?? undefined,
							motionPrompt: hop.motionPrompt ?? undefined,
							script: hop.script ?? undefined,
							voiceId: hop.voiceId ?? undefined,
							speakerAvatarId: hop.speakerAvatarId ?? undefined,
							startFrameUrl: hop.startFrameUrl ?? undefined,
							endFrameUrl: hop.endFrameUrl ?? undefined,
						});
						await landHopMedia({
							sceneId,
							clipId,
							url: hop.url,
							lastFrameUrl: hop.lastFrameUrl ?? null,
							segmentId: hop.segmentId ?? undefined,
						});
						lastClipId = clipId;
					}
					toast.success(
						t("toast.added"),
						t("toast.segments", { count: picked.length }),
					);
					onPlaced?.(lastClipId);
					return;
				}

				const result = await importAiSceneFromHops({
					hops: picked,
					trackId,
					startTime,
					sourceGenerationId: selectedGeneration?.id,
					sourceStorylineId: selectedGeneration?.storyline_id ?? undefined,
					sourceOutputId: meta?.sourceOutputId,
				});
				toast.success(
					t("toast.placed"),
					t("toast.placedDetail", { count: result.clipIds.length }),
				);
				onPlaced?.(result.clipIds[0] ?? null);
			} catch (e) {
				toast.error(
					t("toast.placeFailed"),
					e instanceof Error ? e.message : String(e),
				);
			} finally {
				setPlacing(false);
			}
		},
		[sceneId, trackId, startTime, selectedGeneration, onPlaced, t],
	);

	const rowCls =
		"w-full text-left px-2 py-1.5 rounded-lg border border-border hover:border-primary/50 hover:bg-background-tertiary transition-colors disabled:opacity-40";

	return (
		<EditorModalPortal>
			{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: backdrop click closes; Escape closes via the keydown listener on document */}
			<div className={EDITOR_MODAL_OVERLAY_CLASS} onClick={onClose}>
				{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions lint/a11y/useKeyWithClickEvents: stops clicks inside the card reaching the backdrop's close; not a control */}
				<div
					className="w-full max-w-2xl max-h-[80vh] overflow-hidden rounded-xl border border-border bg-background-secondary shadow-2xl flex flex-col"
					onClick={(e) => e.stopPropagation()}
				>
					<div className="flex items-center justify-between px-4 py-3 border-b border-border">
						<div>
							<h3 className="text-2 font-semibold text-text-primary">
								{t("title")}
							</h3>
							<p className="text-10px text-text-muted">
								{sceneId
									? t("subtitleAppend")
									: t("subtitleNew")}
							</p>
						</div>
						<button
							type="button"
							onClick={onClose}
							className="p-1 rounded-lg text-text-muted hover:text-text-primary hover:bg-background-elevated"
							aria-label={t("close")}
						>
							<X size={16} />
						</button>
					</div>

					{error ? (
						<p className="px-4 py-2 text-11px text-red-11">{error}</p>
					) : null}

					<div className="flex-1 overflow-y-auto p-4 space-y-4">
						{loading ? (
							<div className="flex items-center gap-2 text-11px text-text-muted">
								<Loader2 size={14} className="animate-spin" /> {t("loadingHistory")}
							</div>
						) : generations.length === 0 ? (
							<p className="text-11px text-text-muted">
								{t("empty")}
							</p>
						) : (
							<>
								<label className="block space-y-1">
									<span className="text-10px font-medium uppercase tracking-wider text-text-muted">
										{t("generation")}
									</span>
									<select
										value={selectedGenerationId ?? ""}
										onChange={(e) => setSelectedGenerationId(e.target.value)}
										className="w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background text-text-primary"
									>
										{generations.map((generation) => (
											<option key={generation.id} value={generation.id}>
												{format.dateTime(
													new Date(generation.updated_at || generation.created_at),
													{ dateStyle: "short", timeStyle: "short" },
												)}
												{generation.storyline_id ? t("storylineSuffix") : ""}
											</option>
										))}
									</select>
								</label>

								<section className="space-y-1.5">
									<div className="flex items-center justify-between">
										<span className="text-10px font-medium uppercase tracking-wider text-text-muted">
											{t("segments")}
										</span>
										<button
											type="button"
											disabled={placing || hops.length === 0}
											onClick={() =>
												void place(
													hops
														.map(hopFromSegment)
														.filter((h): h is ImportedHop => Boolean(h)),
												)
											}
											className="text-10px px-2 py-1 rounded-lg border border-primary/40 text-primary hover:bg-primary/10 disabled:opacity-40"
										>
											{t("addAll", { count: hops.length })}
										</button>
									</div>
									{segmentsLoading ? (
										<div className="flex items-center gap-2 text-11px text-text-muted">
											<Loader2 size={12} className="animate-spin" /> {t("loading")}
										</div>
									) : hops.length === 0 ? (
										<p className="text-11px text-text-muted">
											{t("noSegments")}
										</p>
									) : (
										<div className="space-y-1">
											{hops.map((segment) => (
												<button
													key={segment.id}
													type="button"
													disabled={placing}
													className={rowCls}
													onClick={() => {
														const hop = hopFromSegment(segment);
														if (hop) void place([hop]);
													}}
												>
													<span className="flex items-center gap-2">
														<Film
															size={12}
															className="text-green-11 shrink-0"
														/>
														<span className="flex-1 min-w-0">
															<span className="block text-11px text-text-primary truncate">
																{segment.motion_prompt?.trim() ||
																	t("segmentFallback", { number: segment.sort_order + 1 })}
															</span>
															<span className="block text-9px text-text-muted">
																{segment.duration_sec ?? "?"}s
																{segment.script?.trim()
																	? t("hasNarration")
																	: ""}
															</span>
														</span>
													</span>
												</button>
											))}
										</div>
									)}
								</section>

								{outputs.length > 0 && (
									<section className="space-y-1.5">
										<span className="text-10px font-medium uppercase tracking-wider text-text-muted">
											{t("combinedOutputs")}
										</span>
										<div className="space-y-1">
											{outputs.map((output) => {
												// A joined export with no clipUrls is one flattened MP4:
												// it still becomes a scene, just a one-hop one whose
												// recipe the user has to fill in.
												const urls =
													output.clipUrls.length > 0
														? output.clipUrls
														: output.url
															? [output.url]
															: [];
												return (
													<button
														key={output.id}
														type="button"
														disabled={placing || urls.length === 0}
														className={rowCls}
														onClick={() =>
															void place(
																urls.map((url) => ({ url })),
																{ sourceOutputId: output.id },
															)
														}
													>
														<span className="flex items-center gap-2">
															<Layers
																size={12}
																className="text-cyan-11 shrink-0"
															/>
															<span className="flex-1 min-w-0">
																<span className="block text-11px text-text-primary truncate">
																	{t("outputRow", {
																		kind: t.has(`outputKinds.${output.kind}` as never)
																			? t(`outputKinds.${output.kind}` as never)
																			: output.kind,
																		count: urls.length,
																	})}
																</span>
																<span className="block text-9px text-text-muted">
																	{format.dateTime(new Date(output.createdAt), {
																		dateStyle: "short",
																		timeStyle: "short",
																	})}
																</span>
															</span>
														</span>
													</button>
												);
											})}
										</div>
									</section>
								)}
							</>
						)}
					</div>

					{placing && (
						<div className="px-4 py-2 border-t border-border flex items-center gap-2 text-11px text-text-muted">
							<Loader2 size={12} className="animate-spin" /> {t("placing")}
						</div>
					)}
				</div>
			</div>
		</EditorModalPortal>
	);
};

export default AiHistoryPickerDialog;
