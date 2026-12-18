"use client";

/**
 * "Same take" — load a stored Comfy recipe and submit a new size.
 * Renders nothing when the source has no seed. Does not start a job until
 * the form is submitted.
 */

import { Loader2 } from "lucide-react";
import { useTranslations } from "use-intl";
import React, { useEffect, useState } from "react";

type Recipe = {
	seed?: number;
	width?: number;
	height?: number;
	ratio?: string;
	shape?: string;
	kind?: string;
};

type Source = {
	jobId?: string | null;
	segmentId?: string | null;
	mediaId?: string | null;
	url?: string | null;
};

const VIDEO_RATIOS = ["16:9", "9:16", "1:1"] as const;
const IMAGE_SHAPES = ["portrait", "square", "landscape"] as const;

function queryFor(source: Source): string {
	const params = new URLSearchParams();
	if (source.segmentId) params.set("segmentId", source.segmentId);
	else if (source.jobId) params.set("jobId", source.jobId);
	else if (source.mediaId) params.set("mediaId", source.mediaId);
	else if (source.url) params.set("url", source.url);
	return params.toString();
}

export function ReplayTakeControls({
	source,
	onStarted,
	className,
}: {
	source: Source;
	onStarted?: (jobId: string) => void;
	className?: string;
}) {
	const t = useTranslations("editorPanelsB.replayTakeControls");
	const key = queryFor(source);
	const [recipe, setRecipe] = useState<Recipe | null>(null);
	const [open, setOpen] = useState(false);
	const [ratio, setRatio] = useState("16:9");
	const [shape, setShape] = useState("square");
	const [width, setWidth] = useState("");
	const [height, setHeight] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [loaded, setLoaded] = useState(false);

	useEffect(() => {
		if (!key) return;
		let cancelled = false;
		setLoaded(false);
		void (async () => {
			try {
				const res = await fetch(`/api/ai-content/replay?${key}`, {
					credentials: "include",
				});
				const json = (await res.json()) as { generationRecipe?: Recipe | null };
				if (cancelled) return;
				const next = json.generationRecipe?.seed ? json.generationRecipe : null;
				setRecipe(next);
				if (next?.ratio && (VIDEO_RATIOS as readonly string[]).includes(next.ratio)) {
					setRatio(next.ratio);
				}
				if (next?.shape && (IMAGE_SHAPES as readonly string[]).includes(next.shape)) {
					setShape(next.shape);
				}
				if (next?.width && next?.height) {
					setWidth(String(next.width));
					setHeight(String(next.height));
				}
			} catch {
				if (!cancelled) setRecipe(null);
			} finally {
				if (!cancelled) setLoaded(true);
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [key]);

	if (!key || !loaded || !recipe?.seed) return null;
	const video =
		recipe.kind === "i2v" ||
		recipe.kind === "t2v" ||
		recipe.kind === "hunyuan15" ||
		recipe.kind === "s2v" ||
		Boolean(source.segmentId);

	const submit = async () => {
		if (busy) return;
		setBusy(true);
		setError("");
		const w = Number(width);
		const h = Number(height);
		const body: Record<string, unknown> = {
			...(source.segmentId ? { segmentId: source.segmentId } : {}),
			...(source.jobId ? { jobId: source.jobId } : {}),
			...(source.mediaId ? { mediaId: source.mediaId } : {}),
			...(source.url && !source.mediaId && !source.jobId && !source.segmentId
				? { url: source.url }
				: {}),
		};
		if (Number.isFinite(w) && w >= 16 && Number.isFinite(h) && h >= 16) {
			body.width = w;
			body.height = h;
		} else if (video) {
			body.ratio = ratio;
		} else {
			body.shape = shape;
		}
		try {
			const res = await fetch("/api/ai-content/replay", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			});
			const json = (await res.json()) as { error?: string; jobId?: string };
			if (!res.ok) throw new Error(json.error || t("replayFailed"));
			if (json.jobId) onStarted?.(json.jobId);
			setOpen(false);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("replayFailed"));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className={className ? `${className} space-y-1.5` : "space-y-1.5"}>
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="w-full text-11px px-2 py-1 rounded border border-border text-text-secondary hover:text-text-primary"
			>
				{t("sameTake")}
			</button>
			{open ? (
				<div className="space-y-1.5 rounded-lg border border-border p-2">
					<p className="text-10px text-text-muted">
						{t("seedHint", { seed: String(recipe.seed) })}
						{recipe.width && recipe.height
							? ` ${t("currentSize", { width: recipe.width, height: recipe.height })}`
							: ""}
					</p>
					{video ? (
						<div className="flex gap-1">
							{VIDEO_RATIOS.map((item) => (
								<button
									key={item}
									type="button"
									onClick={() => {
										setRatio(item);
										setWidth("");
										setHeight("");
									}}
									className={`flex-1 text-10px py-1 rounded border ${
										ratio === item && !width
											? "border-primary text-text-primary"
											: "border-border text-text-muted"
									}`}
								>
									{item}
								</button>
							))}
						</div>
					) : (
						<div className="flex gap-1">
							{IMAGE_SHAPES.map((item) => (
								<button
									key={item}
									type="button"
									onClick={() => {
										setShape(item);
										setWidth("");
										setHeight("");
									}}
									className={`flex-1 text-10px py-1 rounded border ${
										shape === item && !width
											? "border-primary text-text-primary"
											: "border-border text-text-muted"
									}`}
								>
									{t(`shapes.${item}`)}
								</button>
							))}
						</div>
					)}
					<div className="flex gap-1">
						<input
							value={width}
							onChange={(e) => setWidth(e.target.value)}
							placeholder={t("width")}
							inputMode="numeric"
							className="w-full text-11px px-2 py-1 rounded border border-border bg-transparent"
						/>
						<input
							value={height}
							onChange={(e) => setHeight(e.target.value)}
							placeholder={t("height")}
							inputMode="numeric"
							className="w-full text-11px px-2 py-1 rounded border border-border bg-transparent"
						/>
					</div>
					<button
						type="button"
						disabled={busy}
						onClick={() => void submit()}
						className="w-full flex items-center justify-center gap-1.5 text-11px px-2 py-1.5 rounded-lg bg-primary text-primary-foreground disabled:opacity-40"
					>
						{busy ? <Loader2 size={11} className="animate-spin" /> : null}
						{t("regenerate")}
					</button>
					{error ? <p className="text-10px text-red-11">{error}</p> : null}
				</div>
			) : null}
		</div>
	);
}
