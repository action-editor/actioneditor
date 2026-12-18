"use client";

import type React from "react";
import { useLocalMediaSrc } from "../services/local-media-src";

/** An <img> that also shows a `local://` picture kept in this browser. */
export function MediaImg({ src, alt, ...rest }: React.ImgHTMLAttributes<HTMLImageElement> & { src: string }) {
	const shown = useLocalMediaSrc(src);
	return shown ? <img src={shown} alt={alt ?? ""} {...rest} /> : null;
}

/** A <video> that also plays a `local://` clip kept in this browser. */
export function MediaVideo({ src, ...rest }: React.VideoHTMLAttributes<HTMLVideoElement> & { src: string }) {
	const shown = useLocalMediaSrc(src);
	return shown ? <video src={shown} {...rest} /> : null;
}
