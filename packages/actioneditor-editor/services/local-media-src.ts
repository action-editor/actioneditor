"use client";

import { useEffect, useState } from "react";
import { localMediaIdOf } from "@/lib/editor/session";
import { loadMediaBlob } from "./media-storage";

/**
 * What an <img> or <video> can show for a media address: the address itself,
 * or for a `local://` one (a blob in this browser's media store) an object URL
 * of the blob: empty while it loads, or when the blob is not in this browser.
 */
export function useLocalMediaSrc(url: string | undefined): string {
	const id = url ? localMediaIdOf(url) : null;
	const [src, setSrc] = useState("");
	useEffect(() => {
		if (!id) return;
		let objectUrl = "";
		let live = true;
		void loadMediaBlob(id)
			.catch(() => null)
			.then((blob) => {
				if (!live || !blob) return;
				objectUrl = URL.createObjectURL(blob);
				setSrc(objectUrl);
			});
		return () => {
			live = false;
			setSrc("");
			if (objectUrl) URL.revokeObjectURL(objectUrl);
		};
	}, [id]);
	return id ? src : (url ?? "");
}
