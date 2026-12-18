"use client";

/**
 * The parts of the Livestream drawer that only a playlist saved in this
 * browser uses (a guest, or the desktop app with nobody signed in):
 *   - LocalFilePicker: files on this computer in place of the account library;
 *   - LocalPlayerPanel: the player window in place of the OBS Browser Source
 *     link, and, in the desktop app, sending the stream out from the app.
 * Nothing here talks to our servers.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { ExternalLink, Film, ImageIcon, Loader2, Music, Plus, Radio, Square, Upload, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { desktopBridge, type DesktopLiveCapabilities, type DesktopLiveStatus } from "@/lib/desktop/bridge";
import { localLivePlayerPath, localSourceRef } from "@/lib/editor/session";
import {
	addressAfterPick,
	ALL_STREAM_DESTINATIONS,
	checkDestination,
	CUSTOM_STREAM_DESTINATION_ID,
	destinationNeedsTls,
	fixedIngestUrl,
	isStreamDestinationId,
	type SavedStreamDestination,
	savedDestination,
	streamDestination,
	streamKeyAdvice,
	streamLimitsText,
} from "@/lib/livestream/destinations";
import { type LocalStreamOut, MAX_MORE_STREAM_OUTS } from "@/lib/livestream/local-playlist";
import { classifySourceMedia, type SourceMediaKind } from "@/lib/livestream/settings";
import {
	addLocalFiles,
	listLocalSources,
	type LocalSourceSummary,
	subscribeLocalSources,
} from "../services/local-sources";

export type LocalPickedMedia = {
	url: string;
	name: string;
	fileId?: string;
	mediaKind: SourceMediaKind;
};

const PLAYABLE = /\.(mp4|m4v|mov|webm|mkv|mp3|m4a|wav|aac|flac|ogg|png|jpe?g|gif|webp|bmp|svg)$/i;

/** A file the player can show: video, photo or audio (a document under Sources is not). */
export function isPlayableLocalFile(name: string, type = ""): boolean {
	const t = type.toLowerCase();
	return t.startsWith("video/") || t.startsWith("audio/") || t.startsWith("image/") || PLAYABLE.test(name);
}

function toPicked(file: Pick<LocalSourceSummary, "id" | "name" | "type">): LocalPickedMedia {
	return {
		url: localSourceRef(file.id),
		name: file.name,
		fileId: file.id,
		mediaKind: classifySourceMedia(file.name, "", file.type),
	};
}

function Glyph({ kind }: { kind: SourceMediaKind }) {
	if (kind === "image") return <ImageIcon size={14} className="text-emerald-11 shrink-0" />;
	if (kind === "audio") return <Music size={14} className="text-amber-11 shrink-0" />;
	return <Film size={14} className="text-violet-11 shrink-0" />;
}

export function LocalFilePicker(props: {
	title: string;
	accept: SourceMediaKind[];
	multiple: boolean;
	onPick: (files: LocalPickedMedia[]) => void;
	onClose: () => void;
}) {
	const t = useTranslations("editorPanelsB.localLivestreamParts.picker");
	const [files, setFiles] = useState<LocalSourceSummary[]>([]);
	const [selected, setSelected] = useState<Record<string, true>>({});
	const [adding, setAdding] = useState(false);
	const [note, setNote] = useState<string | null>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const acceptKey = props.accept.join(",");

	const reload = useCallback(() => {
		void listLocalSources()
			.then((rows) => {
				const kinds = new Set(acceptKey.split(","));
				setFiles(
					rows.filter(
						(r) => isPlayableLocalFile(r.name, r.type) && kinds.has(classifySourceMedia(r.name, "", r.type)),
					),
				);
			})
			.catch(() => undefined);
	}, [acceptKey]);

	useEffect(() => {
		reload();
		return subscribeLocalSources(reload);
	}, [reload]);

	const addFromDisk = async (list: FileList | null) => {
		if (!list?.length) return;
		setAdding(true);
		setNote(null);
		try {
			const kinds = new Set(props.accept);
			const wanted = [...list].filter(
				(f) => isPlayableLocalFile(f.name, f.type) && kinds.has(classifySourceMedia(f.name, "", f.type)),
			);
			if (wanted.length === 0) {
				setNote(t("nonePlayable"));
				return;
			}
			// Copied into this browser: the player window can then read them without asking.
			const { added, skipped } = await addLocalFiles(wanted);
			if (skipped.length) setNote(skipped.join(" · "));
			if (added.length === 0) return;
			if (!props.multiple) {
				props.onPick([toPicked(added[0])]);
				return;
			}
			setSelected((prev) => {
				const next = { ...prev };
				for (const f of added) next[f.id] = true;
				return next;
			});
		} finally {
			setAdding(false);
			if (inputRef.current) inputRef.current.value = "";
		}
	};

	const chosen = files.filter((f) => selected[f.id]);
	const inputAccept = props.accept.map((k) => `${k}/*`).join(",");

	return (
		<div className="rounded-lg border border-border p-2 space-y-2" data-tour="livestream-local-picker">
			<div className="flex justify-between text-10px uppercase text-text-muted">
				<span>{props.title}</span>
				<button type="button" onClick={props.onClose}>
					{t("close")}
				</button>
			</div>
			<button
				type="button"
				disabled={adding}
				className="w-full text-1 py-1.5 rounded bg-background-elevated hover:bg-background-tertiary flex items-center justify-center gap-1 disabled:opacity-50"
				onClick={() => inputRef.current?.click()}
			>
				{adding ? <Loader2 size={12} className="animate-spin" /> : <Upload size={12} />}
				{t("addFiles")}
			</button>
			<input
				ref={inputRef}
				type="file"
				accept={inputAccept}
				multiple={props.multiple}
				className="hidden"
				onChange={(e) => void addFromDisk(e.target.files)}
			/>
			{note && <p className="text-11px text-amber-11 leading-snug">{note}</p>}
			<p className="text-10px text-text-muted">
				{t("whereFrom")}
			</p>
			<div className="max-h-48 overflow-y-auto space-y-0.5">
				{files.map((f) => {
					const kind = classifySourceMedia(f.name, "", f.type);
					return (
						<button
							key={f.id}
							type="button"
							className={`w-full text-left text-1 py-1 rounded px-1 flex items-center gap-1.5 ${
								selected[f.id] ? "bg-primary/15" : "hover:bg-background-elevated"
							}`}
							onClick={() => {
								if (!props.multiple) {
									props.onPick([toPicked(f)]);
									return;
								}
								setSelected((prev) => {
									const next = { ...prev };
									if (next[f.id]) delete next[f.id];
									else next[f.id] = true;
									return next;
								});
							}}
						>
							<Glyph kind={kind} />
							<span className="truncate">{f.name}</span>
						</button>
					);
				})}
				{files.length === 0 && <p className="text-11px text-text-muted">{t("empty")}</p>}
			</div>
			{props.multiple && (
				<button
					type="button"
					disabled={chosen.length === 0}
					className="w-full text-1 py-1.5 rounded bg-primary text-primary-foreground disabled:opacity-50"
					onClick={() => props.onPick(chosen.map(toPicked))}
				>
					{chosen.length <= 1 ? t("addOne") : t("addMany", { count: chosen.length })}
				</button>
			)}
		</div>
	);
}

/** A window for the player about as large as a laptop screen allows, in the playlist's shape. */
export function playerWindowSize(canvas: { width: number; height: number }): { width: number; height: number } {
	const scale = Math.min(1280 / canvas.width, 720 / canvas.height, 1);
	return {
		width: Math.max(320, Math.round(canvas.width * scale)),
		height: Math.max(180, Math.round(canvas.height * scale)),
	};
}

function statusLine(status: DesktopLiveStatus | null, t: ReturnType<typeof useTranslations<"editorPanelsB.localLivestreamParts.player">>): string {
	if (!status || status.state === "idle") return t("notStreaming");
	if (status.state === "starting") return t("starting");
	if (status.state === "failed") return status.error || t("streamStopped");
	const since = status.startedAt ? Math.max(0, Math.round((Date.now() - status.startedAt) / 1000)) : 0;
	const mm = String(Math.floor(since / 60)).padStart(2, "0");
	const ss = String(since % 60).padStart(2, "0");
	const many = (status.targets?.length ?? 1) > 1;
	const time = `${mm}:${ss}`;
	if (many) return t("liveMany", { time });
	return status.target ? t("liveTo", { target: status.target, time }) : t("liveToYourServer", { time });
}

/**
 * One destination as it is typed. `provider` is the preset picked
 * (lib/livestream/destinations.ts): a row saved before presets has none and is
 * "custom". `url` is what the person typed; a preset with its own address
 * ignores it.
 * The presets are that file's registry: the picker below lists
 * ALL_STREAM_DESTINATIONS and reads each preset's own fields. A new platform
 * is a descriptor there, never a case in this file.
 */
export type Destination = { provider: string; url: string; key: string };

/** The saved addresses as rows to type in: always one, the first. */
export function destinationsOf(out: LocalStreamOut | null): Destination[] {
	const row = (saved: SavedStreamDestination | null | undefined): Destination => ({
		provider: saved?.provider ?? CUSTOM_STREAM_DESTINATION_ID,
		url: saved?.url ?? "",
		key: saved?.key ?? "",
	});
	return [row(out), ...(out?.more ?? []).map(row)];
}

/**
 * A typed row as it is saved and sent: the preset's address, or the one
 * typed, and the key. A row whose preset is not in this app now (one a plug-in
 * added) keeps its id, and is sent by its saved address like a custom one.
 */
export function destinationToSave(row: Destination): SavedStreamDestination {
	const provider = streamDestination(row.provider);
	const saved = savedDestination(provider, { key: row.key, customUrl: row.url });
	const unknown = provider.id !== row.provider && isStreamDestinationId(row.provider);
	return unknown ? { ...saved, provider: row.provider } : saved;
}

/** The row after another preset is picked: the address is the new preset's, and one the old preset filled in is cleared. */
export function withProvider(row: Destination, providerId: string): Destination {
	const next = streamDestination(providerId);
	return { ...row, provider: next.id, url: addressAfterPick(streamDestination(row.provider), next, row.url) };
}

export function LocalPlayerPanel(props: {
	playlistId: string;
	canvas: { width: number; height: number };
	canvasText: string;
	streamOn: boolean;
	streamOut: LocalStreamOut | null;
	/** Turn Stream on (the player shows its "off" card until then). */
	onTurnOn: () => Promise<void> | void;
	onSaveStreamOut: (out: LocalStreamOut | null) => void;
}) {
	const t = useTranslations("editorPanelsB.localLivestreamParts.player");
	const live = desktopBridge()?.live ?? null;
	const [opened, setOpened] = useState<string | null>(null);
	const [rows, setRows] = useState<Destination[]>(() => destinationsOf(props.streamOut));
	const [status, setStatus] = useState<DesktopLiveStatus | null>(null);
	const [caps, setCaps] = useState<DesktopLiveCapabilities | null>(null);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	// The saved address arrives after the first paint; do not overwrite what is being typed.
	const seeded = useRef(false);
	useEffect(() => {
		if (seeded.current || !props.streamOut) return;
		seeded.current = true;
		setRows(destinationsOf(props.streamOut));
	}, [props.streamOut]);

	useEffect(() => {
		if (!live) return;
		let stop = false;
		void live.capabilities().then((c) => {
			if (!stop) setCaps(c);
		});
		const read = () =>
			void live.status(props.playlistId).then((s) => {
				if (!stop) setStatus(s);
			});
		read();
		const timer = setInterval(read, 2000);
		return () => {
			stop = true;
			clearInterval(timer);
		};
	}, [live, props.playlistId]);

	const openPlayer = async () => {
		setOpened(null);
		const size = playerWindowSize(props.canvas);
		if (live) {
			const ok = await live.openPlayer(props.playlistId, size);
			setOpened(ok ? t("playerOpen") : t("playerFailed"));
			return;
		}
		// Outside production the guest pages are reached with ?site=…; the player keeps it.
		const site = new URLSearchParams(window.location.search).get("site");
		const win = window.open(
			`${localLivePlayerPath(props.playlistId)}${site ? `&site=${encodeURIComponent(site)}` : ""}`,
			`ae-live-${props.playlistId}`,
			`popup=yes,width=${size.width},height=${size.height}`,
		);
		setOpened(
			win
				? t("playerOpen")
				: t("popupBlocked"),
		);
	};

	const mine = status?.playlistId === props.playlistId;
	// An app from before several destinations says neither number: one address, one playlist.
	const maxTargets = caps?.ok ? Math.min(caps.maxTargets ?? 1, MAX_MORE_STREAM_OUTS + 1) : 1;
	const maxStreams = caps?.ok ? (caps.maxStreams ?? 1) : 1;
	const canAddDestination = rows.length < maxTargets;
	const running = mine && (status?.state === "starting" || status?.state === "live");

	const goLive = async () => {
		if (!live) return;
		setError(null);
		// A row left empty is not a destination; one with a key and no address is a mistake to say.
		// (A row with a preset picked is never empty: it says what it still needs.)
		const kept = rows
			.map((row) => ({ row, saved: destinationToSave(row) }))
			.filter(({ row, saved }, i) => i === 0 || saved.url || saved.key || row.provider !== CUSTOM_STREAM_DESTINATION_ID)
			// An app that sends to one address is given one.
			.slice(0, Math.max(1, maxTargets));
		const targets = kept.map(({ saved }) => saved);
		const missing = targets.findIndex((r) => !r.url);
		if (missing >= 0) {
			setError(
				targets.length > 1 ? t("missingAddressNumbered", { number: missing + 1 }) : t("missingAddress"),
			);
			return;
		}
		// The rest that can be told here (a preset with no key, a key that is an address). Never holds the key.
		for (const [i, { row }] of kept.entries()) {
			const wrong = checkDestination(streamDestination(row.provider), { key: row.key, customUrl: row.url });
			if (wrong) {
				setError(kept.length > 1 ? t("destinationNumbered", { number: i + 1, text: wrong }) : wrong);
				return;
			}
		}
		const target = targets[0];
		setBusy(true);
		try {
			props.onSaveStreamOut(targets.length > 1 ? { ...target, more: targets.slice(1) } : target);
			if (!props.streamOn) await props.onTurnOn();
			const res = await live.start({
				playlistId: props.playlistId,
				url: target.url,
				key: target.key,
				// The address and key alone: the preset's name is for this drawer, not for the app.
				targets: targets.map(({ url, key }) => ({ url, key })),
				width: props.canvas.width,
				height: props.canvas.height,
			});
			if (!res.ok) setError(res.error);
			setStatus(await live.status(props.playlistId));
		} finally {
			setBusy(false);
		}
	};

	const stop = async () => {
		if (!live) return;
		setBusy(true);
		try {
			await live.stop(props.playlistId);
			setStatus(await live.status(props.playlistId));
		} finally {
			setBusy(false);
		}
	};

	return (
		<div className="space-y-2" data-tour="livestream-local-player">
			<button
				type="button"
				className="w-full text-2 py-2 rounded bg-primary text-primary-foreground flex items-center justify-center gap-1"
				onClick={() => void openPlayer()}
			>
				<ExternalLink size={14} /> {t("openPlayer")}
			</button>
			{opened && <p className="text-11px text-text-secondary leading-snug">{opened}</p>}
			<p className="text-11px text-text-muted leading-snug">
				{t("playsHere")}
			</p>

			{live && (
				<div className="rounded-lg border border-border p-2 space-y-1.5">
					<div className="text-10px uppercase tracking-wider text-text-muted font-semibold">
						{t("streamFromApp")}
					</div>
					{caps && !caps.ok ? (
						<p className="text-11px text-amber-11 leading-snug">{caps.error}</p>
					) : (
						<>
							{rows.map((row, i) => {
								const provider = streamDestination(row.provider);
								const fixed = fixedIngestUrl(provider);
								const custom = provider.id === CUSTOM_STREAM_DESTINATION_ID;
								// The app says whether its FFmpeg has TLS (capabilities().rtmps); without it an rtmps:// address is refused.
								const noTls = caps?.ok && !caps.rtmps && destinationNeedsTls(provider, fixed ?? row.url);
								const advice = streamKeyAdvice(provider, row.key);
								const limits = streamLimitsText(provider);
								const setRow = (change: (r: Destination) => Destination) =>
									setRows((prev) => prev.map((r, j) => (j === i ? change(r) : r)));
								return (
									// biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity but their place
									<div key={i} className="space-y-1" data-tour="livestream-destination">
										{rows.length > 1 && (
											<div className="flex items-center justify-between text-10px text-text-muted">
												<span>{t("destination", { number: i + 1 })}</span>
												{i > 0 && !running && (
													<button
														type="button"
														title={t("removeDestination")}
														onClick={() => setRows((prev) => prev.filter((_, j) => j !== i))}
													>
														<X size={11} />
													</button>
												)}
											</div>
										)}
										<select
											value={provider.id}
											onChange={(e) => setRow((r) => withProvider(r, e.target.value))}
											disabled={running}
											className="w-full text-11px bg-background-elevated rounded px-1.5 py-1"
											title={t("sendTo")}
											aria-label={t("sendTo")}
											data-tour="livestream-destination-provider"
										>
											{ALL_STREAM_DESTINATIONS.map((p) => (
												<option key={p.id} value={p.id}>
													{p.label}
												</option>
											))}
										</select>
										<input
											value={fixed ?? row.url}
											onChange={(e) => setRow((r) => ({ ...r, url: e.target.value }))}
											placeholder={
												custom
													? i === 0
														? "rtmp://a.rtmp.youtube.com/live2"
														: t("addressPlaceholder")
													: t("pasteAddress", { label: provider.label })
											}
											spellCheck={false}
											disabled={running}
											readOnly={Boolean(fixed)}
											className={`w-full text-11px bg-background-elevated rounded px-1.5 py-1 ${fixed ? "text-text-muted cursor-default" : ""}`}
											title={fixed ? t("presetAddress", { label: provider.label }) : t("serverAddress")}
										/>
										<input
											value={row.key}
											onChange={(e) => setRow((r) => ({ ...r, key: e.target.value }))}
											placeholder={custom ? t("streamKey") : `${provider.keyHelp.label} (${provider.keyHelp.placeholder})`}
											type="password"
											autoComplete="off"
											spellCheck={false}
											disabled={running}
											className="w-full text-11px bg-background-elevated rounded px-1.5 py-1"
											title={t("streamKeyTitle")}
										/>
										{provider.keyHelp.whereToFindUrl && (
											<a
												href={provider.keyHelp.whereToFindUrl}
												target="_blank"
												rel="noopener noreferrer"
												className="text-10px text-text-secondary hover:text-text-primary underline inline-flex items-center gap-1"
											>
												<ExternalLink size={10} /> {t("whereToFindKey", { label: provider.label })}
											</a>
										)}
										{noTls && (
											<p className="text-11px text-amber-11 leading-snug" data-tour="livestream-destination-tls">
												{fixed || (!custom && !row.url.trim())
													? t("presetNeedsTls", { label: provider.label })
													: t("addressNeedsTls")}
											</p>
										)}
										{advice && <p className="text-11px text-amber-11 leading-snug">{advice}</p>}
										{limits && (
											<p className="text-10px text-text-muted leading-snug">
												{t("platformAsks", { label: provider.label, limits })}
											</p>
										)}
									</div>
								);
							})}
							{canAddDestination && !running && (
								<button
									type="button"
									className="text-11px text-text-secondary hover:text-text-primary flex items-center gap-1"
									onClick={() => setRows((prev) => [...prev, { provider: CUSTOM_STREAM_DESTINATION_ID, url: "", key: "" }])}
								>
									<Plus size={11} /> {t("addDestination")}
								</button>
							)}
							{running ? (
								<button
									type="button"
									disabled={busy}
									className="w-full text-1 py-1.5 rounded bg-rose-9 text-white flex items-center justify-center gap-1 disabled:opacity-50"
									onClick={() => void stop()}
								>
									<Square size={12} /> {t("stopStreaming")}
								</button>
							) : (
								<button
									type="button"
									disabled={busy}
									className="w-full text-1 py-1.5 rounded bg-emerald-9 text-white flex items-center justify-center gap-1 disabled:opacity-50"
									onClick={() => void goLive()}
								>
									{busy ? <Loader2 size={12} className="animate-spin" /> : <Radio size={12} />} {t("goLive")}
								</button>
							)}
							<p className="text-11px text-text-secondary leading-snug">
								{error ?? (mine ? statusLine(status, t) : status && status.state !== "idle" ? t("anotherStreaming") : t("notStreaming"))}
							</p>
							{mine && running && (status?.targets?.length ?? 0) > 1 && (
								<ul className="text-11px leading-snug space-y-0.5" data-tour="livestream-destination-status">
									{status?.targets?.map((dest, i) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: one line per destination, in order
										<li key={i} className={dest.state === "failed" ? "text-amber-11" : "text-text-secondary"}>
											{dest.target}: {dest.state === "failed" ? t("destStopped", { error: dest.error ?? "" }) : dest.state === "live" ? t("destLive") : t("destStarting")}
										</li>
									))}
								</ul>
							)}
							{mine && status?.behind && (
								<p className="text-11px text-amber-11 leading-snug">
									{t("behind")}
									{(status.others ?? 0) > 0 ? ` ${t("behindOthers")}` : ""}
								</p>
							)}
							{(status?.others ?? 0) > 0 && (
								<p className="text-11px text-text-muted leading-snug">
									{t("othersStreaming", { count: status?.others ?? 0 })}
								</p>
							)}
							<p className="text-10px text-text-muted leading-snug">
								{t("howItWorks", { count: rows.length })}
								{maxStreams > 1 ? ` ${t("maxStreams", { count: maxStreams })}` : ""}
								{caps?.ok && !caps.rtmps ? ` ${t("noRtmps")}` : ""}
							</p>
						</>
					)}
				</div>
			)}

			<div className="text-10px uppercase tracking-wider text-text-muted font-semibold pt-1">
				{live ? t("obs.titleOr") : t("obs.title")}
			</div>
			<ol className="text-11px text-text-secondary space-y-1 list-decimal pl-4">
				<li>{t("obs.step1")}</li>
				<li>{t("obs.step2")}</li>
				<li>{t("obs.step3", { canvas: props.canvasText })}</li>
				<li>{t("obs.step4")}</li>
				<li>{t("obs.step5")}</li>
			</ol>
		</div>
	);
}
