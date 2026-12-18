"use client";

/**
 * The name of the folder My Files shows, when the person chose one of their
 * own for uploads (Settings → "Where your uploads are saved"): "Google Drive:
 * Action Editor/Uploads". Null when My Files is the install's own (HighLevel),
 * with "keep a copy" (My Files stays there), for a guest, or while loading.
 * Read once per page from /api/storage/output-destination.
 */

import { useEffect, useState } from "react";

type Answer = { input?: { label?: string; keepCopy?: boolean } | null };

let asked: Promise<string | null> | null = null;

export function myFilesHomeLabel(): Promise<string | null> {
	asked ??= fetch("/api/storage/output-destination", { credentials: "same-origin" })
		.then(async (res) => {
			if (!res.ok) return null;
			const input = ((await res.json()) as Answer).input;
			return input && !input.keepCopy && input.label ? input.label : null;
		})
		.catch(() => null);
	return asked;
}

/** {@link myFilesHomeLabel} for a component; `enabled` false (a guest) never asks. */
export function useMyFilesHomeLabel(enabled = true): string | null {
	const [label, setLabel] = useState<string | null>(null);
	useEffect(() => {
		if (!enabled) return;
		let gone = false;
		void myFilesHomeLabel().then((l) => {
			if (!gone) setLabel(l);
		});
		return () => {
			gone = true;
		};
	}, [enabled]);
	return label;
}
