"use client";

import { useEffect } from "react";
import { MISSING_ASSET_SCRIPT, PAGE_STARTED_GLOBAL } from "@/lib/util/missing-asset-recovery";

/**
 * The script that gets a page going again when one of its built files was
 * missing (lib/util/missing-asset-recovery.ts), and the mark that tells it the
 * page did start. Goes first in <head>, before anything that loads a file.
 */
export function AssetRecovery({ nonce }: { nonce?: string }) {
	useEffect(() => {
		(window as unknown as Record<string, unknown>)[PAGE_STARTED_GLOBAL] = true;
	}, []);
	return (
		<script
			nonce={nonce}
			// biome-ignore lint/security/noDangerouslySetInnerHtml: static inline script
			dangerouslySetInnerHTML={{ __html: MISSING_ASSET_SCRIPT }}
		/>
	);
}
