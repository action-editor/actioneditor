"use client";

import { useTranslations } from "use-intl";
import { useEffect, useRef, useState } from "react";
import { useProjectStore } from "@/packages/actioneditor-editor/stores/project-store";

/**
 * Plays a saved template in the editor preview, or the source range when no
 * template is attached yet. The project loaded here is restored on close so
 * an editor session in this tab is not left on the social clip.
 */
export function SocialPreview({
	socialId,
	clipId,
	templateId,
	title,
	fallbackUrl,
	startSec,
	endSec,
	parts,
	editable,
}: {
	socialId: string;
	clipId: string;
	templateId: string | null;
	title: string;
	fallbackUrl: string;
	startSec: number;
	endSec: number;
	parts?: { startSec: number; endSec: number }[];
	editable?: boolean;
}) {
	const t = useTranslations("publicPages.socialPreview");
	const [mode, setMode] = useState<"video" | "editor" | "loading">(
		templateId ? "loading" : "video",
	);
	const [Preview, setPreview] = useState<React.ComponentType<{
		readOnly?: boolean;
	}> | null>(null);
	const [Timeline, setTimeline] = useState<React.ComponentType<{
		readOnly?: boolean;
	}> | null>(null);

	useEffect(() => {
		if (!templateId) {
			setMode("video");
			return;
		}
		let cancelled = false;
		let restore: (() => void) | undefined;
		setMode("loading");
		(async () => {
			try {
				const query = new URLSearchParams({ clipId });
				if (templateId) query.set("templateId", templateId);
				const res = await fetch(
					`/api/social/${encodeURIComponent(socialId)}?${query.toString()}`,
				);
				if (!res.ok) throw new Error("preview");
				const body = (await res.json()) as { edit?: Record<string, unknown> };
				if (!body.edit) throw new Error("no edit");
				const { shotstackToOpenReel } = await import(
					"@/lib/template/converter"
				);
				const { useProjectStore } = await import(
					"@/packages/actioneditor-editor/stores/project-store"
				);
				const prev = useProjectStore.getState().project;
				const project = shotstackToOpenReel(
					body.edit as Parameters<typeof shotstackToOpenReel>[0],
					{ projectName: title, projectId: templateId },
				);
				if (cancelled) return;
				const load = useProjectStore.getState().loadProject;
				load(project as Parameters<typeof load>[0]);
				restore = () => {
					try {
						useProjectStore.getState().loadProject(prev);
					} catch {
						/* the editor route reloads its own project on mount */
					}
				};
				const previewMod = await import(
					"@/packages/actioneditor-editor/editor/Preview"
				);
				const timelineMod = await import(
					"@/packages/actioneditor-editor/editor/Timeline"
				);
				if (cancelled) {
					restore();
					return;
				}
				setPreview(() => previewMod.Preview);
				setTimeline(() => timelineMod.default);
				setMode("editor");
			} catch (err) {
				console.error("[social preview]", err);
				if (!cancelled) setMode("video");
			}
		})();
		return () => {
			cancelled = true;
			restore?.();
		};
	}, [socialId, clipId, templateId, title]);

	if (mode === "loading") {
		return <p className="text-2 text-gray-11 p-4">{t("loading")}</p>;
	}
	if (mode === "editor" && Preview && Timeline) {
		return (
			<div>
				<div className="h-ui-480 flex flex-col bg-black rounded-lg overflow-hidden">
					<div className="flex-1 min-h-0">
						<Preview readOnly={!editable} />
					</div>
					<div className="h-44 shrink-0">
						<Timeline readOnly={!editable} />
					</div>
				</div>
				{editable ? <CaptionFields /> : null}
			</div>
		);
	}
	const ranges = parts && parts.length > 0 ? parts : [{ startSec, endSec }];
	return <RangeVideo url={fallbackUrl} parts={ranges} />;
}

export async function readSocialProjectEdit(): Promise<Record<
	string,
	unknown
> | null> {
	const { openReelToShotstack } = await import("@/lib/template/converter");
	const project = useProjectStore.getState().project;
	if (!project?.timeline) return null;
	return openReelToShotstack(
		project as Parameters<typeof openReelToShotstack>[0],
	) as unknown as Record<string, unknown>;
}

function captionEntries(project: {
	timeline?: {
		tracks?: {
			name?: string;
			type?: string;
			clips?: { id: string; type?: string; text?: string }[];
		}[];
	};
	_shotstack?: { textClipData?: Record<string, { text?: unknown }> };
}): { id: string; text: string }[] {
	const side = project._shotstack?.textClipData;
	if (side && Object.keys(side).length > 0) {
		return Object.entries(side).map(([id, data]) => ({
			id,
			text: typeof data?.text === "string" ? data.text : "",
		}));
	}
	const items: { id: string; text: string }[] = [];
	for (const track of project.timeline?.tracks ?? []) {
		if (track.type !== "text") continue;
		for (const clip of track.clips ?? []) {
			if (clip.type !== "text") continue;
			items.push({ id: clip.id, text: clip.text || "" });
		}
	}
	return items;
}

function CaptionFields() {
	const t = useTranslations("publicPages.socialPreview");
	const project = useProjectStore((state) => state.project);
	const updateTextContent = useProjectStore((state) => state.updateTextContent);
	const items = captionEntries(project as Parameters<typeof captionEntries>[0]);
	if (items.length === 0) {
		return (
			<p className="mt-2 text-1 text-gray-11">
				{t("noCaptions")}
			</p>
		);
	}
	return (
		<div className="mt-3 space-y-2">
			<p className="text-11px font-semibold uppercase tracking-[0.14em] text-gray-10">
				{t("captions")}
			</p>
			{items.map((item, index) => (
				<label key={item.id} className="block">
					<span className="block text-11px text-gray-11 mb-1">
						{t("captionN", { n: index + 1 })}
					</span>
					<textarea
						value={item.text}
						rows={2}
						className="w-full rounded-xl border border-gray-6 px-3 py-2 text-2"
						onChange={(event) => {
							const text = event.target.value;
							updateTextContent(item.id, text);
							const current = useProjectStore.getState().project as {
								modifiedAt: number;
								_shotstack?: {
									textClipData?: Record<string, { text?: unknown }>;
								};
							};
							const side = current._shotstack?.textClipData;
							if (!side?.[item.id]) return;
							useProjectStore.setState({
								project: {
									...useProjectStore.getState().project,
									modifiedAt: Date.now(),
									_shotstack: {
										...current._shotstack,
										textClipData: {
											...side,
											[item.id]: { ...side[item.id], text },
										},
									},
								} as typeof project,
							});
						}}
					/>
				</label>
			))}
		</div>
	);
}

function RangeVideo({
	url,
	parts,
}: {
	url: string;
	parts: { startSec: number; endSec: number }[];
}) {
	const t = useTranslations("publicPages.socialPreview");
	const ref = useRef<HTMLVideoElement>(null);
	const partsRef = useRef(parts);
	const indexRef = useRef(0);
	const [index, setIndex] = useState(0);
	partsRef.current = parts;
	const key = parts.map((part) => `${part.startSec}-${part.endSec}`).join("|");
	useEffect(() => {
		indexRef.current = 0;
		setIndex(0);
	}, [url, key]);
	useEffect(() => {
		const el = ref.current;
		if (!el || !url) return;
		const onTime = () => {
			const current = partsRef.current[indexRef.current];
			if (!current || el.currentTime + 0.05 < current.endSec) return;
			const next = indexRef.current + 1;
			if (next < partsRef.current.length) {
				indexRef.current = next;
				setIndex(next);
				el.currentTime = partsRef.current[next].startSec;
				void el.play().catch(() => undefined);
				return;
			}
			el.pause();
			indexRef.current = 0;
			setIndex(0);
			el.currentTime = partsRef.current[0]?.startSec ?? 0;
		};
		const onPlay = () => {
			const current = partsRef.current[indexRef.current];
			if (!current) return;
			if (
				el.currentTime < current.startSec ||
				el.currentTime >= current.endSec
			) {
				el.currentTime = current.startSec;
			}
		};
		el.addEventListener("timeupdate", onTime);
		el.addEventListener("play", onPlay);
		return () => {
			el.removeEventListener("timeupdate", onTime);
			el.removeEventListener("play", onPlay);
		};
	}, [url, key]);
	if (!url) {
		return (
			<p className="text-2 text-gray-11 p-4">{t("noVideo")}</p>
		);
	}
	return (
		<div>
			{parts.length > 1 ? (
				<p className="text-1 text-gray-11 mb-1">
					{t("partOf", { n: index + 1, total: parts.length })}
				</p>
			) : null}
			<video
				ref={ref}
				src={url}
				controls
				className="w-full max-h-ui-420 bg-black rounded-lg"
				preload="metadata"
			>
				<track kind="captions" />
			</video>
		</div>
	);
}
