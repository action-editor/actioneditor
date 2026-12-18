"use client";

import { useLocale, useTranslations } from "use-intl";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { UPGRADE_TIERS } from "@/lib/plan/tiers";
import { upgradePlanHref } from "@/lib/plan/upgrade-link";
import { STARTER_PRODUCT_ID, TEAM_PRODUCT_ID } from "@/lib/plan/grants";
import {
	type AssembledClip,
	assembleClipPieces,
	clipLengthSec,
	clipMontagePrompt,
	clipParts,
	clipScheduleDays,
	clipsCoveringTime,
	DEFAULT_PLAN_TIMEZONE,
	DEFAULT_VIEWS_PER_VIDEO,
	estimateReach,
	filterClips,
	formatBillingDate,
	formatPlanClock,
	hasScheduleBefore,
	isPosted,
	mergeChannelBrand,
	nudgeClipBounds,
	PLAN_TIMEZONES,
	parseClipMontage,
	planSlot,
	planTimezoneShort,
	resolveCallToAction,
	resolveCopy,
	type SocialBoardData,
	type SocialChannel,
	type SocialClip,
	type SocialClipRatio,
	type SocialPiece,
	scheduleOnDay,
	searchTranscriptWords,
	sortClipRatios,
	type TranscriptWord,
} from "@/lib/social/board";
import { readSocialProjectEdit, SocialPreview } from "./social-preview";

type Board = {
	id: string;
	title: string;
	data: SocialBoardData;
	editor: boolean;
	finishedByClip?: Record<string, FinishedVideo[]>;
};

type SocialT = ReturnType<typeof useTranslations<"publicPages.socialClient">>;

type FinishedVideo = {
	templateId: string;
	ratio: string | null;
	url: string;
	title: string;
};

export function PlanPasswordForm({
	socialId,
	title,
}: {
	socialId: string;
	title: string;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [password, setPassword] = useState("");
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	return (
		<form
			className="max-w-md w-full bg-gray-1 border border-gray-6 rounded-2xl p-8"
			onSubmit={(event) => {
				event.preventDefault();
				setBusy(true);
				setError(null);
				void fetch(`/api/social/${encodeURIComponent(socialId)}`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ op: "unlock", password }),
				})
					.then(async (res) => {
						if (!res.ok) {
							setError(t("passwordWrong"));
							setBusy(false);
							return;
						}
						window.location.reload();
					})
					.catch(() => {
						setError(t("openFailed"));
						setBusy(false);
					});
			}}
		>
			<p className="text-11px font-semibold uppercase tracking-widest text-gray-10 mb-2">
				{t("socialPlan")}
			</p>
			<h1 className="text-5 font-semibold text-gray-12 mb-2">
				{title || t("socialPlan")}
			</h1>
			<p className="text-2 text-gray-11 mb-4">
				{t("passwordAsk")}
			</p>
			<label className="block text-2 font-semibold text-gray-12 mb-1">
				{t("password")}
				<input
					type="password"
					value={password}
					onChange={(event) => setPassword(event.target.value)}
					autoComplete="current-password"
					className="mt-1 w-full border border-gray-7 rounded-lg px-3 py-2 font-normal"
				/>
			</label>
			{error ? <p className="text-2 text-red-11 mt-2">{error}</p> : null}
			<button
				type="submit"
				disabled={busy || !password.trim()}
				className="mt-4 w-full bg-emerald-9 text-white font-semibold py-2.5 rounded-lg disabled:opacity-40"
			>
				{busy ? t("checking") : t("openPlan")}
			</button>
		</form>
	);
}

export function SocialClient({
	socialId,
	initial,
	finishedByClip: initialFinished = {},
	editor,
	canCreate,
	canImport,
	canEditLink,
	canManageLinks = false,
}: {
	socialId: string;
	initial: { id: string; title: string; data: SocialBoardData } | null;
	finishedByClip?: Record<string, FinishedVideo[]>;
	editor: boolean;
	canCreate: boolean;
	canImport: boolean;
	canEditLink: boolean;
	canManageLinks?: boolean;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [board, setBoard] = useState<Board | null>(
		initial ? { ...initial, editor } : null,
	);
	const [finishedByClip, setFinishedByClip] =
		useState<Record<string, FinishedVideo[]>>(initialFinished);
	const [error, setError] = useState<string | null>(null);
	const [busy, setBusy] = useState(false);
	const [channelId, setChannelId] = useState<string | null>(null);
	const [sourceFilter, setSourceFilter] = useState<string>("");
	const [maxSec, setMaxSec] = useState(90);
	const [openId, setOpenId] = useState<string | null>(null);
	const [calendarClipId, setCalendarClipId] = useState<string | null>(null);

	const reload = useCallback(async () => {
		const res = await fetch(`/api/social/${encodeURIComponent(socialId)}`);
		if (!res.ok) {
			const body = (await res.json().catch(() => null)) as {
				error?: string;
			} | null;
			throw new Error(body?.error || t("loadFailed"));
		}
		const json = (await res.json()) as Board;
		setBoard(json);
		setFinishedByClip(json.finishedByClip ?? {});
	}, [socialId, t]);

	const patch = useCallback(
		async (body: Record<string, unknown>) => {
			setBusy(true);
			setError(null);
			try {
				const res = await fetch(`/api/social/${encodeURIComponent(socialId)}`, {
					method: "PATCH",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify(body),
				});
				const json = (await res.json().catch(() => null)) as
					| Board
					| { error?: string }
					| null;
				if (!res.ok) {
					throw new Error(
						(json as { error?: string } | null)?.error || t("saveFailed"),
					);
				}
				if (json && "data" in json) setBoard(json as Board);
				else await reload();
			} catch (err) {
				setError(err instanceof Error ? err.message : t("saveFailed"));
			} finally {
				setBusy(false);
			}
		},
		[socialId, reload, t],
	);

	if (!board) {
		return (
			<div
				data-social-root
				className="min-h-screen bg-gray-2 flex items-center justify-center p-8"
			>
				<div className="max-w-md bg-gray-1 border border-gray-6 rounded-2xl p-8 text-center">
					<h1 className="text-5 font-bold text-gray-12 mb-2">
						{t("notExist")}
					</h1>
					{canCreate ? (
						<button
							type="button"
							className="mt-4 bg-emerald-9 text-white font-semibold px-4 py-2 rounded-lg"
							onClick={async () => {
								setBusy(true);
								const res = await fetch(
									`/api/social/${encodeURIComponent(socialId)}`,
									{
										method: "PUT",
									},
								);
								setBusy(false);
								if (!res.ok) {
									const body = (await res.json().catch(() => null)) as {
										error?: string;
									} | null;
									setError(body?.error || t("createFailed"));
									return;
								}
								await reload().catch((err) => setError(String(err)));
							}}
						>
							{busy ? t("creating") : t("createPlan")}
						</button>
					) : (
						<p className="text-2 text-gray-11">
							{t("askForLink")}
						</p>
					)}
					{error ? <p className="text-2 text-red-11 mt-3">{error}</p> : null}
				</div>
			</div>
		);
	}

	const data = board.data;
	const channel = data.channels.find((c) => c.id === channelId) ?? null;
	const brand = mergeChannelBrand(data.brandKit, channel?.brandKit);
	const clips = filterClips(data.clips, {
		sourceId: sourceFilter || null,
		minSec: 0,
		maxSec,
	});
	const calendarClip =
		data.clips.find((clip) => clip.id === calendarClipId) ?? null;
	const calendarSource = calendarClip
		? data.sources.find((source) => source.id === calendarClip.sourceId)
		: null;

	return (
		<div data-social-root className="min-h-screen bg-gray-2 text-gray-12">
			<div className="max-w-6xl mx-auto px-4 py-6 lg:py-8">
				<PlanIntro
					title={board.title}
					socialId={socialId}
					editor={board.editor}
					canEditLink={canEditLink}
					brandName={data.brandKit.brandName || ""}
					logoUrl={data.brandKit.logo?.url || ""}
					letter={data.letter}
					busy={busy}
					onRename={(title) => {
						setBoard({ ...board, title });
					}}
					onRenameCommit={(title) => patch({ op: "rename", title })}
					onSetLink={(title, slug) => savePlanLink(socialId, title, slug)}
					onPatch={patch}
				/>
				<div className="flex flex-col lg:flex-row lg:items-start gap-6 lg:gap-8">
					<aside className="w-full lg:w-64 lg:shrink-0 lg:sticky lg:top-8">
						<p className="text-11px font-semibold uppercase tracking-widest text-gray-10 mb-3">
							{t("destinations")}
						</p>
						<div className="flex lg:flex-col gap-2 overflow-x-auto lg:overflow-visible pb-1">
							<button
								type="button"
								className={tabClass(!channelId)}
								onClick={() => setChannelId(null)}
							>
								{t("all")}
							</button>
							{data.channels.map((item) => (
								<button
									key={item.id}
									type="button"
									className={tabClass(channelId === item.id)}
									onClick={() => setChannelId(item.id)}
								>
									{item.displayName}
									<span
										className={`block text-10px ${channelId === item.id ? "text-gray-6" : "text-gray-10"}`}
									>
										{item.connectionId
											? item.platform
											: t("notConnected", { platform: item.platform })}
									</span>
								</button>
							))}
						</div>
						{data.salesMessaging ? (
							<ServicePitches
								billingLabel={
									data.showNextBillingDate && data.nextBillingDate
										? formatBillingDate(data.nextBillingDate)
										: null
								}
							/>
						) : null}
					</aside>

					<main className="flex-1 min-w-0">
						{board.editor ? (
							<EditorBar
								busy={busy}
								sales={data.salesMessaging}
								billingDate={data.nextBillingDate}
								showBillingDate={data.showNextBillingDate}
								sources={data.sources}
								onPatch={patch}
								onReload={reload}
								socialId={socialId}
							/>
						) : null}

						{error ? (
							<p className="text-2 text-red-11 mb-3">{error}</p>
						) : null}

						<PlanBrief data={data} busy={busy} onPatch={patch} />

						{canImport ? (
							<PipelineImport socialId={socialId} busy={busy} />
						) : null}

						{channel ? (
							<DestinationBrief
								channel={channel}
								planCallToAction={data.callToAction}
								brandName={brand.brandName || ""}
								busy={busy}
								onPatch={patch}
							/>
						) : (
							<p className="mb-6 text-2 text-gray-11">
								{t("chooseDestination")}
							</p>
						)}

						<ContentLinks
							links={data.contentLinks}
							busy={busy}
							canManage={canManageLinks}
							onPatch={patch}
						/>

						<div className="flex flex-wrap gap-4 items-start mb-5 text-2">
							<label className="flex flex-col gap-1">
								<span className="text-11px font-semibold uppercase tracking-widest text-gray-10">
									{t("source")}
								</span>
								<select
									value={sourceFilter}
									onChange={(e) => setSourceFilter(e.target.value)}
									className="border border-gray-6 rounded-xl px-3 py-2 bg-gray-1"
								>
									<option value="">{t("allVideos")}</option>
									{data.sources.map((s) => (
										<option key={s.id} value={s.id}>
											{s.name}
										</option>
									))}
								</select>
							</label>
							<TranscriptSearch
								socialId={socialId}
								sources={
									sourceFilter
										? data.sources.filter(
												(source) => source.id === sourceFilter,
											)
										: data.sources
								}
								clips={data.clips}
								onOpenClip={(clipId) => {
									setOpenId(null);
									setCalendarClipId(clipId);
								}}
							/>
							<label className="flex flex-col gap-1">
								<span className="text-11px font-semibold uppercase tracking-widest text-gray-10">
									{t("clipLengthUpTo", { sec: maxSec })}
								</span>
								<input
									type="range"
									min={5}
									max={600}
									value={maxSec}
									onChange={(e) => setMaxSec(Number(e.target.value))}
								/>
							</label>
						</div>

						<div className="grid grid-cols-1 md:grid-cols-2 gap-4">
							{clips.map((clip) => (
								<ClipCard
									key={clip.id}
									clip={clip}
									socialId={socialId}
									channelId={channelId}
									sourceName={
										data.sources.find((s) => s.id === clip.sourceId)?.name ||
										t("video")
									}
									sourceUrl={
										data.sources.find((s) => s.id === clip.sourceId)?.url || ""
									}
									open={openId === clip.id && !calendarClipId}
									editor={board.editor}
									videos={finishedByClip[clip.id] ?? []}
									busy={busy}
									onOpen={() => setOpenId(openId === clip.id ? null : clip.id)}
									onPatch={patch}
								/>
							))}
						</div>
						{clips.length === 0 ? (
							<p className="text-2 text-gray-11 mt-6">
								{t("noClips")}
							</p>
						) : null}

						<Calendar
							clips={data.clips}
							channelId={channelId}
							onOpen={(clipId) => {
								setOpenId(null);
								setCalendarClipId(clipId);
							}}
						/>
					</main>
				</div>
				{calendarClip ? (
					<ClipModal
						clip={calendarClip}
						socialId={socialId}
						channelId={channelId}
						sourceName={calendarSource?.name || t("video")}
						sourceUrl={calendarSource?.url || ""}
						editor={board.editor}
						videos={finishedByClip[calendarClip.id] ?? []}
						busy={busy}
						onClose={() => setCalendarClipId(null)}
						onPatch={patch}
					/>
				) : null}
			</div>
		</div>
	);
}

function ContentLinks({
	links,
	busy,
	canManage,
	onPatch,
}: {
	links: SocialBoardData["contentLinks"];
	busy: boolean;
	canManage: boolean;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [open, setOpen] = useState(false);
	const [url, setUrl] = useState("");
	const [label, setLabel] = useState("");
	const [renamingId, setRenamingId] = useState<string | null>(null);
	const [renameValue, setRenameValue] = useState("");
	const pendingUrl = useRef<string | null>(null);
	const visible = links.filter((link) => !link.hidden);
	const removed = canManage ? links.filter((link) => link.hidden) : [];
	const count = visible.length;
	useEffect(() => {
		const waiting = pendingUrl.current;
		if (!waiting || !links.some((link) => link.url === waiting)) return;
		pendingUrl.current = null;
		setUrl("");
		setLabel("");
	}, [links]);
	return (
		<section className="mb-5 rounded-2xl border border-gray-6/80 bg-gray-1 shadow-sm">
			<button
				type="button"
				aria-expanded={open}
				onClick={() => setOpen((value) => !value)}
				className="w-full flex items-center justify-between gap-3 px-5 py-4 text-left"
			>
				<span>
					<span className="block text-11px font-semibold uppercase tracking-widest text-gray-10">
						{t("linksToContent")}
					</span>
					<span className="block text-2 font-semibold text-gray-12 mt-0.5">
						{count === 0 ? t("addLinks") : t("linkCount", { count })}
						{removed.length > 0
							? t("removedCount", { count: removed.length })
							: ""}
					</span>
				</span>
				<span className="text-gray-10 text-2" aria-hidden>
					{open ? t("hide") : t("show")}
				</span>
			</button>
			{open ? (
				<div className="px-5 pb-5 space-y-3">
					{visible.length > 0 || removed.length > 0 ? (
						<ul className="space-y-2">
							{visible.map((link) => (
								<li
									key={link.id}
									className="flex items-start justify-between gap-3 text-2"
								>
									{renamingId === link.id ? (
										<form
											className="min-w-0 flex-1 flex gap-2"
											onSubmit={(event) => {
												event.preventDefault();
												void onPatch({
													op: "renameContentLink",
													id: link.id,
													label: renameValue.trim(),
												}).then(() => setRenamingId(null));
											}}
										>
											<input
												value={renameValue}
												onChange={(event) => setRenameValue(event.target.value)}
												placeholder={t("name")}
												aria-label={t("nameFor", { url: link.url })}
												className="min-w-0 flex-1 rounded-lg border border-gray-6 px-2 py-1 text-2"
											/>
											<button
												type="submit"
												disabled={busy}
												className="shrink-0 text-1 font-semibold text-gray-12 disabled:opacity-40"
											>
												{t("save")}
											</button>
										</form>
									) : (
										<a
											href={link.url}
											target="_blank"
											rel="noopener noreferrer"
											className="min-w-0 text-emerald-12 underline break-all"
										>
											{link.label || link.url}
										</a>
									)}
									<div className="shrink-0 flex items-center gap-2">
										{renamingId === link.id ? (
											<button
												type="button"
												className="text-1 text-gray-11 hover:text-gray-12"
												onClick={() => setRenamingId(null)}
											>
												{t("cancel")}
											</button>
										) : (
											<button
												type="button"
												disabled={busy}
												className="text-1 text-gray-11 hover:text-gray-12 disabled:opacity-40"
												onClick={() => {
													setRenamingId(link.id);
													setRenameValue(link.label);
												}}
											>
												{link.label ? t("rename") : t("name")}
											</button>
										)}
										<button
											type="button"
											disabled={busy}
											className="text-1 text-gray-11 hover:text-gray-12 disabled:opacity-40"
											onClick={() =>
												void onPatch({ op: "removeContentLink", id: link.id })
											}
										>
											{t("remove")}
										</button>
									</div>
								</li>
							))}
							{removed.map((link) => (
								<li
									key={link.id}
									className="flex items-start justify-between gap-3 text-2"
								>
									<span className="min-w-0 text-gray-10 line-through break-all">
										{link.label || link.url}
									</span>
									<button
										type="button"
										disabled={busy}
										className="shrink-0 text-1 text-red-11 hover:text-red-12 disabled:opacity-40"
										onClick={() =>
											void onPatch({ op: "removeContentLink", id: link.id })
										}
									>
										{t("delete")}
									</button>
								</li>
							))}
						</ul>
					) : (
						<p className="text-2 text-gray-11">
							{t("pasteLinks")}
						</p>
					)}
					<form
						className="flex flex-col sm:flex-row gap-2"
						onSubmit={(event) => {
							event.preventDefault();
							const next = url.trim();
							if (!next) return;
							pendingUrl.current = next;
							void onPatch({
								op: "addContentLink",
								url: next,
								label: label.trim(),
							});
						}}
					>
						<input
							value={label}
							onChange={(event) => setLabel(event.target.value)}
							placeholder={t("nameOptional")}
							className="rounded-xl border border-gray-6 px-3 py-2 text-2 sm:w-40"
						/>
						<input
							value={url}
							onChange={(event) => setUrl(event.target.value)}
							placeholder="https://"
							inputMode="url"
							aria-label={t("linkToContent")}
							className="flex-1 rounded-xl border border-gray-6 px-3 py-2 text-2"
						/>
						<button
							type="submit"
							disabled={busy || !url.trim()}
							className="bg-gray-12 text-gray-1 text-2 font-semibold px-4 py-2 rounded-xl disabled:opacity-40"
						>
							{t("addLink")}
						</button>
					</form>
				</div>
			) : null}
		</section>
	);
}

function TranscriptSearch({
	socialId,
	sources,
	clips,
	onOpenClip,
}: {
	socialId: string;
	sources: SocialBoardData["sources"];
	clips: SocialClip[];
	onOpenClip: (clipId: string) => void;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [query, setQuery] = useState("");
	const [wordsBySource, setWordsBySource] = useState<
		Record<string, TranscriptWord[]>
	>({});
	const [loaded, setLoaded] = useState<Record<string, boolean>>({});
	const [searching, setSearching] = useState(false);
	const loadedRef = useRef<Record<string, boolean>>({});

	useEffect(() => {
		const needle = query.trim();
		if (needle.length < 2 || sources.length === 0) return;
		const missing = sources.filter((source) => !loadedRef.current[source.id]);
		if (missing.length === 0) return;
		let cancelled = false;
		const remember = (
			rows: ReadonlyArray<readonly [string, TranscriptWord[]]>,
		) => {
			for (const [id] of rows) loadedRef.current[id] = true;
			setWordsBySource((prev) => {
				const next = { ...prev };
				for (const [id, words] of rows) next[id] = words;
				return next;
			});
			setLoaded((prev) => {
				const next = { ...prev };
				for (const [id] of rows) next[id] = true;
				return next;
			});
		};
		setSearching(true);
		void Promise.all(
			missing.map(async (source) => {
				const res = await fetch(
					`/api/social/${encodeURIComponent(socialId)}?sourceId=${encodeURIComponent(source.id)}`,
				);
				const body = (await res.json().catch(() => null)) as {
					words?: unknown;
				} | null;
				return [source.id, transcriptWords(body?.words)] as const;
			}),
		)
			.then((rows) => {
				if (cancelled) return;
				remember(rows);
			})
			.catch(() => {
				if (cancelled) return;
				remember(missing.map((source) => [source.id, []] as const));
			})
			.finally(() => {
				if (!cancelled) setSearching(false);
			});
		return () => {
			cancelled = true;
		};
	}, [query, socialId, sources]);

	const needle = query.trim();
	const results =
		needle.length < 2
			? []
			: sources.flatMap((source) => {
					const words = wordsBySource[source.id] ?? [];
					return searchTranscriptWords(words, needle).map((hit) => ({
						source,
						hit,
						clips: clipsCoveringTime(clips, source.id, hit.start, hit.end),
					}));
				});
	const waiting = sources.some((source) => !loaded[source.id]);

	return (
		<div className="flex flex-col gap-1 flex-1 min-w-[16rem]">
			<label className="flex flex-col gap-1">
				<span className="text-11px font-semibold uppercase tracking-widest text-gray-10">
					{t("searchTranscript")}
				</span>
				<input
					value={query}
					onChange={(e) => setQuery(e.target.value)}
					placeholder={t("searchPlaceholder")}
					className="border border-gray-6 rounded-xl px-3 py-2 bg-gray-1"
				/>
			</label>
			{needle.length >= 2 ? (
				<div className="mt-2 rounded-xl border border-gray-6 bg-gray-1 p-3 space-y-2">
					{searching || waiting ? (
						<p className="text-1 text-gray-11">{t("searching")}</p>
					) : null}
					{!searching && !waiting && results.length === 0 ? (
						<p className="text-1 text-gray-11">
							{sources.every(
								(source) => (wordsBySource[source.id] ?? []).length === 0,
							)
								? t("noTranscript")
								: t("noMatches")}
						</p>
					) : null}
					{results.map((result) => (
						<div
							key={`${result.source.id}-${result.hit.start}-${result.hit.text}`}
							className="text-2"
						>
							<p className="text-gray-12">
								<span className="font-semibold tabular-nums">
									{formatStamp(result.hit.start)}
								</span>
								<span className="text-gray-10">
									{" "}
									– {formatStamp(result.hit.end)}
								</span>
								<span className="text-gray-11"> · {result.source.name}</span>
							</p>
							<p className="text-gray-11">{result.hit.text}</p>
							{result.clips.length > 0 ? (
								<div className="flex flex-wrap gap-2 mt-1">
									{result.clips.map((clip) => (
										<button
											key={clip.id}
											type="button"
											className="text-1 font-semibold text-emerald-12 underline"
											onClick={() => onOpenClip(clip.id)}
										>
											{clip.title} · {clipRangeLabel(clip)}
										</button>
									))}
								</div>
							) : (
								<p className="text-1 text-gray-10">
									{t("notInClip")}
								</p>
							)}
						</div>
					))}
				</div>
			) : null}
		</div>
	);
}

function transcriptWords(raw: unknown): TranscriptWord[] {
	if (!Array.isArray(raw)) return [];
	const words: TranscriptWord[] = [];
	for (const item of raw) {
		if (!item || typeof item !== "object") continue;
		const row = item as Record<string, unknown>;
		const text =
			typeof row.text === "string"
				? row.text
				: typeof row.word === "string"
					? row.word
					: "";
		const start = Number(row.start);
		const end = Number(row.end);
		if (!text.trim() || !Number.isFinite(start) || !Number.isFinite(end))
			continue;
		words.push({ text, start, end });
	}
	return words;
}

function clipRangeLabel(clip: SocialClip): string {
	return clipParts(clip)
		.map((part) => `${formatStamp(part.startSec)}–${formatStamp(part.endSec)}`)
		.join(", ");
}

function formatStamp(sec: number): string {
	const whole = Math.max(0, Math.floor(sec));
	const minutes = Math.floor(whole / 60);
	const seconds = whole % 60;
	return `${minutes}:${String(seconds).padStart(2, "0")}`;
}

function ServicePitches({ billingLabel }: { billingLabel: string | null }) {
	const t = useTranslations("publicPages.socialClient");
	const locale = useLocale();
	const [postsPerDay, setPostsPerDay] = useState(1);
	const [pages, setPages] = useState(5);
	const [viewsPerVideo, setViewsPerVideo] = useState(DEFAULT_VIEWS_PER_VIDEO);
	const reach = estimateReach({ postsPerDay, pages, viewsPerVideo });
	const team = UPGRADE_TIERS.find((tier) => tier.productId === TEAM_PRODUCT_ID);
	const individual = UPGRADE_TIERS.find((tier) => tier.productId === STARTER_PRODUCT_ID);
	return (
		<div className="mt-6 lg:mt-8">
			{/* No heading over nothing: no plan is on sale since 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS). */}
			{team || individual ? (
				<p className="text-11px font-semibold uppercase tracking-widest text-gray-10 mb-3">
					{t("plans")}
				</p>
			) : null}
			{team ? (
				<div className="rounded-xl border-2 border-gray-12 bg-gray-1 p-3 mb-2">
					<p className="text-10px font-semibold uppercase tracking-widest text-emerald-11">
						{t("recommended")}
					</p>
					<p className="text-4 font-semibold tracking-tight mt-1">
						{team.priceLabel}
					</p>
					<p className="text-2 text-gray-11 mt-1">
						{t("teamPitch")}
					</p>
					<a
						href={upgradePlanHref(team.productId)}
						target="_blank"
						rel="noopener noreferrer"
						className="inline-block mt-2 text-1 font-semibold text-emerald-12 underline"
					>
						{t("openTeamPlan")}
					</a>
				</div>
			) : null}
			{individual ? (
				<p className="text-1 text-gray-11 mb-4">
					{t("individualPitch", { price: individual.priceLabel })}{" "}
					<a
						href={upgradePlanHref(individual.productId)}
						target="_blank"
						rel="noopener noreferrer"
						className="font-semibold text-emerald-12 underline"
					>
						{t("openIndividualPlan")}
					</a>
				</p>
			) : null}
			<div className="rounded-xl border border-gray-6 bg-gray-1 p-3 space-y-2 mt-2">
				<p className="text-11px font-semibold uppercase tracking-widest text-gray-10">
					{t("viewEstimate")}
				</p>
				<ReachField
					label={t("postsPerDay")}
					value={postsPerDay}
					onChange={setPostsPerDay}
				/>
				<ReachField label={t("pages")} value={pages} onChange={setPages} />
				<ReachField
					label={t("avgViews")}
					value={viewsPerVideo}
					onChange={setViewsPerVideo}
				/>
				<p className="text-2 font-semibold pt-1">
					{t("viewsPerDay", { views: reach.perDay.toLocaleString(locale) })}
				</p>
				<p className="text-1 text-gray-11">
					{t("viewsPerMonth", { views: reach.perMonth.toLocaleString(locale) })}
				</p>
				<p className="text-1 text-gray-11">
					{t("estimateNote")}
				</p>
			</div>
			{billingLabel ? (
				<div className="rounded-xl border border-gray-6 bg-gray-1 p-3 mt-2">
					<p className="text-11px font-semibold uppercase tracking-widest text-gray-10">
						{t("nextBilling")}
					</p>
					<p className="text-2 font-semibold mt-1">{billingLabel}</p>
					<p className="text-1 text-gray-11 mt-1">
						{t("billingMoves")}
					</p>
				</div>
			) : null}
		</div>
	);
}

function PipelineImport({
	socialId,
	busy,
}: {
	socialId: string;
	busy: boolean;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [note, setNote] = useState<string | null>(null);
	const [pending, setPending] = useState(false);
	return (
		<section className="mb-8 rounded-2xl border border-gray-6/80 bg-gray-1 shadow-sm p-5 sm:p-6">
			<p className="text-11px font-semibold uppercase tracking-widest text-gray-10">
				{t("pipeline")}
			</p>
			<h2 className="text-5 font-semibold tracking-tight mb-2">
				{t("addToAccountTitle")}
			</h2>
			<p className="text-2 text-gray-11 mb-3">
				{t("addToAccountBody")}
			</p>
			<button
				type="button"
				disabled={busy || pending}
				className="bg-gray-12 text-gray-1 text-2 font-semibold px-4 py-2 rounded-xl disabled:opacity-40"
				onClick={() => {
					setPending(true);
					setNote(null);
					void fetch(`/api/social/${encodeURIComponent(socialId)}`, {
						method: "PATCH",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ op: "importToPipeline" }),
					})
						.then(async (res) => {
							const body = (await res.json().catch(() => null)) as {
								error?: string;
								pipelineId?: string;
								updatedPipeline?: boolean;
							} | null;
							if (!res.ok) {
								setNote(body?.error || t("addFailed"));
								return;
							}
							setNote(
								body?.updatedPipeline
									? t("updatedPipeline")
									: t("addedToPipelines"),
							);
						})
						.catch(() => setNote(t("addFailed")))
						.finally(() => setPending(false));
				}}
			>
				{t("addToMyPipelines")}
			</button>
			{note ? <p className="mt-2 text-2 text-gray-11">{note}</p> : null}
		</section>
	);
}

function ReachField({
	label,
	value,
	onChange,
}: {
	label: string;
	value: number;
	onChange: (value: number) => void;
}) {
	return (
		<label className="flex items-center justify-between gap-2 text-1 text-gray-11">
			<span>{label}</span>
			<input
				type="number"
				min={0}
				value={value}
				onChange={(event) => onChange(numberOrZero(event.target.value))}
				className="w-20 border border-gray-6 rounded-lg px-2 py-1 text-right bg-gray-1"
			/>
		</label>
	);
}

function numberOrZero(raw: string): number {
	const value = Number(raw);
	return Number.isFinite(value) ? Math.max(0, value) : 0;
}

function tabClass(active: boolean): string {
	return `shrink-0 lg:w-full text-left px-3 py-2 rounded-xl text-2 whitespace-nowrap lg:whitespace-normal ${
		active
			? "bg-gray-12 text-gray-1 shadow-sm"
			: "bg-gray-1 border border-gray-6/80 text-gray-12"
	}`;
}

function AssetApproval({
	label,
	status,
	onSet,
}: {
	label: string;
	status: string;
	onSet: (status: "approved" | "rejected") => void;
}) {
	const t = useTranslations("publicPages.socialClient");
	const statusLabel = t.has(`approval.${status}` as never)
		? t(`approval.${status}` as never)
		: status;
	return (
		<div>
			<p>
				{label}: {statusLabel}
			</p>
			<div className="flex gap-2 mt-1">
				<button
					type="button"
					className="underline"
					onClick={() => onSet("approved")}
				>
					{t("approve")}
				</button>
				<button
					type="button"
					className="underline"
					onClick={() => onSet("rejected")}
				>
					{t("reject")}
				</button>
			</div>
		</div>
	);
}

function slugifyPlan(raw: string): string {
	return raw
		.toLowerCase()
		.trim()
		.replace(/[^a-z0-9-]/g, "-")
		.replace(/-+/g, "-")
		.replace(/^-|-$/g, "");
}

async function savePlanLink(
	socialId: string,
	title: string,
	slug: string,
): Promise<void> {
	const res = await fetch(`/api/social/${encodeURIComponent(socialId)}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ op: "setLink", title, slug }),
	});
	const body = (await res.json().catch(() => null)) as {
		error?: string;
		slug?: string;
	} | null;
	if (!res.ok) throw new Error(body?.error || "");
	if (body?.slug && body.slug !== socialId) {
		window.location.assign(`/social/${body.slug}`);
	} else {
		window.location.reload();
	}
}

function PlanIntro({
	title,
	socialId,
	editor,
	canEditLink,
	brandName,
	logoUrl,
	letter,
	busy,
	onRename,
	onRenameCommit,
	onSetLink,
	onPatch,
}: {
	title: string;
	socialId: string;
	editor: boolean;
	canEditLink: boolean;
	brandName: string;
	logoUrl: string;
	letter: string;
	busy: boolean;
	onRename: (title: string) => void;
	onRenameCommit: (title: string) => void;
	onSetLink: (title: string, slug: string) => Promise<void>;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [name, setName] = useState(brandName);
	const [logo, setLogo] = useState(logoUrl);
	const [note, setNote] = useState(letter);
	const [planName, setPlanName] = useState(title);
	const [planSlug, setPlanSlug] = useState(socialId);
	const [linkNote, setLinkNote] = useState<string | null>(null);
	const [logoFailed, setLogoFailed] = useState(false);
	useEffect(() => {
		setName(brandName);
		setLogo(logoUrl);
		setNote(letter);
		setLogoFailed(false);
	}, [brandName, logoUrl, letter]);
	const heading = brandName.trim() || title.trim() || t("socialPlan");
	const logoSrc =
		logoUrl.startsWith("http://") ||
		logoUrl.startsWith("https://") ||
		logoUrl.startsWith("/")
			? logoUrl
			: "";
	const showLogo = Boolean(logoSrc) && !logoFailed;
	return (
		<section className="mb-8">
			<div className="mb-4">
				<div className="min-w-0 flex-1">
					<p className="text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1">
						{t("socialPlan")}
					</p>
					{showLogo ? (
						// biome-ignore lint/a11y/noNoninteractiveElementInteractions: onError swaps in the text heading when the logo fails to load; not a user interaction
						<img
							src={logoSrc}
							alt={heading}
							className="mt-1 max-h-16 w-auto max-w-full object-contain object-left"
							onError={() => setLogoFailed(true)}
						/>
					) : (
						<h1 className="text-6 sm:text-7 font-semibold tracking-tight">
							{heading}
						</h1>
					)}
					{editor ? (
						<input
							className="mt-2 text-2 bg-transparent border-b border-transparent focus:border-gray-7 outline-none w-full"
							value={title}
							placeholder={t("planTitle")}
							onChange={(event) => onRename(event.target.value)}
							onBlur={() => onRenameCommit(title)}
						/>
					) : title && title !== heading ? (
						<p className="text-2 text-gray-11 mt-1">{title}</p>
					) : null}
					{canEditLink ? (
						<form
							className="mt-3 space-y-2"
							onSubmit={(event) => {
								event.preventDefault();
								const slug = slugifyPlan(planSlug);
								setLinkNote(null);
								void onSetLink(
									editor ? title : planName.trim() || title,
									slug,
								).catch((err) =>
									setLinkNote(
										err instanceof Error && err.message
											? err.message
											: t("saveLinkFailed"),
									),
								);
							}}
						>
							{editor ? null : (
								<input
									value={planName}
									onChange={(event) => setPlanName(event.target.value)}
									placeholder={t("planName")}
									className="w-full text-2 border border-gray-6 rounded-lg px-3 py-2"
								/>
							)}
							<div className="flex items-stretch rounded-lg border border-gray-6 overflow-hidden">
								<span className="flex items-center bg-gray-3 text-gray-11 text-2 px-3 border-r border-gray-6">
									/social/
								</span>
								<input
									value={planSlug}
									onChange={(event) => setPlanSlug(event.target.value)}
									aria-label={t("planLink")}
									className="flex-1 px-3 py-2 text-2 outline-none"
								/>
							</div>
							<p className="text-1 text-gray-11">
								{t("planLinkHelp")}
							</p>
							{linkNote ? (
								<p className="text-2 text-red-11">{linkNote}</p>
							) : null}
							<button
								type="submit"
								disabled={busy}
								className="text-2 font-semibold px-3 py-2 rounded-lg border border-gray-6 disabled:opacity-40"
							>
								{t("saveNameAndLink")}
							</button>
						</form>
					) : null}
				</div>
			</div>
			{letter ? (
				<p className="whitespace-pre-wrap text-3 text-gray-12 leading-relaxed mb-4 max-w-2xl">
					{letter}
				</p>
			) : null}
			{editor ? (
			<div className="rounded-2xl border border-gray-6/80 bg-gray-1 shadow-sm p-5 sm:p-6">
				<p className="text-11px font-semibold uppercase tracking-widest text-gray-10">
					{t("introduction")}
				</p>
				<h2 className="text-5 font-semibold tracking-tight mb-4">
					{t("brandAndLetter")}
				</h2>
				<div className="grid sm:grid-cols-2 gap-4">
					<label className="block">
						<span className="block text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1.5">
							{t("brandName")}
						</span>
						<input
							value={name}
							onChange={(event) => setName(event.target.value)}
							placeholder={t("brandName")}
							className="w-full rounded-xl border border-gray-6 px-3 py-2 text-2"
						/>
					</label>
					<label className="block">
						<span className="block text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1.5">
							{t("logoUrl")}
						</span>
						<input
							value={logo}
							onChange={(event) => setLogo(event.target.value)}
							placeholder="https://"
							className="w-full rounded-xl border border-gray-6 px-3 py-2 text-2"
						/>
					</label>
					<label className="sm:col-span-2 block">
						<span className="block text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1.5">
							{t("letter")}
						</span>
						<textarea
							value={note}
							onChange={(event) => setNote(event.target.value)}
							rows={5}
							placeholder={t("letterPlaceholder")}
							className="w-full rounded-xl border border-gray-6 px-3 py-2 text-2"
						/>
					</label>
				</div>
				<button
					type="button"
					disabled={busy}
					className="mt-4 bg-gray-12 text-gray-1 text-2 font-semibold px-4 py-2 rounded-xl disabled:opacity-40"
					onClick={() =>
						onPatch({
							op: "setPitch",
							brandName: name,
							logoUrl: logo,
							letter: note,
						})
					}
				>
					{t("saveIntroduction")}
				</button>
			</div>
			) : null}
		</section>
	);
}

function PlanBrief({
	data,
	busy,
	onPatch,
}: {
	data: SocialBoardData;
	busy: boolean;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [sendLink, setSendLink] = useState(data.sendLink);
	const [audience, setAudience] = useState(data.audience);
	const [callToAction, setCallToAction] = useState(data.callToAction);
	useEffect(() => {
		setSendLink(data.sendLink);
		setAudience(data.audience);
		setCallToAction(data.callToAction);
	}, [data.sendLink, data.audience, data.callToAction]);
	const link =
		sendLink.startsWith("http://") || sendLink.startsWith("https://")
			? sendLink
			: "";
	return (
		<section className="mb-8 rounded-2xl border border-gray-6/80 bg-gray-1 shadow-sm p-5 sm:p-6">
			<p className="text-11px font-semibold uppercase tracking-widest text-gray-10">
				{t("plan")}
			</p>
			<h2 className="text-5 font-semibold tracking-tight mb-4">
				{t("planBriefTitle")}
			</h2>
			<div className="grid sm:grid-cols-2 gap-4">
				<label className="sm:col-span-2 block">
					<span className="block text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1.5">
						{t("sendLink")}
					</span>
					<input
						value={sendLink}
						onChange={(e) => setSendLink(e.target.value)}
						placeholder="https://"
						className="w-full rounded-xl border border-gray-6 px-3 py-2 text-2"
					/>
					{link ? (
						<a
							href={link}
							target="_blank"
							rel="noopener noreferrer"
							className="inline-block mt-1 text-1 text-emerald-11 underline"
						>
							{link}
						</a>
					) : null}
				</label>
				<label className="sm:col-span-2 block">
					<span className="block text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1.5">
						{t("audience")}
					</span>
					<textarea
						value={audience}
						onChange={(e) => setAudience(e.target.value)}
						rows={2}
						placeholder={t("audiencePlaceholder")}
						className="w-full rounded-xl border border-gray-6 px-3 py-2 text-2"
					/>
				</label>
				<label className="sm:col-span-2 block">
					<span className="block text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1.5">
						{t("callToAction")}
					</span>
					<input
						value={callToAction}
						onChange={(e) => setCallToAction(e.target.value)}
						placeholder={t("callToActionPlaceholder")}
						className="w-full rounded-xl border border-gray-6 px-3 py-2 text-2"
					/>
				</label>
			</div>
			<button
				type="button"
				disabled={busy}
				className="mt-4 bg-gray-12 text-gray-1 text-2 font-semibold px-4 py-2 rounded-xl disabled:opacity-40"
				onClick={() =>
					onPatch({ op: "setPlanBrief", sendLink, audience, callToAction })
				}
			>
				{t("savePlan")}
			</button>
		</section>
	);
}

function DestinationBrief({
	channel,
	planCallToAction,
	brandName,
	busy,
	onPatch,
}: {
	channel: SocialChannel;
	planCallToAction: string;
	brandName: string;
	busy: boolean;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [goal, setGoal] = useState(channel.goal);
	const [followers, setFollowers] = useState(channel.followers);
	const [callToAction, setCallToAction] = useState(channel.callToAction);
	const [author, setAuthor] = useState("");
	const [comment, setComment] = useState("");

	useEffect(() => {
		setGoal(channel.goal);
		setFollowers(channel.followers);
		setCallToAction(channel.callToAction);
	}, [channel]);
	const effective = resolveCallToAction(
		{ callToAction: planCallToAction },
		channel,
	);

	return (
		<section className="mb-8 rounded-2xl border border-gray-6/80 bg-gray-1 shadow-sm p-5 sm:p-6">
			<div className="flex flex-wrap items-baseline justify-between gap-2 mb-5">
				<div>
					<p className="text-11px font-semibold uppercase tracking-widest text-gray-10">
						{t("destination")}
					</p>
					<h2 className="text-5 font-semibold tracking-tight">
						{channel.displayName}
					</h2>
				</div>
				<p className="text-1 text-gray-11">
					{brandName ? `${brandName} · ` : ""}
					{channel.platform}
					{channel.connectionId ? "" : t("notConnectedSuffix")}
				</p>
			</div>
			<div className="grid sm:grid-cols-2 gap-4">
				<label className="sm:col-span-2 block">
					<span className="block text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1.5">
						{t("goal")}
					</span>
					<textarea
						value={goal}
						onChange={(e) => setGoal(e.target.value)}
						rows={3}
						placeholder={t("goalPlaceholder")}
						className="w-full rounded-xl border border-gray-6 px-3 py-2 text-2"
					/>
				</label>
				<label className="block">
					<span className="block text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1.5">
						{t("followers")}
					</span>
					<input
						value={followers}
						onChange={(e) => setFollowers(e.target.value)}
						placeholder="12,800"
						className="w-full rounded-xl border border-gray-6 px-3 py-2 text-2"
					/>
				</label>
				<label className="sm:col-span-2 block">
					<span className="block text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1.5">
						{t("callToActionFor", { platform: channel.platform })}
					</span>
					<input
						value={callToAction}
						onChange={(e) => setCallToAction(e.target.value)}
						placeholder={planCallToAction || t("usesPlanCta")}
						className="w-full rounded-xl border border-gray-6 px-3 py-2 text-2"
					/>
					<p className="mt-1 text-1 text-gray-11">
						{callToAction.trim()
							? t("replacesPlanCta")
							: effective
								? t("usesPlanCtaValue", { cta: effective })
								: t("blankUsesPlanCta")}
					</p>
				</label>
			</div>
			<button
				type="button"
				disabled={busy}
				className="mt-4 bg-gray-12 text-gray-1 text-2 font-semibold px-4 py-2 rounded-xl disabled:opacity-40"
				onClick={() =>
					onPatch({
						op: "setDestination",
						channelId: channel.id,
						goal,
						followers,
						callToAction,
					})
				}
			>
				{t("saveDestination")}
			</button>
			{(channel.intro || channel.outro || channel.transition) && (
				<div className="mt-5 pt-4 border-t border-gray-5 text-2 text-gray-11 flex flex-wrap gap-6">
					{channel.intro ? (
						<AssetApproval
							label={t("intro")}
							status={channel.intro.status}
							onSet={(status) =>
								onPatch({
									op: "setIntroStatus",
									channelId: channel.id,
									status,
								})
							}
						/>
					) : null}
					{channel.outro ? (
						<AssetApproval
							label={t("outro")}
							status={channel.outro.status}
							onSet={(status) =>
								onPatch({
									op: "setOutroStatus",
									channelId: channel.id,
									status,
								})
							}
						/>
					) : null}
					{channel.transition ? (
						<p>{t("transition", { value: channel.transition })}</p>
					) : null}
				</div>
			)}
			<div className="mt-6 pt-5 border-t border-gray-5">
				<h3 className="text-2 font-semibold mb-3">{t("discussion")}</h3>
				{channel.comments.length === 0 ? (
					<p className="text-2 text-gray-11 mb-3">
						{t("noNotes")}
					</p>
				) : (
					<ul className="space-y-3 mb-4">
						{channel.comments.map((item) => (
							<li key={item.id} className="text-2">
								<div className="flex items-baseline justify-between gap-3">
									<span className="font-semibold">{item.authorName}</span>
									<time className="text-11px text-gray-10">
										{new Date(item.createdAt).toLocaleString()}
									</time>
								</div>
								<p className="text-gray-12 whitespace-pre-wrap">
									{item.body}
								</p>
							</li>
						))}
					</ul>
				)}
				<form
					className="flex flex-wrap gap-2"
					onSubmit={(e) => {
						e.preventDefault();
						void onPatch({
							op: "addDestinationComment",
							channelId: channel.id,
							authorName: author,
							body: comment,
						}).then(() => setComment(""));
					}}
				>
					<input
						value={author}
						onChange={(e) => setAuthor(e.target.value)}
						placeholder={t("yourName")}
						className="border border-gray-6 rounded-xl px-3 py-2 text-2 w-36"
					/>
					<input
						value={comment}
						onChange={(e) => setComment(e.target.value)}
						placeholder={t("addToDiscussion")}
						className="border border-gray-6 rounded-xl px-3 py-2 text-2 flex-1 min-w-[12rem]"
					/>
					<button
						type="submit"
						className="text-2 font-semibold px-3 py-2 rounded-xl border border-gray-6"
					>
						{t("comment")}
					</button>
				</form>
			</div>
		</section>
	);
}

function EditorBar({
	busy,
	sales,
	billingDate,
	showBillingDate,
	sources,
	onPatch,
	onReload,
	socialId,
}: {
	busy: boolean;
	sales: boolean;
	billingDate: string | null;
	showBillingDate: boolean;
	sources: SocialBoardData["sources"];
	onPatch: (body: Record<string, unknown>) => Promise<void>;
	onReload: () => Promise<void>;
	socialId: string;
}) {
	const [name, setName] = useState("");
	const [url, setUrl] = useState("");
	const [provider, setProvider] = useState("");
	const [fileId, setFileId] = useState("");
	const [fromProvider, setFromProvider] = useState("");
	const t = useTranslations("publicPages.socialClient");
	const [fromFileId, setFromFileId] = useState("");
	const [sourceId, setSourceId] = useState(sources[0]?.id ?? "");
	const [note, setNote] = useState<string | null>(null);

	return (
		<div className="mb-4 rounded-xl border border-gray-6 bg-gray-1 p-4 space-y-3 text-2">
			<div className="flex flex-col sm:flex-row sm:flex-wrap gap-2">
				<input
					value={name}
					onChange={(e) => setName(e.target.value)}
					placeholder={t("videoName")}
					className="border border-gray-7 rounded-md px-2 py-1 w-full sm:w-auto"
				/>
				<input
					value={url}
					onChange={(e) => setUrl(e.target.value)}
					placeholder={t("videoUrl")}
					className="border border-gray-7 rounded-md px-2 py-1 w-full sm:flex-1 sm:min-w-[12rem]"
				/>
				<input
					value={provider}
					onChange={(e) => setProvider(e.target.value)}
					placeholder={t("provider")}
					className="border border-gray-7 rounded-md px-2 py-1 w-full sm:w-28"
				/>
				<input
					value={fileId}
					onChange={(e) => setFileId(e.target.value)}
					placeholder={t("fileId")}
					className="border border-gray-7 rounded-md px-2 py-1 w-full sm:w-36"
				/>
				<button
					type="button"
					disabled={busy}
					className="bg-emerald-9 text-white px-3 py-1 rounded-md"
					onClick={() =>
						onPatch({
							op: "attachVideo",
							name,
							url,
							provider: provider || null,
							fileId: fileId || null,
						})
					}
				>
					{t("addVideo")}
				</button>
			</div>
			<div className="flex flex-wrap gap-2 items-center">
				<select
					value={sourceId}
					onChange={(e) => setSourceId(e.target.value)}
					className="border border-gray-7 rounded-md px-2 py-1 bg-gray-1"
				>
					{sources.map((s) => (
						<option key={s.id} value={s.id}>
							{s.name}
						</option>
					))}
				</select>
				<input
					value={fromProvider}
					onChange={(e) => setFromProvider(e.target.value)}
					placeholder={t("existingProvider")}
					className="border border-gray-7 rounded-md px-2 py-1 w-36"
				/>
				<input
					value={fromFileId}
					onChange={(e) => setFromFileId(e.target.value)}
					placeholder={t("existingFileId")}
					className="border border-gray-7 rounded-md px-2 py-1 w-40"
				/>
				<button
					type="button"
					disabled={busy || !sourceId}
					className="border border-gray-7 px-3 py-1 rounded-md"
					onClick={() => void transcribe(socialId, sourceId, setNote, t)}
				>
					{t("transcribe")}
				</button>
				<button
					type="button"
					disabled={busy || !sourceId}
					className="border border-gray-7 px-3 py-1 rounded-md"
					onClick={() =>
						onPatch({
							op: "copyTranscript",
							sourceId,
							fromProvider,
							fromFileId,
						})
					}
				>
					{t("useExistingTranscript")}
				</button>
				<button
					type="button"
					disabled={busy || !sourceId}
					className="border border-gray-7 px-3 py-1 rounded-md"
					onClick={() =>
						void clipInBrowser(socialId, sourceId, onPatch, setNote, t)
					}
				>
					{t("clipInBrowser")}
				</button>
				<button
					type="button"
					disabled={busy || !sourceId}
					className="border border-gray-7 px-3 py-1 rounded-md"
					onClick={() =>
						void clipWithQwen(
							socialId,
							sourceId,
							sources,
							onReload,
							setNote,
							t,
						)
					}
				>
					{t("clipWithQwen")}
				</button>
				<button
					type="button"
					className="border border-gray-7 px-3 py-1 rounded-md"
					onClick={() => onPatch({ op: "setSalesMessaging", on: !sales })}
				>
					{sales ? t("hideSalesPitch") : t("showSalesPitch")}
				</button>
			</div>
			<div className="flex flex-col sm:flex-row sm:flex-wrap sm:items-center gap-2">
				<label className="text-1 text-gray-11">
					{t("nextBilling")}
					<input
						type="date"
						value={billingDate ?? ""}
						onChange={(event) =>
							onPatch({
								op: "setNextBilling",
								date: event.target.value,
								show: showBillingDate,
							})
						}
						className="ml-2 border border-gray-7 rounded-md px-2 py-1 text-2"
					/>
				</label>
				<button
					type="button"
					disabled={!billingDate}
					className="border border-gray-7 px-3 py-1 rounded-md disabled:opacity-40"
					onClick={() =>
						onPatch({
							op: "setNextBilling",
							date: billingDate,
							show: !showBillingDate,
						})
					}
				>
					{showBillingDate ? t("hideBillingDate") : t("showBillingDate")}
				</button>
				<p className="text-1 text-gray-11">
					{t("billingDateHelp")}
				</p>
			</div>
			<BrandForm busy={busy} onPatch={onPatch} />
			<ChannelForm busy={busy} onPatch={onPatch} />
			{note ? <p className="text-1 text-gray-11">{note}</p> : null}
		</div>
	);
}

function BrandForm({
	busy,
	onPatch,
}: {
	busy: boolean;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [brandName, setBrandName] = useState("");
	const [primary, setPrimary] = useState("");
	const [voiceNotes, setVoiceNotes] = useState("");
	return (
		<div className="flex flex-wrap gap-2">
			<input
				value={brandName}
				onChange={(e) => setBrandName(e.target.value)}
				placeholder={t("brandName")}
				className="border border-gray-7 rounded-md px-2 py-1"
			/>
			<input
				value={primary}
				onChange={(e) => setPrimary(e.target.value)}
				placeholder={t("primaryColor")}
				className="border border-gray-7 rounded-md px-2 py-1 w-32"
			/>
			<input
				value={voiceNotes}
				onChange={(e) => setVoiceNotes(e.target.value)}
				placeholder={t("voiceNotes")}
				className="border border-gray-7 rounded-md px-2 py-1 flex-1 min-w-[10rem]"
			/>
			<button
				type="button"
				disabled={busy}
				className="border border-gray-7 px-3 py-1 rounded-md"
				onClick={() =>
					onPatch({
						op: "setBrand",
						brandKit: {
							brandName,
							colors: primary ? { primary } : undefined,
							voiceNotes,
						},
					})
				}
			>
				{t("saveBrand")}
			</button>
		</div>
	);
}

function ChannelForm({
	busy,
	onPatch,
}: {
	busy: boolean;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [displayName, setDisplayName] = useState("");
	const [platform, setPlatform] = useState("instagram");
	const [connectionId, setConnectionId] = useState("");
	const [profileUrl, setProfileUrl] = useState("");
	const [introUrl, setIntroUrl] = useState("");
	const [outroUrl, setOutroUrl] = useState("");
	return (
		<div className="flex flex-wrap gap-2">
			<input
				value={displayName}
				onChange={(e) => setDisplayName(e.target.value)}
				placeholder={t("accountName")}
				className="border border-gray-7 rounded-md px-2 py-1"
			/>
			<input
				value={platform}
				onChange={(e) => setPlatform(e.target.value)}
				placeholder={t("platform")}
				className="border border-gray-7 rounded-md px-2 py-1 w-28"
			/>
			<input
				value={connectionId}
				onChange={(e) => setConnectionId(e.target.value)}
				placeholder={t("connectionIdOptional")}
				className="border border-gray-7 rounded-md px-2 py-1 w-52"
			/>
			<input
				value={profileUrl}
				onChange={(e) => setProfileUrl(e.target.value)}
				placeholder={t("profileUrl")}
				className="border border-gray-7 rounded-md px-2 py-1 flex-1 min-w-[10rem]"
			/>
			<input
				value={introUrl}
				onChange={(e) => setIntroUrl(e.target.value)}
				placeholder={t("introUrl")}
				className="border border-gray-7 rounded-md px-2 py-1 w-40"
			/>
			<input
				value={outroUrl}
				onChange={(e) => setOutroUrl(e.target.value)}
				placeholder={t("outroUrl")}
				className="border border-gray-7 rounded-md px-2 py-1 w-40"
			/>
			<button
				type="button"
				disabled={busy}
				className="border border-gray-7 px-3 py-1 rounded-md"
				onClick={() =>
					onPatch({
						op: "addChannel",
						displayName,
						platform,
						connectionId: connectionId || null,
						profileUrl,
						intro: introUrl
							? { label: "Intro", url: introUrl, status: "pending" }
							: null,
						outro: outroUrl
							? { label: "Outro", url: outroUrl, status: "pending" }
							: null,
					})
				}
			>
				{t("addAccount")}
			</button>
		</div>
	);
}

function pieceFromIdea(
	idea: {
		start_sec: number;
		end_sec: number;
		title?: string;
		reason?: string;
		score?: number;
		text?: string;
	},
	words: { text: string; start: number; end: number }[],
): SocialPiece {
	return {
		startSec: idea.start_sec,
		endSec: idea.end_sec,
		title: idea.title || "Clip",
		reason: idea.reason || "",
		score: idea.score || 0,
		text: idea.text || transcriptExcerpt(words, idea.start_sec, idea.end_sec),
	};
}

function pieceFromRecord(idea: Record<string, unknown>): SocialPiece {
	const startSec = Number(idea.start_sec ?? idea.startSec ?? 0);
	const endSec = Number(idea.end_sec ?? idea.endSec ?? startSec);
	return {
		startSec: Number.isFinite(startSec) ? startSec : 0,
		endSec: Number.isFinite(endSec) ? endSec : 0,
		title: typeof idea.title === "string" ? idea.title : "Clip",
		reason: typeof idea.reason === "string" ? idea.reason : "",
		score: Number(idea.score) || 0,
		text: typeof idea.text === "string" ? idea.text : "",
	};
}

function singlesFromPieces(pieces: SocialPiece[]): AssembledClip[] {
	return assembleClipPieces(pieces, []);
}

function ideaPayload(sourceId: string, idea: AssembledClip) {
	return {
		sourceId,
		startSec: idea.startSec,
		endSec: idea.endSec,
		title: idea.title,
		reason: idea.reason,
		score: idea.score,
		description: idea.reason,
		...(idea.parts.length > 1 ? { parts: idea.parts } : {}),
	};
}

function importNote(t: SocialT, clips: AssembledClip[], via?: string): string {
	const multi = clips.filter((clip) => clip.parts.length > 1).length;
	const added = via
		? t("importNoteVia", { count: clips.length, via })
		: t("importNote", { count: clips.length });
	return multi ? `${added} ${t("importMulti", { count: multi })}` : added;
}

async function assembleInBrowser(
	pieces: SocialPiece[],
): Promise<AssembledClip[] | null> {
	if (pieces.length < 2) return null;
	try {
		const { BrowserLLMEngine } = await import("@/lib/llm/engine");
		const engine = BrowserLLMEngine.getInstance();
		// The account's own key when it is chosen for writing; otherwise only a model already loaded.
		const { acquireOwnKeyLlm } = await import("@/lib/browser-ai/llm-session");
		const keyLease = await acquireOwnKeyLlm("contentWriting");
		let text: string;
		try {
			if (!keyLease && engine.status !== "ready") return null;
			text = await (keyLease ?? engine).complete(clipMontagePrompt(pieces), {
				json: true,
				maxTokens: 800,
				temperature: 0.2,
			});
		} finally {
			keyLease?.release();
		}
		const montages = parseClipMontage(text, pieces.length);
		if (!montages) return null;
		return assembleClipPieces(pieces, montages);
	} catch {
		return null;
	}
}

async function assembleWithQwen(
	socialId: string,
	pieces: SocialPiece[],
): Promise<AssembledClip[] | null> {
	if (pieces.length < 2) return null;
	const res = await fetch(`/api/social/${encodeURIComponent(socialId)}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ op: "assembleClipPieces", pieces }),
	});
	const body = (await res.json().catch(() => null)) as {
		clips?: AssembledClip[] | null;
	} | null;
	if (!res.ok || !Array.isArray(body?.clips)) return null;
	return body.clips;
}

async function clipInBrowser(
	socialId: string,
	sourceId: string,
	onPatch: (body: Record<string, unknown>) => Promise<void>,
	setNote: (note: string) => void,
	t: SocialT,
) {
	setNote(t("clippingInBrowser"));
	const res = await fetch(
		`/api/social/${encodeURIComponent(socialId)}?sourceId=${encodeURIComponent(sourceId)}`,
	);
	const body = (await res.json()) as {
		words?: { text: string; start: number; end: number }[];
	};
	const words = body.words ?? [];
	if (words.length === 0) {
		setNote(t("noTranscriptVideo"));
		return;
	}
	const { detectSegmentsLLM } = await import(
		"@/lib/clip/segment-detection-llm"
	);
	const ideas = await detectSegmentsLLM(words, {
		maxSegments: 8,
		maxDurationSec: 90,
	});
	const pieces = ideas.map((idea) => pieceFromIdea(idea, words));
	const assembled = await assembleInBrowser(pieces);
	const clips = assembled ?? singlesFromPieces(pieces);
	await onPatch({
		op: "importClipIdeas",
		ideas: clips.map((idea) => ideaPayload(sourceId, idea)),
	});
	setNote(importNote(t, clips));
}

function transcriptExcerpt(
	words: { text: string; start: number; end: number }[],
	startSec: number,
	endSec: number,
): string {
	return words
		.filter((word) => word.end > startSec && word.start < endSec)
		.map((word) => word.text)
		.join(" ")
		.replace(/\s+/g, " ")
		.trim()
		.slice(0, 280);
}

async function transcribe(
	socialId: string,
	sourceId: string,
	setNote: (note: string) => void,
	t: SocialT,
) {
	setNote(t("transcribing"));
	const res = await fetch(`/api/social/${encodeURIComponent(socialId)}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ op: "startTranscribe", sourceId }),
	});
	const body = (await res.json().catch(() => null)) as {
		error?: string;
		outcome?: { jobId?: string; wordCount?: number };
	} | null;
	if (!res.ok) {
		setNote(body?.error || t("transcribeFailed"));
		return;
	}
	const jobId = body?.outcome?.jobId;
	if (jobId) {
		const done = await pollJob(socialId, jobId);
		if (!done) {
			setNote(t("transcribeUnfinished"));
			return;
		}
	}
	setNote(t("transcriptSaved"));
}

async function clipWithQwen(
	socialId: string,
	sourceId: string,
	sources: SocialBoardData["sources"],
	onReload: () => Promise<void>,
	setNote: (note: string) => void,
	t: SocialT,
) {
	const source = sources.find((s) => s.id === sourceId);
	if (!source) return;
	setNote(t("sendingToQwen"));
	const res = await fetch("/api/clip-ideas/offload", {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			provider: "social-board",
			fileId: sourceId,
			sourceVideoUrl: source.url,
			sourceVideoName: source.name,
		}),
	});
	const body = (await res.json().catch(() => null)) as {
		jobId?: string;
		status?: string;
		error?: string;
		available?: boolean;
	} | null;
	if (!res.ok || body?.available === false) {
		setNote(body?.error || t("qwenUnavailable"));
		return;
	}
	if (body?.jobId) {
		for (let i = 0; i < 60; i++) {
			await new Promise((r) => setTimeout(r, 3000));
			const poll = await fetch(
				`/api/clip-ideas/offload?jobId=${encodeURIComponent(body.jobId)}`,
			);
			const job = (await poll.json()) as { status?: string };
			if (job.status === "done" || job.status === "error") break;
		}
	}
	const transcript = await fetch(
		`/api/social/${encodeURIComponent(socialId)}?sourceId=${encodeURIComponent(sourceId)}`,
	);
	const listed = (await transcript.json()) as {
		ideas?: Array<Record<string, unknown>>;
	};
	const ideas = Array.isArray(listed.ideas) ? listed.ideas : [];
	const pieces = ideas.map((idea) => pieceFromRecord(idea));
	const assembled = await assembleWithQwen(socialId, pieces);
	const clips = assembled ?? singlesFromPieces(pieces);
	await fetch(`/api/social/${encodeURIComponent(socialId)}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			op: "importClipIdeas",
			ideas: clips.map((idea) => ({
				...ideaPayload(sourceId, idea),
				origin: {
					provider: "social-board",
					fileId: sourceId,
					ideaIndex: null,
				},
			})),
		}),
	});
	await onReload();
	setNote(importNote(t, clips, "Qwen"));
}

function ClipCard({
	clip,
	socialId,
	channelId,
	sourceName,
	sourceUrl,
	open,
	editor,
	videos,
	busy,
	onOpen,
	onPatch,
}: {
	clip: SocialClip;
	socialId: string;
	channelId: string | null;
	sourceName: string;
	sourceUrl: string;
	open: boolean;
	editor: boolean;
	videos: FinishedVideo[];
	busy: boolean;
	onOpen: () => void;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const copy = resolveCopy(clip, channelId);
	const posted = isPosted(clip, channelId);
	const length = Math.round(clipLengthSec(clip));
	const partCount = clipParts(clip).length;
	return (
		<article className="bg-gray-1 border border-gray-6/80 shadow-sm rounded-2xl p-4">
			<button type="button" className="text-left w-full" onClick={onOpen}>
				<div className="flex items-start justify-between gap-2">
					<h2 className="font-semibold">{copy.title || clip.title}</h2>
					{posted ? (
						<span className="text-10px font-bold uppercase bg-emerald-3 text-emerald-12 px-2 py-0.5 rounded">
							{t("posted")}
						</span>
					) : null}
				</div>
				<p className="text-1 text-gray-11 mt-1">
					{sourceName}
					{partCount > 1 ? ` · ${t("partCount", { count: partCount })}` : ""} ·{" "}
					{t("seconds", { sec: length })} ·{" "}
					{t.has(`approval.${clip.status}` as never)
						? t(`approval.${clip.status}` as never)
						: clip.status}
					{posted && copy.postedAt
						? ` · ${new Date(copy.postedAt).toLocaleString()}`
						: ""}
				</p>
			</button>
			<FinishedPlayer videos={videos} />
			{open ? (
				<ClipDetail
					clip={clip}
					socialId={socialId}
					channelId={channelId}
					sourceUrl={sourceUrl}
					editor={editor}
					busy={busy}
					onPatch={onPatch}
				/>
			) : null}
		</article>
	);
}

async function exportClip(
	socialId: string,
	clipId: string,
	onPatch: (body: Record<string, unknown>) => Promise<void>,
) {
	const start = await fetch(`/api/social/${encodeURIComponent(socialId)}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ op: "startExport", clipId }),
	});
	const opened = (await start.json()) as {
		outcome?: { jobId?: string; status?: string };
	};
	const openJob = opened.outcome?.jobId;
	if (openJob) await pollJob(socialId, openJob);
	const render = await fetch(`/api/social/${encodeURIComponent(socialId)}`, {
		method: "PATCH",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ op: "startExportRender", clipId }),
	});
	const rendered = (await render.json()) as {
		outcome?: {
			jobId?: string;
			url?: string;
			videoUrl?: string;
			fileUrl?: string;
		};
	};
	let url = pickUrl(rendered.outcome);
	if (!url && rendered.outcome?.jobId) {
		const done = await pollJob(socialId, rendered.outcome.jobId);
		url = pickUrl(done);
	}
	if (url) await onPatch({ op: "setExportUrl", clipId, exportUrl: url });
}

function pickUrl(
	result:
		| { url?: string; videoUrl?: string; fileUrl?: string }
		| null
		| undefined,
): string | null {
	if (!result) return null;
	return result.url || result.videoUrl || result.fileUrl || null;
}

async function pollJob(
	socialId: string,
	jobId: string,
): Promise<Record<string, string> | null> {
	for (let i = 0; i < 40; i++) {
		await new Promise((r) => setTimeout(r, 3000));
		const res = await fetch(
			`/api/social/${encodeURIComponent(socialId)}?jobId=${encodeURIComponent(jobId)}`,
		);
		const body = (await res.json()) as {
			status?: string;
			result?: Record<string, string>;
		};
		if (body.status === "done") return body.result ?? null;
		if (body.status === "error") return null;
	}
	return null;
}

function CalendarPlan({
	clip,
	channelId,
	busy,
	onPatch,
}: {
	clip: SocialClip;
	channelId: string | null;
	busy: boolean;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const locale = useLocale();
	const copy = resolveCopy(clip, channelId);
	const saved = planSlot(copy.scheduledFor);
	const [day, setDay] = useState(saved?.day ?? "");
	const [time, setTime] = useState(saved?.time ?? "09:00");
	const [timezone, setTimezone] = useState(
		copy.timezone || DEFAULT_PLAN_TIMEZONE,
	);
	useEffect(() => {
		const next = planSlot(copy.scheduledFor);
		setDay(next?.day ?? "");
		setTime(next?.time ?? "09:00");
		setTimezone(copy.timezone || DEFAULT_PLAN_TIMEZONE);
	}, [clip.id, channelId, copy.scheduledFor, copy.timezone]);
	const planned = saved?.time
		? `${formatPlanClock(saved.time)} ${planTimezoneShort(copy.timezone)}`
		: "";
	return (
		<form
			className="rounded-xl border border-gray-6 bg-gray-2 p-3 space-y-2"
			onSubmit={(event) => {
				event.preventDefault();
				if (!day) return;
				void onPatch({
					op: "setSchedule",
					clipId: clip.id,
					channelId,
					scheduledFor: `${day}T${time || "09:00"}`,
					timezone,
				});
			}}
		>
			<p className="text-11px font-semibold uppercase tracking-widest text-gray-10">
				{t("calendar")}
			</p>
			<p className="text-1 text-gray-11">
				{t("calendarHelp")}
			</p>
			{planned && saved ? (
				<p className="text-2 font-semibold">
					{t("plannedOn", {
						time: planned,
						date: new Date(`${saved.day}T12:00:00`).toLocaleDateString(
							locale,
							{
								month: "long",
								day: "numeric",
								year: "numeric",
							},
						),
					})}
				</p>
			) : null}
			<div className="flex flex-wrap gap-2">
				<input
					type="date"
					required
					value={day}
					onChange={(event) => setDay(event.target.value)}
					className="border border-gray-6 rounded-lg px-2 py-1 text-2 bg-gray-1"
				/>
				<input
					type="time"
					required
					value={time}
					onChange={(event) => setTime(event.target.value)}
					className="border border-gray-6 rounded-lg px-2 py-1 text-2 bg-gray-1"
				/>
				<select
					value={timezone}
					onChange={(event) => setTimezone(event.target.value)}
					className="border border-gray-6 rounded-lg px-2 py-1 text-2 bg-gray-1"
				>
					{PLAN_TIMEZONES.map((zone) => (
						<option key={zone.id} value={zone.id}>
							{zone.label} ({zone.short})
						</option>
					))}
				</select>
				<button
					type="submit"
					disabled={busy || !day}
					className="text-2 font-semibold px-3 py-1 rounded-lg bg-gray-12 text-gray-1 disabled:opacity-40"
				>
					{t("saveOnCalendar")}
				</button>
				{copy.scheduledFor ? (
					<button
						type="button"
						disabled={busy}
						className="text-2 px-3 py-1 rounded-lg border border-gray-6"
						onClick={() =>
							void onPatch({
								op: "setSchedule",
								clipId: clip.id,
								channelId,
								scheduledFor: null,
							})
						}
					>
						{t("clear")}
					</button>
				) : null}
			</div>
		</form>
	);
}

function WordBounds({
	socialId,
	clip,
	partIndex,
	startSec,
	endSec,
	busy,
	onPatch,
}: {
	socialId: string;
	clip: SocialClip;
	partIndex: number;
	startSec: number;
	endSec: number;
	busy: boolean;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [words, setWords] = useState<TranscriptWord[] | null>(null);
	useEffect(() => {
		let cancelled = false;
		void fetch(
			`/api/social/${encodeURIComponent(socialId)}?sourceId=${encodeURIComponent(clip.sourceId)}`,
		)
			.then(async (res) => {
				const body = (await res.json().catch(() => null)) as {
					words?: unknown;
				} | null;
				if (!cancelled) setWords(transcriptWords(body?.words));
			})
			.catch(() => {
				if (!cancelled) setWords([]);
			});
		return () => {
			cancelled = true;
		};
	}, [socialId, clip.sourceId]);
	if (!words) return <p className="text-1 text-gray-11">{t("loadingWords")}</p>;
	if (words.length === 0) {
		return (
			<p className="text-1 text-gray-11">
				{t("transcribeToNudge")}
			</p>
		);
	}
	const phrase = words
		.filter((word) => word.end > startSec && word.start < endSec)
		.map((word) => word.text)
		.join(" ");
	function move(edge: "start" | "end", direction: "expand" | "shrink") {
		const next = nudgeClipBounds(
			words ?? [],
			startSec,
			endSec,
			edge,
			direction,
		);
		if (!next) return;
		void onPatch({
			op: "setBounds",
			clipId: clip.id,
			partIndex,
			startSec: next.startSec,
			endSec: next.endSec,
		});
	}
	const can = (edge: "start" | "end", direction: "expand" | "shrink") =>
		nudgeClipBounds(words, startSec, endSec, edge, direction) !== null;
	return (
		<div className="flex items-stretch gap-2">
			<div className="flex flex-col gap-1">
				<BoundButton
					label="+"
					title={t("addWordBefore")}
					disabled={busy || !can("start", "expand")}
					onClick={() => move("start", "expand")}
				/>
				<BoundButton
					label="−"
					title={t("removeFirstWord")}
					disabled={busy || !can("start", "shrink")}
					onClick={() => move("start", "shrink")}
				/>
			</div>
			<p className="flex-1 text-2 leading-6 min-w-0">
				{phrase || t("noWordsInRange")}
			</p>
			<div className="flex flex-col gap-1">
				<BoundButton
					label="−"
					title={t("removeLastWord")}
					disabled={busy || !can("end", "shrink")}
					onClick={() => move("end", "shrink")}
				/>
				<BoundButton
					label="+"
					title={t("addWordAfter")}
					disabled={busy || !can("end", "expand")}
					onClick={() => move("end", "expand")}
				/>
			</div>
		</div>
	);
}

function BoundButton({
	label,
	title,
	disabled,
	onClick,
}: {
	label: string;
	title: string;
	disabled: boolean;
	onClick: () => void;
}) {
	const add = label === "+";
	return (
		<button
			type="button"
			title={title}
			aria-label={title}
			disabled={disabled}
			onClick={onClick}
			className={`w-7 h-7 rounded text-2 font-bold border disabled:opacity-30 ${
				add
					? "border-emerald-7 bg-emerald-2 text-emerald-12"
					: "border-red-7 bg-red-2 text-red-11"
			}`}
		>
			{label}
		</button>
	);
}

function versionStamp(
	author: string | undefined,
	at: string | undefined,
	fallback: string,
): string {
	const who = author?.trim() || fallback;
	if (!at) return who;
	const date = new Date(at);
	if (Number.isNaN(date.getTime())) return who;
	const when = date.toLocaleString(undefined, {
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
	});
	return `${who} · ${when}`;
}

function RevisionBar({
	revisions,
	currentAuthor,
	currentAt,
	round,
	onSelect,
}: {
	revisions: { id: string; authorName?: string; createdAt?: string }[];
	currentAuthor?: string;
	currentAt?: string;
	round: number | "current";
	onSelect: (round: number | "current") => void;
}) {
	const t = useTranslations("publicPages.socialClient");
	if (revisions.length === 0) return null;
	return (
		<div className="flex flex-wrap gap-2">
			{revisions.map((item, index) => (
				<button
					key={item.id}
					type="button"
					className={`text-1 px-2 py-1 rounded-full border ${
						round === index
							? "border-gray-12 bg-gray-12 text-gray-1"
							: "border-gray-6"
					}`}
					onClick={() => onSelect(index)}
				>
					{versionStamp(item.authorName, item.createdAt, t("earlierVersion"))}
				</button>
			))}
			<button
				type="button"
				className={`text-1 px-2 py-1 rounded-full border ${
					round === "current"
						? "border-gray-12 bg-gray-12 text-gray-1"
						: "border-gray-6"
				}`}
				onClick={() => onSelect("current")}
			>
				{currentAuthor?.trim()
					? versionStamp(currentAuthor, currentAt, t("earlierVersion"))
					: t("currentVersion")}
			</button>
		</div>
	);
}

function TemplateLookup({
	socialId,
	clipId,
	busy,
	onPatch,
}: {
	socialId: string;
	clipId: string;
	busy: boolean;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const [query, setQuery] = useState("");
	const [templates, setTemplates] = useState<
		{ id: string; name: string; ratio: string | null }[]
	>([]);
	const [groups, setGroups] = useState<
		{
			pipelineId: string;
			pipelineName: string;
			groupId: string;
			name: string;
			ratios: SocialClipRatio[];
		}[]
	>([]);
	const [note, setNote] = useState<string | null>(null);
	useEffect(() => {
		const q = query.trim();
		if (q.length < 2) {
			setTemplates([]);
			setGroups([]);
			setNote(null);
			return;
		}
		let cancelled = false;
		const timer = window.setTimeout(() => {
			void fetch(
				`/api/social/${encodeURIComponent(socialId)}?lookup=${encodeURIComponent(q)}`,
			)
				.then(async (res) => {
					const body = (await res.json().catch(() => null)) as {
						templates?: { id: string; name: string; ratio: string | null }[];
						groups?: {
							pipelineId: string;
							pipelineName: string;
							groupId: string;
							name: string;
							ratios: SocialClipRatio[];
						}[];
						error?: string;
					} | null;
					if (cancelled) return;
					if (!res.ok) {
						setNote(body?.error || t("lookupFailed"));
						return;
					}
					setNote(null);
					setTemplates(body?.templates ?? []);
					setGroups(body?.groups ?? []);
				})
				.catch(() => {
					if (!cancelled) setNote(t("lookupFailed"));
				});
		}, 300);
		return () => {
			cancelled = true;
			window.clearTimeout(timer);
		};
	}, [query, socialId, t]);
	return (
		<div className="mb-3">
			<label className="block text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1">
				{t("templateLookup")}
				<input
					value={query}
					onChange={(event) => setQuery(event.target.value)}
					placeholder={t("templateLookupPlaceholder")}
					className="mt-1 block w-full border border-gray-6 rounded-xl px-3 py-2 text-2 font-normal normal-case tracking-normal"
				/>
			</label>
			{note ? <p className="text-1 text-gray-11 mt-1">{note}</p> : null}
			<div className="mt-2 space-y-1">
				{templates.map((item) => (
					<button
						key={item.id}
						type="button"
						disabled={busy}
						className="block w-full text-left text-2 px-2 py-1 rounded-lg border border-gray-6 bg-gray-1"
						onClick={() =>
							onPatch({
								op: "setClipRatios",
								clipId,
								templateId: item.id,
								ratios: item.ratio
									? [{ ratio: item.ratio, templateId: item.id }]
									: [],
							})
						}
					>
						{item.name}
						{item.ratio ? ` · ${item.ratio}` : ""}
					</button>
				))}
				{groups.map((group) => (
					<button
						key={`${group.pipelineId}-${group.groupId}`}
						type="button"
						disabled={busy}
						className="block w-full text-left text-2 px-2 py-1 rounded-lg border border-gray-6 bg-gray-1"
						onClick={() => {
							const preferred =
								group.ratios.find((item) => item.ratio === "9:16") ??
								group.ratios[0];
							void onPatch({
								op: "setClipRatios",
								clipId,
								templateId: preferred.templateId,
								ratios: group.ratios,
							});
						}}
					>
						{group.name} · {group.pipelineName} ·{" "}
						{group.ratios.map((item) => item.ratio).join(" ")}
					</button>
				))}
			</div>
		</div>
	);
}

function FinishedPlayer({ videos }: { videos: FinishedVideo[] }) {
	const t = useTranslations("publicPages.socialClient");
	const [pick, setPick] = useState(0);
	const current = videos[pick] ?? videos[0];
	if (!current) return null;
	return (
		<div className="mt-3">
			<p className="text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1">
				{t("finishedVideo")}
			</p>
			{videos.length > 1 ? (
				<div className="flex flex-wrap gap-2 mb-2">
					{videos.map((video, index) => (
						<button
							key={`${video.templateId}-${video.ratio ?? ""}`}
							type="button"
							className={`text-1 font-semibold px-2 py-1 rounded-full border ${
								index === pick
									? "border-gray-12 bg-gray-12 text-gray-1"
									: "border-gray-6 bg-gray-1"
							}`}
							onClick={() => setPick(index)}
						>
							{video.ratio || video.title}
						</button>
					))}
				</div>
			) : null}
			<video
				src={current.url}
				controls
				playsInline
				className="w-full max-h-ui-420 bg-black rounded-lg"
			>
				<track kind="captions" />
			</video>
		</div>
	);
}

function ClipDetail({
	clip,
	socialId,
	channelId,
	sourceUrl,
	editor,
	busy,
	onPatch,
}: {
	clip: SocialClip;
	socialId: string;
	channelId: string | null;
	sourceUrl: string;
	editor: boolean;
	busy: boolean;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const copy = resolveCopy(clip, channelId);
	const posted = isPosted(clip, channelId);
	const revisions = clip.revisions ?? [];
	const [round, setRound] = useState<number | "current">("current");
	const viewed = round === "current" ? null : (revisions[round] ?? null);
	const viewedTemplateId = viewed ? viewed.templateId : clip.templateId;
	const viewedExportUrl = viewed ? viewed.exportUrl : clip.exportUrl;
	const shownTitle = viewed?.title || copy.title || clip.title;
	const shownDescription = viewed ? viewed.description : copy.description;
	const shownTags = viewed ? viewed.hashtags : copy.hashtags;
	const [author, setAuthor] = useState("");
	const [comment, setComment] = useState("");
	const [copyTitle, setCopyTitle] = useState(copy.title);
	const [copyBody, setCopyBody] = useState(copy.description);
	const [copyTags, setCopyTags] = useState(copy.hashtags.join(" "));
	const [templateId, setTemplateId] = useState(clip.templateId ?? "");
	const ratios = sortClipRatios(clip.ratios ?? []);
	const ratioKey = ratios
		.map((item) => `${item.ratio}:${item.templateId}`)
		.join("|");
	const [ratio, setRatio] = useState(ratios[0]?.ratio ?? "");
	useEffect(() => {
		setRound("current");
	}, [clip.id, revisions.length, clip.versionId]);
	useEffect(() => {
		const list = sortClipRatios(clip.ratios ?? []);
		const match = list.find((item) => item.templateId === clip.templateId);
		setRatio(match?.ratio ?? list[0]?.ratio ?? "");
	}, [clip.id, clip.templateId, ratioKey]);
	const ratioTemplate =
		round === "current"
			? (ratios.find((item) => item.ratio === ratio)?.templateId ?? null)
			: null;
	const playTemplateId = ratioTemplate || viewedTemplateId;
	return (
		<div className="mt-3 space-y-3">
			<RevisionBar
				revisions={revisions}
				currentAuthor={clip.versionAuthor}
				currentAt={clip.versionCreatedAt}
				round={round}
				onSelect={setRound}
			/>
			{revisions.length === 0 ? null : viewed && typeof round === "number" ? (
				<p className="text-1 text-gray-11">
					{t("earlierVersionNote", {
						stamp: versionStamp(
							viewed.authorName,
							viewed.createdAt,
							t("earlierVersion"),
						),
					})}
				</p>
			) : (
				<p className="text-1 text-gray-11">
					{t(
						clip.status === "approved"
							? "currentVersionApprovedNote"
							: "currentVersionNote",
						{
							stamp: clip.versionAuthor?.trim()
								? versionStamp(
										clip.versionAuthor,
										clip.versionCreatedAt,
										t("earlierVersion"),
									)
								: t("currentVersion"),
						},
					)}
				</p>
			)}
			{viewedExportUrl ? (
				<div>
					<p className="text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1">
						{t("renderedVideo")}
					</p>
					<video
						src={viewedExportUrl}
						controls
						className="w-full max-h-ui-420 bg-black rounded-lg"
					>
						<track kind="captions" />
					</video>
				</div>
			) : null}
			<div>
				<p className="text-11px font-semibold uppercase tracking-widest text-gray-10 mb-1">
					{playTemplateId ? t("templatePreview") : t("source")}
				</p>
				{round === "current" && ratios.length > 0 ? (
					<div className="flex flex-wrap gap-2 mb-2">
						{ratios.map((item) => (
							<button
								key={item.ratio}
								type="button"
								className={`text-1 font-semibold px-2 py-1 rounded-full border ${
									ratio === item.ratio
										? "border-gray-12 bg-gray-12 text-gray-1"
										: "border-gray-6 bg-gray-1"
								}`}
								onClick={() => setRatio(item.ratio)}
							>
								{item.ratio}
							</button>
						))}
					</div>
				) : null}
				{editor && round === "current" ? (
					<TemplateLookup
						socialId={socialId}
						clipId={clip.id}
						busy={busy}
						onPatch={onPatch}
					/>
				) : null}
				<SocialPreview
					socialId={socialId}
					clipId={clip.id}
					templateId={playTemplateId}
					title={shownTitle}
					fallbackUrl={sourceUrl}
					startSec={clip.startSec}
					endSec={clip.endSec}
					parts={clipParts(clip)}
					editable={round === "current" && !!playTemplateId}
				/>
				{round === "current" && playTemplateId ? (
					<div className="mt-3 flex flex-wrap items-center gap-2">
						<input
							value={author}
							onChange={(event) => setAuthor(event.target.value)}
							placeholder={t("yourName")}
							className="border border-gray-7 rounded-xl px-3 py-2 text-2"
						/>
						<button
							type="button"
							disabled={busy || !author.trim()}
							className="bg-gray-12 text-gray-1 text-2 font-semibold px-3 py-2 rounded-xl disabled:opacity-40"
							onClick={() => {
								void readSocialProjectEdit().then((edit) => {
									if (!edit) return;
									void onPatch({
										op: "saveVersion",
										clipId: clip.id,
										authorName: author.trim(),
										editedTemplateId: playTemplateId,
										edit,
									});
								});
							}}
						>
							{t("saveVersion")}
						</button>
						<p className="text-1 text-gray-11">
							{t("saveVersionHelp")}
						</p>
					</div>
				) : round !== "current" ? (
					<p className="mt-2 text-1 text-gray-11">
						{t("earlierVersionsPlayBack")}
					</p>
				) : (
					<p className="mt-2 text-1 text-gray-11">
						{t("attachTemplateFirst")}
					</p>
				)}
			</div>
			{clipParts(clip).map((part, index, parts) => (
				<div key={`${part.startSec}-${part.endSec}-${index}`}>
					{parts.length > 1 ? (
						<p className="text-11px font-semibold uppercase tracking-widest text-gray-10">
							{t("partOf", { n: index + 1, total: parts.length })}
						</p>
					) : null}
					<WordBounds
						socialId={socialId}
						clip={clip}
						partIndex={index}
						startSec={part.startSec}
						endSec={part.endSec}
						busy={busy}
						onPatch={onPatch}
					/>
				</div>
			))}
			<CalendarPlan
				clip={clip}
				channelId={channelId}
				busy={busy}
				onPatch={onPatch}
			/>
			<p className="text-2 font-semibold">{shownTitle}</p>
			<p className="text-2 whitespace-pre-wrap">{shownDescription}</p>
			{shownTags.length > 0 ? (
				<p className="text-1 text-gray-11">
					{shownTags.map((tag) => `#${tag.replace(/^#/, "")}`).join(" ")}
				</p>
			) : null}
			<div className="flex gap-2 text-2">
				<button
					type="button"
					onClick={() =>
						onPatch({
							op: "approveVersion",
							clipId: clip.id,
							revisionId: viewed?.id,
						})
					}
				>
					{viewed ? t("approveThisVersion") : t("approve")}
				</button>
				<button
					type="button"
					onClick={() =>
						onPatch({
							op: "setClipStatus",
							clipId: clip.id,
							status: "rejected",
						})
					}
				>
					{t("reject")}
				</button>
			</div>
			{editor ? (
				<div className="space-y-2 text-2">
					<input
						value={copyTitle}
						onChange={(e) => setCopyTitle(e.target.value)}
						placeholder={t("title")}
						className="border border-gray-7 rounded px-2 py-1 w-full"
					/>
					<textarea
						value={copyBody}
						onChange={(e) => setCopyBody(e.target.value)}
						placeholder={t("description")}
						className="border border-gray-7 rounded px-2 py-1 w-full"
						rows={3}
					/>
					<input
						value={copyTags}
						onChange={(e) => setCopyTags(e.target.value)}
						placeholder={t("hashtags")}
						className="border border-gray-7 rounded px-2 py-1 w-full"
					/>
					<button
						type="button"
						disabled={busy}
						className="border border-gray-7 px-2 py-1 rounded"
						onClick={() =>
							onPatch({
								op: "setCopy",
								clipId: clip.id,
								channelId,
								title: copyTitle,
								description: copyBody,
								hashtags: copyTags.split(/\s+/).filter(Boolean),
							})
						}
					>
						{t("saveCopy")}
					</button>
					<div className="flex flex-wrap gap-2">
						<input
							value={templateId}
							onChange={(e) => setTemplateId(e.target.value)}
							placeholder={t("templateId")}
							className="border border-gray-7 rounded px-2 py-1"
						/>
						<button
							type="button"
							disabled={busy || !templateId.trim()}
							className="border border-gray-7 px-2 py-1 rounded"
							onClick={() =>
								onPatch({
									op: "setClipTemplate",
									clipId: clip.id,
									templateId: templateId.trim(),
								})
							}
						>
							{t("attachTemplate")}
						</button>
					</div>
				</div>
			) : null}
			{editor ? (
				<div className="flex flex-wrap gap-2 items-center">
					<button
						type="button"
						disabled={busy || clip.comments.length === 0}
						className="border border-gray-7 px-2 py-1 rounded text-2 disabled:opacity-40"
						onClick={() =>
							onPatch({
								op: "incorporateChanges",
								clipId: clip.id,
								channelId,
							})
						}
					>
						{t("incorporateChanges")}
					</button>
					<button
						type="button"
						disabled={busy || !clip.templateId}
						className="border border-gray-7 px-2 py-1 rounded text-2 disabled:opacity-40"
						onClick={() => void exportClip(socialId, clip.id, onPatch)}
					>
						{t("render")}
					</button>
					{channelId ? (
						<button
							type="button"
							disabled={busy || posted || !clip.exportUrl}
							className="bg-gray-12 text-gray-1 px-2 py-1 rounded text-2 disabled:opacity-40"
							onClick={() =>
								onPatch({ op: "postClip", clipId: clip.id, channelId })
							}
						>
							{t("post")}
						</button>
					) : null}
				</div>
			) : null}
			<ul className="text-2 space-y-1">
				{clip.comments.map((item) => (
					<li key={item.id}>
						<span className="font-semibold">{item.authorName}: </span>
						{item.body}
					</li>
				))}
			</ul>
			<form
				className="flex flex-wrap gap-2"
				onSubmit={(e) => {
					e.preventDefault();
					void onPatch({
						op: "addComment",
						clipId: clip.id,
						authorName: author,
						body: comment,
						channelId,
					}).then(() => setComment(""));
				}}
			>
				<input
					value={author}
					onChange={(e) => setAuthor(e.target.value)}
					placeholder={t("yourName")}
					className="border border-gray-7 rounded px-2 py-1 text-2 w-32"
				/>
				<input
					value={comment}
					onChange={(e) => setComment(e.target.value)}
					placeholder={t("commentPlaceholder")}
					className="border border-gray-7 rounded px-2 py-1 text-2 flex-1"
				/>
				<button type="submit" className="text-2 font-semibold">
					{t("add")}
				</button>
			</form>
		</div>
	);
}

function ClipModal({
	clip,
	socialId,
	channelId,
	sourceName,
	sourceUrl,
	editor,
	videos,
	busy,
	onClose,
	onPatch,
}: {
	clip: SocialClip;
	socialId: string;
	channelId: string | null;
	sourceName: string;
	sourceUrl: string;
	editor: boolean;
	videos: FinishedVideo[];
	busy: boolean;
	onClose: () => void;
	onPatch: (body: Record<string, unknown>) => Promise<void>;
}) {
	const t = useTranslations("publicPages.socialClient");
	const copy = resolveCopy(clip, channelId);
	const title = copy.title || clip.title;
	useEffect(() => {
		const onKey = (event: KeyboardEvent) => {
			if (event.key === "Escape") onClose();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [onClose]);
	return (
		<div
			className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 p-4 overflow-y-auto"
			role="dialog"
			aria-modal="true"
			aria-label={title}
		>
			<button
				type="button"
				className="absolute inset-0 cursor-default"
				aria-label={t("close")}
				onClick={onClose}
			/>
			<div className="relative z-10 w-full max-w-3xl bg-gray-1 rounded-2xl border border-gray-6 p-4 my-6">
				<div className="flex items-start justify-between gap-3 mb-2">
					<div>
						<h2 className="text-4 font-semibold">{title}</h2>
						<p className="text-1 text-gray-11">
							{sourceName}
							{clipParts(clip).length > 1
								? ` · ${t("partCount", { count: clipParts(clip).length })}`
								: ""}
							{" · "}
							{t("seconds", { sec: Math.round(clipLengthSec(clip)) })} ·{" "}
							{t.has(`approval.${clip.status}` as never)
								? t(`approval.${clip.status}` as never)
								: clip.status}
						</p>
					</div>
					<button
						type="button"
						className="text-2 font-semibold text-gray-11"
						onClick={onClose}
					>
						{t("close")}
					</button>
				</div>
				<FinishedPlayer videos={videos} />
				<ClipDetail
					clip={clip}
					socialId={socialId}
					channelId={channelId}
					sourceUrl={sourceUrl}
					editor={editor}
					busy={busy}
					onPatch={onPatch}
				/>
			</div>
		</div>
	);
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];

function Calendar({
	clips,
	channelId,
	onOpen,
}: {
	clips: SocialClip[];
	channelId: string | null;
	onOpen: (clipId: string) => void;
}) {
	const t = useTranslations("publicPages.socialClient");
	const locale = useLocale();
	const weekdayLabels = useMemo(
		() =>
			WEEKDAYS.map((_, index) =>
				new Date(2023, 0, 1 + index).toLocaleDateString(locale, {
					weekday: "short",
				}),
			),
		[locale],
	);
	const today = useMemo(() => new Date(), []);
	const [cursor, setCursor] = useState({
		year: today.getFullYear(),
		month: today.getMonth(),
	});
	const days = useMemo(
		() => monthDays(cursor.year, cursor.month),
		[cursor.year, cursor.month],
	);
	const leading = new Date(cursor.year, cursor.month, 1).getDay();
	const canPrev = hasScheduleBefore(
		clips,
		channelId,
		cursor.year,
		cursor.month,
	);
	const label = new Date(cursor.year, cursor.month, 1).toLocaleDateString(
		locale,
		{ month: "long", year: "numeric" },
	);
	const todayKey = localDay(today);
	const isCurrent =
		cursor.year === today.getFullYear() && cursor.month === today.getMonth();

	function shift(delta: number) {
		const next = new Date(cursor.year, cursor.month + delta, 1);
		setCursor({ year: next.getFullYear(), month: next.getMonth() });
	}

	return (
		<section className="mt-10 rounded-2xl border border-gray-6/80 bg-gray-1 shadow-sm p-4 sm:p-5">
			<div className="flex flex-wrap items-end justify-between gap-3 mb-4">
				<div>
					<p className="text-11px font-semibold uppercase tracking-widest text-gray-10">
						{t("calendar")}
					</p>
					<h2 className="text-5 font-semibold tracking-tight">{label}</h2>
				</div>
				<div className="flex items-center gap-2">
					{isCurrent ? null : (
						<button
							type="button"
							className="text-2 px-3 py-1.5 rounded-full border border-gray-6"
							onClick={() =>
								setCursor({
									year: today.getFullYear(),
									month: today.getMonth(),
								})
							}
						>
							{t("today")}
						</button>
					)}
					<button
						type="button"
						disabled={!canPrev}
						title={canPrev ? t("previousMonth") : t("noPostsBefore")}
						className="text-2 px-3 py-1.5 rounded-full border border-gray-6 disabled:opacity-30"
						onClick={() => shift(-1)}
					>
						{t("previous")}
					</button>
					<button
						type="button"
						className="text-2 px-3 py-1.5 rounded-full border border-gray-6"
						onClick={() => shift(1)}
					>
						{t("next")}
					</button>
				</div>
			</div>
			<p className="text-1 text-gray-11 mb-4">
				{t("calendarNote")}
			</p>
			<div className="grid grid-cols-7 gap-1 text-10px sm:text-11px text-gray-10 mb-1">
				{WEEKDAYS.map((day, index) => (
					<div key={day} className="px-0.5 sm:px-1 truncate">
						{weekdayLabels[index]}
					</div>
				))}
			</div>
			<div className="grid grid-cols-7 gap-1 text-1">
				{WEEKDAYS.slice(0, leading).map((weekday) => (
					<div key={`blank-${weekday}`} className="min-h-16 sm:min-h-20" />
				))}
				{days.map((day) => {
					const key = localDay(day);
					const hits = clips.filter((clip) =>
						clipScheduleDays(clip, channelId).includes(key),
					);
					const isToday = key === todayKey;
					return (
						<div
							key={key}
							className={`min-h-16 sm:min-h-20 rounded-lg border p-1 sm:p-1.5 ${
								isToday
									? "border-gray-12 bg-gray-2"
									: "border-gray-5 bg-gray-2/40"
							}`}
						>
							<div
								className={
									isToday ? "font-semibold text-gray-12" : "text-gray-10"
								}
							>
								{day.getDate()}
							</div>
							{hits.map((clip) => {
								const planned = scheduleOnDay(clip, channelId, key);
								const when = planned?.time
									? `${formatPlanClock(planned.time)} ${planTimezoneShort(planned.timezone)}`
									: "";
								return (
									<button
										key={clip.id}
										type="button"
										className="mt-1 block w-full truncate text-left text-10px sm:text-11px leading-4 rounded bg-gray-1 border border-gray-6 px-1 py-0.5 text-gray-12 hover:border-gray-8"
										onClick={() => onOpen(clip.id)}
									>
										{when ? (
											<span className="block truncate text-gray-11">
												{when}
											</span>
										) : null}
										{planned?.title || clip.title}
									</button>
								);
							})}
						</div>
					);
				})}
			</div>
		</section>
	);
}

function localDay(day: Date): string {
	const month = String(day.getMonth() + 1).padStart(2, "0");
	const date = String(day.getDate()).padStart(2, "0");
	return `${day.getFullYear()}-${month}-${date}`;
}

function monthDays(year: number, month: number): Date[] {
	const end = new Date(year, month + 1, 0).getDate();
	const days: Date[] = [];
	for (let date = 1; date <= end; date++) {
		days.push(new Date(year, month, date));
	}
	return days;
}
