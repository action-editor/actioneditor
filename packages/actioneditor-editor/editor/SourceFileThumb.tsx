"use client";

import { FileText, Film, Image as ImageIcon, Music } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
	previewKindForSourceFile,
	type SourcePreviewFile,
	sourceFileThumbSrc,
} from "./source-file-preview";

function TypeIcon({ file, size }: { file: SourcePreviewFile; size: number }) {
	const kind = previewKindForSourceFile(file.name, file.contentType);
	if (kind === "video")
		return <Film size={size} className="text-violet-11 shrink-0" />;
	if (kind === "audio")
		return <Music size={size} className="text-amber-11 shrink-0" />;
	if (kind === "image")
		return <ImageIcon size={size} className="text-emerald-11 shrink-0" />;
	return <FileText size={size} className="text-text-muted shrink-0" />;
}

/**
 * Image or first-frame video fill for a Sources icon tile. Media is not
 * requested until the tile is near the viewport, and a failed load falls back
 * to the same type icon the list view uses.
 */
export function SourceFileThumb({
	file,
	iconSize = 16,
}: {
	file: SourcePreviewFile;
	iconSize?: number;
}) {
	const rootRef = useRef<HTMLDivElement>(null);
	const videoRef = useRef<HTMLVideoElement>(null);
	const [visible, setVisible] = useState(false);
	const [ready, setReady] = useState(false);
	const [failed, setFailed] = useState(false);

	const kind = previewKindForSourceFile(file.name, file.contentType);
	const src = sourceFileThumbSrc(file);
	const renderAs = kind === "image" ? "image" : kind === "video" ? "video" : null;
	const canThumb = !!src && !!renderAs && !failed;

	useEffect(() => {
		const el = rootRef.current;
		if (!el) return;
		const io = new IntersectionObserver(
			([entry]) => {
				if (entry?.isIntersecting) setVisible(true);
			},
			{ rootMargin: "160px" },
		);
		io.observe(el);
		return () => io.disconnect();
	}, []);

	useEffect(() => {
		const video = videoRef.current;
		if (!video || !visible || renderAs !== "video" || !src) return;
		const showFrame = () => {
			try {
				if (video.currentTime >= 0.05) return;
				const duration = Number.isFinite(video.duration) ? video.duration : 0;
				video.currentTime =
					duration > 0 ? Math.min(0.25, duration * 0.05) : 0.1;
			} catch {
				/* first decoded frame is fine */
			}
		};
		video.addEventListener("loadeddata", showFrame);
		return () => video.removeEventListener("loadeddata", showFrame);
	}, [visible, renderAs, src]);

	const activeSrc = visible && canThumb ? src : null;
	const videoSrc =
		activeSrc && renderAs === "video"
			? activeSrc.includes("#")
				? activeSrc
				: `${activeSrc}#t=0.1`
			: null;

	return (
		<div
			ref={rootRef}
			className="relative w-full h-full flex items-center justify-center"
		>
			{(!ready || !canThumb) && <TypeIcon file={file} size={iconSize} />}
			{activeSrc && renderAs === "image" && (
				// biome-ignore lint/performance/noImgElement: user media URLs are arbitrary hosts
				// biome-ignore lint/a11y/noNoninteractiveElementInteractions: onLoad/onError only track loading to fade the thumbnail in or fall back to the type icon; not a user interaction
				<img
					src={activeSrc}
					alt=""
					className={`absolute inset-0 w-full h-full object-cover pointer-events-none ${
						ready ? "opacity-100" : "opacity-0"
					}`}
					onLoad={() => setReady(true)}
					onError={() => setFailed(true)}
				/>
			)}
			{videoSrc && (
				<video
					ref={videoRef}
					src={videoSrc}
					muted
					playsInline
					preload="metadata"
					className={`absolute inset-0 w-full h-full object-cover pointer-events-none ${
						ready ? "opacity-100" : "opacity-0"
					}`}
					onLoadedData={() => setReady(true)}
					onError={() => setFailed(true)}
				/>
			)}
			{kind === "video" && ready && (
				<div className="absolute bottom-1 right-1 p-0.5 rounded bg-black/65 pointer-events-none">
					<Film size={9} className="text-gray-12" />
				</div>
			)}
		</div>
	);
}
