"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getEditorHost } from "@/packages/editor-host";
import {
	buildVisionOverview,
	rowsInWindow,
	type VisionDetailRows,
	type VisionOverview,
	type VisionSource,
} from "@/lib/source/vision/details-shape";
import { LOCAL_PROVIDER } from "../services/local-vision";

/** Seconds in one page of rows. */
const PAGE_SEC = 120;
const RUNNING_POLL_MS = 20_000;
const LOCAL_REREAD_MS = 3_000;

const EMPTY_ROWS: VisionDetailRows = { faces: [], objects: [], text: [], moments: [], tags: [] };

export type VisionDetailsFile = { provider: string; fileId: string; sourceId?: string };

export type VisionDetailsState = {
	overview: VisionOverview | null;
	loading: boolean;
	/** The route said no, or this session has no way to read it. */
	unavailable: boolean;
	error: string | null;
	/** The rows of the page holding `t` and the ones either side, once loaded. */
	rowsNear: VisionDetailRows;
	/** Ask for the rows around a time. */
	loadAround: (t: number) => void;
	refresh: () => void;
};

function mergeRows(pages: VisionDetailRows[]): VisionDetailRows {
	return {
		faces: pages.flatMap((p) => p.faces),
		objects: pages.flatMap((p) => p.objects),
		text: pages.flatMap((p) => p.text),
		moments: pages.flatMap((p) => p.moments),
		tags: pages.flatMap((p) => p.tags),
		appearance: pages.flatMap((p) => p.appearance ?? []),
		turns: pages.flatMap((p) => p.turns ?? []),
	};
}

/**
 * A file's vision rows for the previewer. A cloud file reads the details route,
 * a page of rows at a time around the playhead. A Local file reads this
 * browser's index and never calls the route. A guest's cloud file has nothing
 * to read.
 */
export function useVisionDetails(file: VisionDetailsFile | null): VisionDetailsState {
	const [overview, setOverview] = useState<VisionOverview | null>(null);
	const [loading, setLoading] = useState(false);
	const [unavailable, setUnavailable] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [pageTick, setPageTick] = useState(0);
	const [refreshTick, setRefreshTick] = useState(0);
	const pages = useRef(new Map<number, VisionDetailRows>());
	const requested = useRef(new Set<number>());
	const localSource = useRef<VisionSource | null>(null);
	const centerPage = useRef(0);
	const provider = file?.provider ?? "";
	const fileId = file?.fileId ?? "";
	const sourceId = file?.sourceId ?? "";
	const isLocal = provider === LOCAL_PROVIDER;

	useEffect(() => {
		pages.current = new Map();
		requested.current = new Set();
		localSource.current = null;
		centerPage.current = 0;
		setOverview(null);
		setError(null);
		setUnavailable(false);
		setPageTick((n) => n + 1);
	}, [provider, fileId]);

	useEffect(() => {
		if (!provider || !fileId) return;
		if (!isLocal && !getEditorHost().libraries.account) {
			setUnavailable(true);
			return;
		}
		let cancelled = false;
		setLoading(true);
		const read = async (): Promise<VisionOverview | null> => {
			if (isLocal) {
				const { localVisionSource } = await import("../services/local-vision");
				const source = await localVisionSource(fileId);
				localSource.current = source;
				return source ? buildVisionOverview(source) : null;
			}
			const params = new URLSearchParams({ provider, fileId });
			if (sourceId) params.set("sourceId", sourceId);
			const res = await fetch(`/api/source-vision/details?${params.toString()}`, { credentials: "include" });
			if (res.status === 404 || res.status === 401) {
				if (!cancelled) setUnavailable(true);
				return null;
			}
			if (!res.ok) throw new Error("Could not read this video's details");
			const body = (await res.json()) as { overview?: VisionOverview };
			return body.overview ?? null;
		};
		read()
			.then((next) => {
				if (cancelled) return;
				setOverview(next);
				setError(null);
				// New rows may have landed in a page already read while a pass was running.
				pages.current = new Map();
				requested.current = new Set();
				setPageTick((n) => n + 1);
			})
			.catch((e: unknown) => {
				if (!cancelled) setError(e instanceof Error ? e.message : "Could not read this video's details");
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [provider, fileId, sourceId, isLocal, refreshTick]);

	// A Local file's index is saved in this browser as it goes (stills every
	// few seconds, captions per chunk): read again on each save, at most every
	// LOCAL_REREAD_MS, so Objects, Text and Captions fill in while it runs
	// rather than when the whole run is over.
	useEffect(() => {
		if (!isLocal || !fileId) return;
		let stop = () => {};
		let timer: number | null = null;
		let last = 0;
		let cancelled = false;
		const bump = () => {
			if (timer != null) return;
			const wait = Math.max(0, last + LOCAL_REREAD_MS - Date.now());
			timer = window.setTimeout(() => {
				timer = null;
				last = Date.now();
				setRefreshTick((n) => n + 1);
			}, wait);
		};
		void import("../services/local-sources").then(({ subscribeLocalSources }) => {
			if (!cancelled) stop = subscribeLocalSources(bump);
		});
		return () => {
			cancelled = true;
			stop();
			if (timer != null) window.clearTimeout(timer);
		};
	}, [isLocal, fileId]);

	const running =
		overview?.status.index === "running" ||
		overview?.status.moments === "running" ||
		overview?.status.speakers === "running";
	useEffect(() => {
		if (!running) return;
		const id = window.setInterval(() => setRefreshTick((n) => n + 1), RUNNING_POLL_MS);
		return () => window.clearInterval(id);
	}, [running]);

	const fetchPage = useCallback(
		(page: number) => {
			if (page < 0 || requested.current.has(page) || !provider || !fileId) return;
			requested.current.add(page);
			const from = page * PAGE_SEC;
			const to = from + PAGE_SEC;
			if (isLocal) {
				const source = localSource.current;
				pages.current.set(page, source ? rowsInWindow(source, from, to) : EMPTY_ROWS);
				setPageTick((n) => n + 1);
				return;
			}
			const params = new URLSearchParams({ provider, fileId, from: String(from), to: String(to) });
			if (sourceId) params.set("sourceId", sourceId);
			void fetch(`/api/source-vision/details?${params.toString()}`, { credentials: "include" })
				.then((res) => (res.ok ? res.json() : Promise.reject(new Error(String(res.status)))))
				.then((body: { rows?: VisionDetailRows }) => {
					pages.current.set(page, body.rows ?? EMPTY_ROWS);
					setPageTick((n) => n + 1);
				})
				.catch(() => {
					// A failed page can be asked for again the next time the playhead lands in it.
					requested.current.delete(page);
				});
		},
		[provider, fileId, sourceId, isLocal],
	);

	const loadAround = useCallback(
		(t: number) => {
			const page = Math.max(0, Math.floor(t / PAGE_SEC));
			if (page !== centerPage.current) {
				centerPage.current = page;
				setPageTick((n) => n + 1);
			}
			fetchPage(page);
			fetchPage(page - 1);
			fetchPage(page + 1);
		},
		[fetchPage],
	);

	const [rowsNear, setRowsNear] = useState<VisionDetailRows>(EMPTY_ROWS);
	// biome-ignore lint/correctness/useExhaustiveDependencies: pageTick is what says the page map changed.
	useEffect(() => {
		const center = centerPage.current;
		const near = [center - 1, center, center + 1]
			.map((page) => pages.current.get(page))
			.filter((page): page is VisionDetailRows => Boolean(page));
		const merged = mergeRows(near);
		// A row on a page edge is in both pages.
		const seen = new Set<string>();
		setRowsNear({
			faces: merged.faces.filter((r) => {
				const key = `f:${r.tSec}:${r.box?.x}:${r.box?.y}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			}),
			objects: merged.objects.filter((r) => {
				const key = `o:${r.tSec}:${r.label}:${r.box?.x}:${r.box?.y}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			}),
			text: merged.text.filter((r) => {
				const key = `x:${r.tSec}:${r.text}:${r.box?.x}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			}),
			moments: merged.moments.filter((r) => {
				const key = `m:${r.tSec}:${r.kind}:${r.caption}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			}),
			tags: merged.tags.filter((r) => {
				const key = `t:${r.tSec}:${r.kind}:${r.label}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			}),
			appearance: (merged.appearance ?? []).filter((r) => {
				const key = `a:${r.tSec}:${r.box?.x}:${r.box?.y}`;
				if (seen.has(key)) return false;
				seen.add(key);
				return true;
			}),
			// A turn that crosses a page edge comes back on both pages.
			turns: (merged.turns ?? [])
				.filter((r) => {
					const key = `s:${r.voice}:${r.start}`;
					if (seen.has(key)) return false;
					seen.add(key);
					return true;
				})
				.sort((a, b) => a.start - b.start),
		});
	}, [pageTick]);

	const refresh = useCallback(() => setRefreshTick((n) => n + 1), []);
	return { overview, loading, unavailable, error, rowsNear, loadAround, refresh };
}
