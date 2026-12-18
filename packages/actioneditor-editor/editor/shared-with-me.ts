/**
 * Files other people shared with this user.
 *
 * Shared files are the one group in the Sources tab that doesn't belong to a
 * source. The accordion is organised by where a file lives — that HighLevel
 * location, My Files — and a received share can come from any of
 * them, including places the recipient has no connection to at all. So they are
 * presented the way search results are: one flat list spanning providers, using
 * the same row component and the same per-item selection, which already handles
 * a list whose rows disagree about their provider.
 *
 * Rows carry the provider's own public URL wherever one exists, which for
 * HighLevel is always. A selected file's URL is persisted into
 * the pipeline and later fetched by things with no browser session — Salad's
 * Node-side QC and compare, `copyToFilesafe`, hosted import — so a cookie-gated
 * app URL here would break generation for exactly the files someone shared.
 */

import { libraryTextText } from "@/lib/i18n/page-text";
import { useCallback, useEffect, useState } from "react";
import type { SourceSearchHit } from "./SourceSearch";

interface SharedFileResponse {
	id: string;
	provider: string;
	source_id: string;
	file_id: string;
	name: string;
	content_type: string | null;
	size_bytes: number | null;
	role: string;
	owner_name: string | null;
	/** Public provider URL, or a resolver endpoint. */
	url: string;
}

export interface UseSharedWithMeResult {
	hits: SourceSearchHit[];
	loading: boolean;
	error: string | null;
	reload: () => void;
}

export function useSharedWithMe(): UseSharedWithMeResult {
	const [hits, setHits] = useState<SourceSearchHit[]>([]);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const reload = useCallback(() => {
		let cancelled = false;
		setLoading(true);
		setError(null);
		fetch("/api/media/shares?sharedWithMe=1", { credentials: "same-origin" })
			.then((res) => res.json())
			.then((data: { files?: SharedFileResponse[]; error?: string }) => {
				if (cancelled) return;
				if (data.error) {
					setError(data.error);
					setHits([]);
					return;
				}
				setHits(
					(data.files ?? []).map((f) => ({
						// The catalog id is already unique per file, and distinguishes a
						// shared row from the same file browsed at its source.
						key: `shared-with-me:${f.id}`,
						provider: f.provider,
						sourceId: f.source_id,
						accountName: f.owner_name
							? `Shared by ${f.owner_name}`
							: "Shared with me",
						item: {
							id: f.file_id,
							type: "file" as const,
							name: f.name,
							size: f.size_bytes ?? undefined,
							url: f.url,
							contentType: f.content_type ?? undefined,
						},
						matchedOn: "name" as const,
					})),
				);
			})
			.catch(() => {
				if (!cancelled) {
					setError(libraryTextText("sharedWithMe.loadFailed"));
					setHits([]);
				}
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	useEffect(() => reload(), [reload]);

	return { hits, loading, error, reload };
}
