"use client";

import { ChevronDown, ChevronRight, Globe, Plus } from "lucide-react";
import { askConfirm } from "@/lib/editor/web-confirm";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { selectedFileLookupKey } from "@/lib/pipeline/selected-files";
import { groupByDomain, websiteDomain } from "@/lib/website/domains";
import { peekShowSource, sameSourceHost } from "./show-source";
import {
	WEBSITE_PROVIDER,
	websiteSourceId,
	websiteTextFileId,
} from "@/lib/website/types";
import type { SelectedFile } from "./PipelineSourcesTab";
import { discoverPagesInTab, sourcesFetch } from "../services/local-web-sources";
import { SourceErrorText } from "./SourceErrorText";

export interface WebsiteSourceSummary {
	id: string;
	url: string;
	title: string | null;
	mode: "page" | "pages" | "discover";
	lastCheckedAt: string | null;
	lastFetchVia: "browser" | "server" | "worker" | null;
	lastError: string | null;
	scriptRendered: boolean;
	pageCount: number;
	pendingCount: number;
	onPipeline?: boolean;
}

interface WebsiteAssetRow {
	fileId: string;
	kind: "image" | "video" | "audio";
	hostedUrl: string | null;
	contentType: string | null;
	name: string;
	/** A pipeline kept in this browser, inside the desktop app: the "This computer" file it was saved as. */
	localFileId?: string | null;
}

interface WebsitePageRow {
	id: string;
	url: string;
	title: string | null;
	status: string;
	error: string | null;
	scriptRendered: boolean;
	hasText: boolean;
	bodyPreview: string;
	assets: WebsiteAssetRow[];
}

interface DiscoveredPage {
	url: string;
	title: string;
}

type AddMode = "page" | "pages" | "discover";

function SourceCheckbox(props: {
	checked: boolean;
	mixed?: boolean;
	label: string;
	disabled?: boolean;
	onChange: () => void;
}) {
	const ref = useRef<HTMLInputElement>(null);
	useEffect(() => {
		if (ref.current) ref.current.indeterminate = !!props.mixed && !props.checked;
	}, [props.mixed, props.checked]);
	return (
		<input
			ref={ref}
			type="checkbox"
			className="shrink-0"
			checked={props.checked}
			disabled={props.disabled}
			aria-label={props.label}
			onChange={props.onChange}
		/>
	);
}

function pagePath(url: string): string {
	try {
		const u = new URL(url);
		return `${u.pathname}${u.search}` || "/";
	} catch {
		return url;
	}
}

export function WebsiteSourcesSection(props: {
	pipelineId?: string | null;
	selectedFiles: Record<string, SelectedFile>;
	onToggleFile: (file: SelectedFile) => void;
	onPreviewMedia: (url: string, name: string, contentType?: string) => void;
	/** Shared-pipeline viewers see only pages selected on this pipeline. */
	restrictToSelection?: boolean;
}) {
	const { pipelineId } = props;
	const t = useTranslations("pipelineSources.websites");
	const [open, setOpen] = useState(false);
	const [sites, setSites] = useState<WebsiteSourceSummary[]>([]);
	const [adding, setAdding] = useState(false);
	const [url, setUrl] = useState("");
	const [title, setTitle] = useState("");
	const [mode, setMode] = useState<AddMode>("page");
	const [pageList, setPageList] = useState("");
	const [discovered, setDiscovered] = useState<DiscoveredPage[]>([]);
	const [picked, setPicked] = useState<Record<string, boolean>>({});
	const [expandedId, setExpandedId] = useState<string | null>(null);
	const [pagesBySite, setPagesBySite] = useState<
		Record<string, WebsitePageRow[]>
	>({});
	const [busyId, setBusyId] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [textPreview, setTextPreview] = useState<{
		title: string;
		body: string;
	} | null>(null);
	const [highlightUrl, setHighlightUrl] = useState<string | null>(null);

	const loadPages = useCallback(async (sourceId: string) => {
		const res = await sourcesFetch(`/api/pipeline-websites/${sourceId}/pages`, {
			credentials: "include",
		});
		const data = await res.json();
		if (res.ok) {
			setPagesBySite((prev) => ({ ...prev, [sourceId]: data.pages ?? [] }));
		}
	}, []);

	const refresh = useCallback(async () => {
		if (!pipelineId) return;
		try {
			const res = await sourcesFetch(
				`/api/pipeline-websites?pipelineId=${encodeURIComponent(pipelineId)}`,
				{ credentials: "include" },
			);
			const data = await res.json();
			if (!res.ok) throw new Error(data.error || t("errors.load"));
			const list = (data.websites ?? []) as WebsiteSourceSummary[];
			setSites(list);
			await Promise.all(list.map((site) => loadPages(site.id)));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		}
	}, [pipelineId, loadPages, t]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	useEffect(() => {
		const apply = () => {
			const pending = peekShowSource();
			if (!pending || pending.kind !== "website") return;
			setOpen(true);
			setHighlightUrl(pending.url || null);
			void refresh();
		};
		apply();
		window.addEventListener("ec-show-source", apply);
		return () => window.removeEventListener("ec-show-source", apply);
	}, [refresh]);

	const highlightHost = highlightUrl ? websiteDomain(highlightUrl) : "";
	useEffect(() => {
		if (!highlightHost) return;
		setExpandedId(highlightHost);
		document
			.querySelector("[data-tour='pipeline-website-highlight']")
			?.scrollIntoView({ block: "center" });
	}, [highlightHost, sites]);

	const findPages = async () => {
		if (!pipelineId || !url.trim()) return;
		setBusyId("discover");
		setError(null);
		try {
			// The tab or the desktop app first; when it cannot, the route asks
			// the owner's own machine (our server reads no site). A pipeline kept in
			// this browser is answered in the tab by sourcesFetch either way.
			let data = (await discoverPagesInTab(url.trim())) as { pages?: DiscoveredPage[]; title?: string; error?: string } | null;
			if (!data) {
				const res = await sourcesFetch("/api/pipeline-websites/discover", {
					method: "POST",
					credentials: "include",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ pipelineId, url: url.trim() }),
				});
				data = (await res.json()) as { pages?: DiscoveredPage[]; title?: string; error?: string };
				if (!res.ok) throw new Error(data.error || t("errors.read"));
			}
			const pages = (data.pages ?? []) as DiscoveredPage[];
			setDiscovered(pages);
			const next: Record<string, boolean> = {};
			for (const page of pages) next[page.url] = true;
			setPicked(next);
			if (!title.trim() && typeof data.title === "string") setTitle(data.title);
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusyId(null);
		}
	};

	const addSite = async () => {
		if (!pipelineId || !url.trim()) return;
		setBusyId("add");
		setError(null);
		try {
			const pageUrls =
				mode === "pages"
					? pageList
							.split(/\n+/)
							.map((s) => s.trim())
							.filter(Boolean)
					: mode === "discover"
						? discovered.filter((p) => picked[p.url]).map((p) => p.url)
						: [];
			const res = await sourcesFetch("/api/pipeline-websites", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					pipelineId,
					url: url.trim(),
					title: title.trim() || undefined,
					mode,
					pageUrls,
				}),
			});
			const data = await res.json();
			if (!res.ok) throw new Error(data.error || t("errors.add"));
			setUrl("");
			setTitle("");
			setPageList("");
			setDiscovered([]);
			setPicked({});
			setAdding(false);
			await refresh();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusyId(null);
		}
	};

	const filesForPage = (site: WebsiteSourceSummary, page: WebsitePageRow) => {
		const srcId = websiteSourceId(site.id);
		const files: SelectedFile[] = [];
		if (page.hasText) {
			files.push({
				fileId: websiteTextFileId(page.id),
				sourceId: srcId,
				provider: WEBSITE_PROVIDER,
				name: page.title || "Web page",
				contentType: "text/plain",
			});
		}
		for (const asset of page.assets) {
			if (!asset.hostedUrl) continue;
			files.push({
				fileId: asset.fileId,
				sourceId: srcId,
				provider: WEBSITE_PROVIDER,
				name: page.title || asset.kind,
				url: asset.hostedUrl,
				contentType:
					asset.contentType ||
					(asset.kind === "video"
						? "video/mp4"
						: asset.kind === "audio"
							? "audio/mpeg"
							: "image/jpeg"),
			});
		}
		return files;
	};

	const fileOn = (file: SelectedFile) =>
		!!props.selectedFiles[
			selectedFileLookupKey(file.provider, file.sourceId, file.fileId)
		];

	const setFile = (file: SelectedFile, on: boolean) => {
		if (fileOn(file) !== on) props.onToggleFile(file);
	};

	const pageOn = (site: WebsiteSourceSummary, page: WebsitePageRow) => {
		const files = filesForPage(site, page);
		return files.length > 0 && files.every(fileOn);
	};

	const setPage = (site: WebsiteSourceSummary, page: WebsitePageRow, on: boolean) => {
		for (const file of filesForPage(site, page)) setFile(file, on);
	};

	const moveSite = async (id: string) => {
		const res = await sourcesFetch(`/api/pipeline-websites/${id}`, {
			method: "PATCH",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ pipelineId }),
		});
		const data = await res.json();
		if (!res.ok) throw new Error(data.error || t("errors.addThat"));
		const files = (data.files ?? []) as SelectedFile[];
		for (const file of files) setFile(file, true);
	};

	const groups = useMemo(() => {
		const rows = sites.map((site) => ({ ...site, url: site.url }));
		return groupByDomain(rows).map((group) => ({
			domain: group.domain,
			sites: group.items,
			pages: group.items.flatMap((site) =>
				(pagesBySite[site.id] ?? []).map((page) => ({ site, page })),
			),
		}));
	}, [sites, pagesBySite]);

	const toggleDomain = async (domain: string) => {
		const group = groups.find((g) => g.domain === domain);
		if (!group || !pipelineId) return;
		const here = group.sites.filter((site) => site.onPipeline !== false);
		const away = group.sites.filter((site) => site.onPipeline === false);
		const herePages = group.pages.filter((row) => row.site.onPipeline !== false);
		const selectedCount = herePages.filter((row) =>
			pageOn(row.site, row.page),
		).length;
		const allOn =
			herePages.length > 0
				? selectedCount === herePages.length
				: here.length > 0 && away.length === 0;
		setBusyId(domain);
		setError(null);
		try {
			if (away.length > 0 && !allOn) {
				for (const site of away) await moveSite(site.id);
				await refresh();
				return;
			}
			if (here.length > 0 && !allOn) {
				for (const row of herePages) setPage(row.site, row.page, true);
				return;
			}
			if (
				here.length > 0 &&
				!(await askConfirm(t("confirmRemove", { domain }), "remove"))
			) {
				return;
			}
			for (const row of herePages) setPage(row.site, row.page, false);
			for (const site of here) {
				const res = await sourcesFetch(`/api/pipeline-websites/${site.id}`, {
					method: "DELETE",
					credentials: "include",
				});
				const data = await res.json();
				if (!res.ok) throw new Error(data.error || t("errors.remove"));
			}
			await refresh();
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusyId(null);
		}
	};

	const togglePage = async (site: WebsiteSourceSummary, page: WebsitePageRow) => {
		setError(null);
		try {
			if (site.onPipeline === false) {
				setBusyId(page.id);
				await moveSite(site.id);
				await refresh();
				const siblings = (pagesBySite[site.id] ?? []).filter(
					(row) => row.id !== page.id,
				);
				for (const row of siblings) setPage(site, row, false);
				setPage(site, page, true);
				return;
			}
			setPage(site, page, !pageOn(site, page));
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusyId(null);
		}
	};

	if (!pipelineId) return null;

	return (
		<div data-tour="pipeline-websites" className="border-b border-border last:border-b-0">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen((v) => !v)}
				className="w-full px-3 py-2.5 flex items-center gap-2 text-left hover:bg-background-tertiary transition-colors"
			>
				{open ? (
					<ChevronDown size={12} className="text-text-muted shrink-0" />
				) : (
					<ChevronRight size={12} className="text-text-muted shrink-0" />
				)}
				<Globe size={12} className="text-sky-11 shrink-0" />
				<span className="text-11px font-medium text-text-primary flex-1">
					{t("title")}
				</span>
				{sites.length > 0 && (
					<span className="text-10px text-text-muted">{sites.length}</span>
				)}
			</button>
			{open && (
				<div className="px-2 pb-2 space-y-2">
					<p className="text-9px text-text-muted px-1 leading-relaxed">
						{t("intro")}
					</p>
					{error && <SourceErrorText text={error} className="text-10px text-red-11 px-1" />}
					{(props.restrictToSelection
						? groups
								.map((group) => ({
									...group,
									sites: group.sites.filter((site) => site.onPipeline !== false),
									pages: group.pages.filter(
										(row) =>
											row.site.onPipeline !== false &&
											pageOn(row.site, row.page),
									),
								}))
								.filter((group) => group.pages.length > 0)
						: groups
					).map((group) => {
						const here = group.sites.filter((site) => site.onPipeline !== false);
						const herePages = group.pages.filter(
							(row) => row.site.onPipeline !== false,
						);
						const selectedCount = herePages.filter((row) =>
							pageOn(row.site, row.page),
						).length;
						const allOn =
							herePages.length > 0
								? selectedCount === herePages.length
								: here.length > 0;
						const mixed = selectedCount > 0 && selectedCount < herePages.length;
						const expanded = expandedId === group.domain;
						const highlighted =
							highlightHost !== "" &&
							(group.domain === highlightHost ||
								group.sites.some((site) => sameSourceHost(site.url, highlightUrl ?? "")));
						return (
							<div
								key={group.domain}
								data-tour={highlighted ? "pipeline-website-highlight" : undefined}
								className={
									highlighted
										? "rounded border border-primary ring-2 ring-primary"
										: "rounded border border-border"
								}
							>
								<div className="flex items-center gap-1.5 px-2 py-1.5">
									<SourceCheckbox
										checked={allOn}
										mixed={mixed}
										disabled={busyId === group.domain}
										label={allOn ? t("removeDomain", { domain: group.domain }) : t("addDomain", { domain: group.domain })}
										onChange={() => void toggleDomain(group.domain)}
									/>
									<button
										type="button"
										className="flex-1 min-w-0 text-left"
										onClick={() =>
											setExpandedId(expanded ? null : group.domain)
										}
									>
										<div className="text-11px font-medium text-text-primary truncate">
											{group.domain}
										</div>
										<div className="text-9px text-text-muted truncate">
											{t("pages", { count: group.pages.length || group.sites.length })}
											{here.length === 0 ? ` · ${t("onAnotherPipeline")}` : ""}
										</div>
									</button>
									{expanded ? (
										<ChevronDown size={12} className="text-text-muted" />
									) : (
										<ChevronRight size={12} className="text-text-muted" />
									)}
								</div>
								{/* Why a site was not read, once per reason: a blocked site has no pages to open the row for. */}
								{[...new Set(here.map((site) => site.lastError).filter((e): e is string => !!e))].map((reason) => (
									<SourceErrorText key={reason} text={reason} className="px-2 pb-1 text-9px text-amber-11" />
								))}
								{expanded && (
									<div className="border-t border-border px-2 py-1 space-y-1">
										{group.pages.map(({ site, page }) => {
											const on = pageOn(site, page);
											return (
												<div
													key={page.id}
													className="flex items-center gap-1.5 py-0.5"
												>
													<SourceCheckbox
														checked={on}
														disabled={busyId === page.id}
														label={page.title || page.url}
														onChange={() => void togglePage(site, page)}
													/>
													<div className="min-w-0 flex-1">
														<div className="text-10px text-text-primary truncate">
															{page.title || pagePath(page.url)}
														</div>
														<div className="text-8px text-text-muted truncate">
															{pagePath(page.url)}
															{site.onPipeline === false
																? ` · ${t("otherPipeline")}`
																: ""}
															{page.assets.some((asset) => asset.localFileId)
																? ` · ${t("mediaOnComputer", { count: page.assets.filter((asset) => asset.localFileId).length })}`
																: ""}
														</div>
													</div>
													{page.hasText && (
														<button
															type="button"
															className="p-0.5 text-text-muted text-9px"
															onClick={() => {
																void sourcesFetch(
																	`/api/pipeline-websites/${site.id}/pages/${page.id}`,
																	{ credentials: "include" },
																)
																	.then((r) => r.json())
																	.then((d) =>
																		setTextPreview({
																			title:
																				d.page?.title ||
																				page.title ||
																				t("page"),
																			body:
																				d.page?.bodyText ||
																				page.bodyPreview ||
																				"",
																		}),
																	);
															}}
														>
															{t("view")}
														</button>
													)}
												</div>
											);
										})}
										{group.pages.length === 0 && (
											<p className="text-10px text-text-muted px-1">
												{t("noPages")}
											</p>
										)}
									</div>
								)}
							</div>
						);
					})}
					{!props.restrictToSelection && (adding ? (
						<div className="space-y-1.5 px-1">
							<input
								value={url}
								onChange={(e) => {
									setUrl(e.target.value);
									setDiscovered([]);
								}}
								placeholder="https://example.com/article"
								className="w-full text-11px bg-background-tertiary border border-border rounded px-2 py-1"
							/>
							<input
								value={title}
								onChange={(e) => setTitle(e.target.value)}
								placeholder={t("optionalTitle")}
								className="w-full text-11px bg-background-tertiary border border-border rounded px-2 py-1"
							/>
							<select
								value={mode}
								onChange={(e) => setMode(e.target.value as AddMode)}
								className="text-10px bg-background-tertiary border border-border rounded px-1 py-0.5"
							>
								<option value="page">{t("modes.page")}</option>
								<option value="pages">{t("modes.pages")}</option>
								<option value="discover">{t("modes.discover")}</option>
							</select>
							{mode === "pages" && (
								<textarea
									value={pageList}
									onChange={(e) => setPageList(e.target.value)}
									placeholder={t("pageListPlaceholder")}
									rows={4}
									className="w-full text-11px bg-background-tertiary border border-border rounded px-2 py-1"
								/>
							)}
							{mode === "discover" && (
								<div className="space-y-1">
									<button
										type="button"
										disabled={busyId === "discover" || !url.trim()}
										onClick={() => void findPages()}
										className="text-10px px-2 py-0.5 rounded bg-background-tertiary text-text-primary"
									>
										{busyId === "discover" ? t("looking") : t("modes.discover")}
									</button>
									{discovered.map((page) => (
										<label
											key={page.url}
											className="flex items-center gap-1 text-10px text-text-primary"
										>
											<input
												type="checkbox"
												checked={picked[page.url] !== false}
												onChange={(e) =>
													setPicked((prev) => ({
														...prev,
														[page.url]: e.target.checked,
													}))
												}
											/>
											<span className="truncate">{page.title || page.url}</span>
										</label>
									))}
								</div>
							)}
							<div className="flex gap-1">
								<button
									type="button"
									disabled={
										busyId === "add" ||
										(mode === "discover" && discovered.length === 0)
									}
									onClick={() => void addSite()}
									className="text-10px px-2 py-0.5 rounded bg-primary/20 text-primary disabled:opacity-40"
								>
									{busyId === "add" ? t("adding") : t("addWebsite")}
								</button>
								<button
									type="button"
									onClick={() => setAdding(false)}
									className="text-10px px-2 py-0.5 text-text-muted"
								>
									{t("cancel")}
								</button>
							</div>
						</div>
					) : (
						<button
							type="button"
							onClick={() => setAdding(true)}
							className="flex items-center gap-1 px-1 text-10px text-text-muted hover:text-primary"
						>
							<Plus size={11} />
							{t("addWebsite")}
						</button>
					))}
					{textPreview && (
						<div className="rounded border border-border p-2 space-y-1">
							<div className="flex items-center gap-1">
								<span className="text-10px font-medium text-text-primary flex-1 truncate">
									{textPreview.title}
								</span>
								<button
									type="button"
									className="text-9px text-text-muted"
									onClick={() => setTextPreview(null)}
								>
									{t("close")}
								</button>
							</div>
							<p className="text-10px text-text-muted whitespace-pre-wrap max-h-40 overflow-auto">
								{textPreview.body}
							</p>
						</div>
					)}
				</div>
			)}
		</div>
	);
}
