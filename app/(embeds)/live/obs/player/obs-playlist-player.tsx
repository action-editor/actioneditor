"use client";

import { useTranslations } from "use-intl";
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import type { Project } from "@actioneditor/core";
import {
	collectTemplateAudio,
	type TemplateAudioClip,
} from "@/lib/livestream/template-audio";
import {
	IDLE_POLL_MS,
	LIVE_POLL_MS,
	slotIndexAfterEnded,
} from "@/lib/livestream/settings";

export type PlayerSlot = {
	slotIndex: number;
	itemId: string;
	/** The merge row this play is for, when its template group has rows. */
	rowId?: string | null;
	kind: string;
	title: string;
	isBumper: boolean;
	mode: "mp4" | "preview" | "source";
	url: string | null;
	templateId: string | null;
	missing: boolean;
	mediaKind?: "video" | "image" | "audio";
	durationSec?: number | null;
};
type Slot = PlayerSlot;

export type PlayerState = {
	playlistId: string;
	enabled?: boolean;
	sessionEpoch?: number;
	pollMs?: number;
	idleImageUrl?: string | null;
	loop: boolean;
	canvasRatio: string;
	canvasWidth?: number;
	canvasHeight?: number;
	playhead: {
		nowPlayingItemId: string | null;
		nowPlayingSlotIndex: number;
		skipEpoch: number;
		playheadSec: number;
	};
	slots: Slot[];
	refreshOt?: string | null;
	/** A file needs the person's say-so before this window may read it (see `unlock`). */
	locked?: boolean;
};
type State = PlayerState;

export type PlayerTemplate = {
	edit?: Project;
	project?: Project;
	/** The template's sound, when the source has already worked it out. */
	audio?: TemplateAudioClip[];
	/**
	 * Called each time the template starts playing. Titles, shapes and other
	 * graphics are drawn from engines the whole page shares, so the template
	 * that is about to play puts its own in.
	 */
	activate?: () => void;
};
type CachedTemplate = PlayerTemplate;

export type PlayerPoll =
	| { kind: "ok"; state: PlayerState }
	/** The playlist cannot be played any more; the message is shown and polling stops. */
	| { kind: "gone"; message: string }
	/** A passing failure: ask again in a while. */
	| { kind: "retry" };

/**
 * Where a player gets its playlist. The OBS Browser Source reads it from the
 * server with its player token (`obsPlayerSource`); the player window for a
 * playlist saved in this browser reads IndexedDB
 * (components/guest-editor/guest-live-player.tsx) and calls no server.
 */
export interface PlaylistPlayerSource {
	poll(): Promise<PlayerPoll>;
	/** The current item finished: move the saved playhead on. Answers the new playhead and slots, or null. */
	ended(): Promise<Pick<PlayerState, "playhead" | "slots"> | null>;
	template(slot: PlayerSlot): Promise<PlayerTemplate | null>;
	/** Hear a change as it is made, in place of waiting for the next poll. */
	subscribe?(onChange: () => void): () => void;
	/** Start the page again (Restart player). Without it the page reloads at its own address. */
	restart?(): void;
	/** Called from a click when the state says `locked`. */
	unlock?(): Promise<void>;
	text?: { gestureDetail?: string; offDetail?: string };
}

function obsPlayerSource(initialOt: string, texts: { expired: string; gone: string }): PlaylistPlayerSource {
	let ot = initialOt;
	const stateUrl = () => `/api/live/obs/state?ot=${encodeURIComponent(ot)}`;
	return {
		async poll() {
			const res = await fetch(stateUrl());
			if (res.status === 401) {
				return { kind: "gone", message: texts.expired };
			}
			if (res.status === 404) {
				return {
					kind: "gone",
					message: texts.gone,
				};
			}
			if (!res.ok) return { kind: "retry" };
			const state = (await res.json()) as PlayerState;
			if (state.refreshOt) ot = state.refreshOt;
			return { kind: "ok", state };
		},
		async ended() {
			const res = await fetch(stateUrl(), {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ op: "ended" }),
			});
			if (!res.ok) return null;
			const json = (await res.json()) as Partial<PlayerState>;
			return json.playhead && json.slots ? { playhead: json.playhead, slots: json.slots } : null;
		},
		// The address still holds the token the page was opened with, which has run out by the
		// time of a daily restart. Go in again with the token the polls have kept fresh.
		restart() {
			window.location.replace(`/live/obs/authorize?token=${encodeURIComponent(ot)}`);
		},
		async template(slot) {
			if (!slot.templateId) return null;
			const res = await fetch(
				`/api/live/obs/template?ot=${encodeURIComponent(ot)}&templateId=${encodeURIComponent(slot.templateId)}`,
			);
			if (!res.ok) return null;
			const data = (await res.json()) as PlayerTemplate & { id?: string };
			// The saved edit, made into what the engine draws: titles, graphics, fonts and the
			// clips a plugin draws (packages/actioneditor-editor/services/player-template.ts).
			const edit = data.project ? null : (data.edit as unknown as Record<string, unknown> | null | undefined);
			if (!edit || typeof edit !== "object" || !("timeline" in edit)) return data;
			try {
				const { buildPlayerTemplate } = await import("@/packages/actioneditor-editor/services/player-template");
				return await buildPlayerTemplate(edit, { id: data.id ?? slot.templateId, name: slot.title });
			} catch (err) {
				console.warn("[live player] template could not be prepared", err);
				return data;
			}
		},
	};
}

/** One cache entry per template and merge row: two rows of a group are two different pictures. */
function templateKey(slot: Slot): string {
	return `${slot.templateId ?? ""}:${slot.rowId ?? ""}`;
}

function projectDurationSec(project: Project | null): number {
	if (!project) return 15;
	// An editor project keeps its length on the timeline; without it every template ran the 15 second default.
	const raw = project as { duration?: number; settings?: { duration?: number }; timeline?: { duration?: number } };
	const timeline = Number(raw.timeline?.duration);
	const n = Number(raw.duration ?? raw.settings?.duration ?? (timeline > 0 ? timeline : 15));
	return Number.isFinite(n) && n > 0 ? n : 15;
}

function isVideoSlot(slot: Slot | null | undefined): slot is Slot & { url: string } {
	return Boolean(
		slot &&
			(slot.mode === "mp4" || slot.mode === "source") &&
			slot.url &&
			slot.mediaKind !== "image" &&
			slot.mediaKind !== "audio",
	);
}

function isImageSlot(slot: Slot | null | undefined): slot is Slot & { url: string } {
	return Boolean(
		slot &&
			(slot.mode === "mp4" || slot.mode === "source") &&
			slot.url &&
			slot.mediaKind === "image",
	);
}

function isAudioSlot(slot: Slot | null | undefined): slot is Slot & { url: string } {
	return Boolean(
		slot &&
			(slot.mode === "mp4" || slot.mode === "source") &&
			slot.url &&
			slot.mediaKind === "audio",
	);
}

function mediaSrcMatches(el: HTMLMediaElement, url: string): boolean {
	const src = el.currentSrc || el.src;
	if (!src) return false;
	return src === url || src.endsWith(url) || src.includes(url);
}

/** Chrome blocks unmuted autoplay; OBS CEF usually allows mute→play→unmute. */
async function kickPlayback(el: HTMLMediaElement): Promise<boolean> {
	el.volume = 1;
	try {
		el.muted = false;
		await el.play();
		if (!el.paused) return true;
	} catch {
		/* NotAllowedError in a normal tab */
	}
	try {
		el.muted = true;
		await el.play();
		el.muted = false;
		if (el.paused) await el.play();
		return !el.paused;
	} catch {
		return false;
	}
}

const LAYER_STYLE: CSSProperties = {
	position: "absolute",
	inset: 0,
	width: "100%",
	height: "100%",
	objectFit: "contain",
	background: "#000",
};

export function ObsPlaylistPlayer({ initialOt }: { initialOt: string }) {
	const t = useTranslations("publicPages.obsPlayer");
	const expired = t("linkExpired");
	const gone = t("playlistGone");
	const source = useMemo(() => obsPlayerSource(initialOt, { expired, gone }), [initialOt, expired, gone]);
	// Clips a plugin draws (an overlay, a clock): their plugins' pages run here to draw them and
	// nothing else (packages/actioneditor-editor/services/plugins/player.ts, which lists what a
	// player page must do). Fetched apart from the page, so a playlist of plain videos starts without it.
	useEffect(() => {
		let stopped = false;
		let stop: (() => void) | null = null;
		void import("@/packages/actioneditor-editor/services/plugins/player")
			.then(({ startPlayerPlugins }) => {
				if (!stopped) stop = startPlayerPlugins();
			})
			.catch((err) => console.warn("[live player] plugins could not be started", err));
		return () => {
			stopped = true;
			stop?.();
		};
	}, []);
	return <PlaylistPlayer source={source} />;
}

export function PlaylistPlayer({ source }: { source: PlaylistPlayerSource }) {
	const t = useTranslations("publicPages.obsPlayer");
	const videoARef = useRef<HTMLVideoElement>(null);
	const videoBRef = useRef<HTMLVideoElement>(null);
	const audioRef = useRef<HTMLAudioElement>(null);
	const canvasRef = useRef<HTMLCanvasElement>(null);
	const previewAudioRef = useRef<HTMLAudioElement[]>([]);
	const skipSeen = useRef<number | null>(null);
	const sessionSeen = useRef<number | null>(null);
	const playIndexRef = useRef(0);
	const frontRef = useRef(0);
	const endRef = useRef<() => void>(() => undefined);
	const templateCache = useRef<Map<string, CachedTemplate>>(new Map());
	const [state, setState] = useState<State | null>(null);
	const [playIndex, setPlayIndex] = useState(0);
	const [front, setFront] = useState(0);
	const [error, setError] = useState<string | null>(null);
	const [needsGesture, setNeedsGesture] = useState(false);

	playIndexRef.current = playIndex;
	frontRef.current = front;

	const applyServer = useCallback((json: State) => {
		const epoch = json.playhead.skipEpoch;
		if (skipSeen.current == null || epoch > skipSeen.current) {
			skipSeen.current = epoch;
			setPlayIndex(json.playhead.nowPlayingSlotIndex);
		}
		setState((prev) => ({ ...(prev ?? json), ...json }));
		setError(null);
	}, []);

	const postEnded = useCallback(async () => {
		const json = await source.ended().catch(() => null);
		if (json) {
			setState((prev) => {
				if (!prev) return prev;
				const next = {
					...prev,
					slots: json.slots ?? prev.slots,
					playhead: json.playhead ?? prev.playhead,
				};
				const epoch = next.playhead.skipEpoch;
				if (skipSeen.current == null || epoch > skipSeen.current) {
					skipSeen.current = epoch;
					setPlayIndex(next.playhead.nowPlayingSlotIndex);
				}
				return next;
			});
		}
	}, [source]);

	useEffect(() => {
		let stop = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		const halt = (message: string) => {
			stop = true;
			if (timer) {
				clearTimeout(timer);
				timer = null;
			}
			setError(message);
		};
		let polling = false;
		let again = false;
		const poll = async () => {
			if (stop) return;
			// One read at a time: a change heard mid-read is read once this one is back.
			if (polling) {
				again = true;
				return;
			}
			polling = true;
			const res = await source.poll().catch((): PlayerPoll => ({ kind: "retry" }));
			polling = false;
			if (stop) return;
			if (again) {
				again = false;
				void poll();
				return;
			}
			if (res.kind === "gone") {
				halt(res.message);
				return;
			}
			if (res.kind === "retry") {
				timer = setTimeout(() => void poll(), IDLE_POLL_MS);
				return;
			}
			const json = res.state;
			applyServer(json);
			const wait =
				typeof json.pollMs === "number" && json.pollMs > 0
					? json.pollMs
					: json.enabled === false
						? IDLE_POLL_MS
						: LIVE_POLL_MS;
			timer = setTimeout(() => void poll(), wait);
		};
		void poll();
		const unsubscribe = source.subscribe?.(() => {
			if (stop) return;
			if (timer) clearTimeout(timer);
			timer = null;
			void poll();
		});
		return () => {
			stop = true;
			if (timer) clearTimeout(timer);
			unsubscribe?.();
		};
	}, [applyServer, source]);

	const live = state?.enabled !== false;
	const slots = state?.slots ?? [];
	const slot = live ? (slots[playIndex] ?? slots[0] ?? null) : null;
	const nextIndex =
		state && slot
			? slotIndexAfterEnded(slots, playIndex, state.loop)
			: playIndex;
	const nextSlot =
		live && nextIndex !== playIndex ? (slots[nextIndex] ?? null) : null;
	const allMissing = Boolean(slots.length > 0 && slots.every((s) => s.missing));
	const canvasKey = `${state?.canvasRatio ?? ""}:${state?.canvasWidth ?? 0}x${state?.canvasHeight ?? 0}`;

	const endCurrent = useCallback(() => {
		if (!state || !live) return;
		const cur = slots[playIndexRef.current];
		if (cur?.isBumper) return;
		const next = slotIndexAfterEnded(slots, playIndexRef.current, state.loop);
		const upcoming = slots[next];
		const back = 1 - frontRef.current;
		const backEl = back === 0 ? videoARef.current : videoBRef.current;
		if (isVideoSlot(upcoming) && backEl && mediaSrcMatches(backEl, upcoming.url)) {
			void kickPlayback(backEl).then((ok) => setNeedsGesture(!ok));
			setFront(back);
		}
		setPlayIndex(next);
		void postEnded();
	}, [live, postEnded, slots, state]);
	endRef.current = endCurrent;

	useEffect(() => {
		if (!state || state.sessionEpoch == null) return;
		if (sessionSeen.current == null) {
			sessionSeen.current = state.sessionEpoch;
			return;
		}
		if (state.sessionEpoch !== sessionSeen.current) {
			if (source.restart) source.restart();
			else window.location.reload();
		}
	}, [state, source]);

	useEffect(() => {
		const frontEl = front === 0 ? videoARef.current : videoBRef.current;
		const backEl = front === 0 ? videoBRef.current : videoARef.current;
		if (isVideoSlot(slot) && frontEl && !mediaSrcMatches(frontEl, slot.url)) {
			frontEl.src = slot.url;
			frontEl.load();
			void kickPlayback(frontEl).then((ok) => setNeedsGesture(!ok));
		}
		if (isVideoSlot(nextSlot) && backEl && nextSlot.url) {
			if (!mediaSrcMatches(backEl, nextSlot.url)) {
				backEl.muted = true;
				backEl.preload = "auto";
				backEl.src = nextSlot.url;
				backEl.load();
			}
		} else if (backEl && backEl.src && !isVideoSlot(nextSlot)) {
			backEl.removeAttribute("src");
			backEl.load();
		}
	}, [front, slot?.itemId, slot?.slotIndex, slot?.url, slot?.mediaKind, nextSlot?.itemId, nextSlot?.slotIndex, nextSlot?.url, nextSlot?.mediaKind]);

	useEffect(() => {
		const el = audioRef.current;
		if (!el || !isAudioSlot(slot)) return;
		let cancelled = false;
		if (!mediaSrcMatches(el, slot.url)) {
			el.src = slot.url;
			el.load();
		}
		void kickPlayback(el).then((ok) => {
			if (!cancelled) setNeedsGesture(!ok);
		});
		return () => {
			cancelled = true;
		};
	}, [slot?.itemId, slot?.slotIndex, slot?.url, slot?.mediaKind]);

	useEffect(() => {
		if (slot?.missing && !allMissing) endRef.current();
	}, [slot?.itemId, slot?.slotIndex, slot?.missing, allMissing]);

	useEffect(() => {
		if (!slot || slot.missing || slot.isBumper) return;
		if (slot.mediaKind === "image") {
			const hold = Number(slot.durationSec) || 8;
			const t = window.setTimeout(() => endRef.current(), hold * 1000);
			return () => window.clearTimeout(t);
		}
		if (slot.mediaKind === "audio" && slot.durationSec) {
			const t = window.setTimeout(() => endRef.current(), slot.durationSec * 1000);
			return () => window.clearTimeout(t);
		}
	}, [slot?.itemId, slot?.slotIndex, slot?.mediaKind, slot?.durationSec, slot?.isBumper, slot?.missing]);

	useEffect(() => {
		if (!nextSlot || nextSlot.mode !== "preview" || !nextSlot.templateId) return;
		const id = templateKey(nextSlot);
		if (templateCache.current.has(id)) return;
		let cancelled = false;
		void source
			.template(nextSlot)
			.then((data) => {
				if (!cancelled && data) templateCache.current.set(id, data);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [source, nextSlot?.templateId, nextSlot?.rowId, nextSlot?.mode, nextSlot?.itemId, nextSlot?.slotIndex]);

	useEffect(() => {
		if (!slot || slot.missing || slot.mode !== "preview" || !slot.templateId) return;
		const canvas = canvasRef.current;
		if (!canvas) return;
		canvas.width =
			state?.canvasWidth && state.canvasWidth > 0
				? state.canvasWidth
				: state?.canvasRatio === "9:16"
					? 1080
					: 1920;
		canvas.height =
			state?.canvasHeight && state.canvasHeight > 0
				? state.canvasHeight
				: state?.canvasRatio === "9:16"
					? 1920
					: 1080;
		const ctx2d = canvas.getContext("2d");
		let raf = 0;
		let stopped = false;
		let last = performance.now();
		let t = 0;
		let project: Project | null = null;
		let duration = 15;
		let audioClips: TemplateAudioClip[] = [];
		const audioEls: HTMLAudioElement[] = [];
		const audioKickFailed = new WeakSet<HTMLAudioElement>();
		previewAudioRef.current = audioEls;
		let engine: {
			renderFrame: (
				p: Project,
				time: number,
			) => Promise<{ image?: CanvasImageSource & { close?: () => void } } | null>;
		} | null = null;

		const syncPreviewAudio = (time: number) => {
			for (let i = 0; i < audioEls.length; i++) {
				const clip = audioClips[i];
				const el = audioEls[i];
				if (!clip || !el) continue;
				const local = time - clip.start;
				const active = local >= -0.05 && local < clip.length;
				el.volume = Math.min(1, Math.max(0, clip.volume));
				if (!active) {
					if (!el.paused) el.pause();
					continue;
				}
				const want = clip.offset + Math.max(0, local);
				if (Math.abs(el.currentTime - want) > 0.4) {
					try {
						const capped =
							Number.isFinite(el.duration) && el.duration > 0
								? Math.min(Math.max(0, el.duration - 0.05), want)
								: want;
						el.currentTime = capped;
					} catch {
						/* not seekable yet */
					}
				}
				if (el.paused && !audioKickFailed.has(el)) {
					void kickPlayback(el).then((ok) => {
						if (stopped) return;
						if (!ok) {
							audioKickFailed.add(el);
							setNeedsGesture(true);
						}
					});
				}
			}
		};

		void (async () => {
			try {
				const { VideoEngine } = await import("@actioneditor/core");
				const e = new VideoEngine();
				await e.initialize();
				if (!stopped) engine = e;
			} catch {
				/* 2D fallback */
			}
			try {
				const key = templateKey(slot);
				const cached = templateCache.current.get(key);
				const data = cached ?? (await source.template(slot));
				if (!data) return;
				if (cached == null) templateCache.current.set(key, data);
				if (stopped) return;
				data.activate?.();
				project = data.project ?? data.edit ?? null;
				duration = projectDurationSec(project);
				if (data.audio) {
					audioClips = data.audio;
				} else {
					audioClips = collectTemplateAudio(project ?? data.edit);
					if (audioClips.length === 0 && data.edit && data.edit !== project) {
						audioClips = collectTemplateAudio(data.edit);
					}
				}
				for (const clip of audioClips) {
					const el = new Audio();
					el.preload = "auto";
					el.setAttribute("playsinline", "true");
					el.src = clip.url;
					el.volume = Math.min(1, Math.max(0, clip.volume));
					audioEls.push(el);
				}
				previewAudioRef.current = audioEls;
				if (audioEls[0]) {
					void kickPlayback(audioEls[0]).then((ok) => {
						if (!stopped) setNeedsGesture(!ok);
					});
				}
			} catch (err) {
				// The title card stays up; say why in the console.
				console.warn("[live player] template could not be loaded", err);
			}
		})();

		let drawFailed = false;
		const tick = async (now: number) => {
			if (stopped) return;
			t += (now - last) / 1000;
			last = now;
			if (t >= duration) {
				if (slot.isBumper) {
					t = 0;
				} else {
					endRef.current();
					return;
				}
			}
			syncPreviewAudio(t);
			try {
				if (engine && project) {
					const frame = await engine.renderFrame(project, t);
					if (frame?.image && ctx2d) {
						ctx2d.drawImage(frame.image, 0, 0, canvas.width, canvas.height);
						if (typeof frame.image.close === "function") frame.image.close();
					}
				} else if (ctx2d) {
					ctx2d.fillStyle = "#111";
					ctx2d.fillRect(0, 0, canvas.width, canvas.height);
					ctx2d.fillStyle = "#eee";
					ctx2d.font = "36px sans-serif";
					ctx2d.fillText(slot.title, 48, 80);
				}
			} catch (err) {
				if (!drawFailed) console.warn("[live player] frame could not be drawn", err);
				drawFailed = true;
			}
			raf = requestAnimationFrame(tick);
		};
		raf = requestAnimationFrame(tick);
		return () => {
			stopped = true;
			cancelAnimationFrame(raf);
			for (const el of audioEls) {
				el.pause();
				el.removeAttribute("src");
				el.load();
			}
			if (previewAudioRef.current === audioEls) previewAudioRef.current = [];
		};
	}, [source, slot?.itemId, slot?.templateId, slot?.rowId, slot?.mode, slot?.slotIndex, slot?.isBumper, canvasKey]);

	if (error) {
		return (
			<div style={{ color: "#fff", fontFamily: "sans-serif", padding: 24 }}>
				{error}
			</div>
		);
	}

	if (state && !live) {
		if (state.idleImageUrl) {
			return (
				<div style={{ width: "100%", height: "100%", background: "#000" }}>
					<img
						src={state.idleImageUrl}
						alt=""
						style={{
							width: "100%",
							height: "100%",
							objectFit: "contain",
							display: "block",
						}}
					/>
				</div>
			);
		}
		return (
			<div
				style={{
					width: "100%",
					height: "100%",
					background: "#000",
					color: "#888",
					fontFamily: "sans-serif",
					display: "flex",
					flexDirection: "column",
					alignItems: "center",
					justifyContent: "center",
					textAlign: "center",
					padding: 24,
					boxSizing: "border-box",
				}}
			>
				<div style={{ fontSize: 28, color: "#eee" }}>{t("off")}</div>
				<div style={{ fontSize: 14, marginTop: 10, maxWidth: 420, lineHeight: 1.4 }}>
					{source.text?.offDetail ?? t("offDetail")}
				</div>
			</div>
		);
	}

	// A file picked from this computer that the browser will only hand over
	// after a click in this window (its permission lapsed with the last visit).
	if (state?.locked && source.unlock) {
		return (
			<button
				type="button"
				onClick={() => void source.unlock?.()}
				style={{
					width: "100%",
					height: "100%",
					border: 0,
					background: "#000",
					color: "#fff",
					fontFamily: "sans-serif",
					fontSize: 22,
					cursor: "pointer",
				}}
			>
				{t("unlock")}
				<div style={{ fontSize: 13, marginTop: 10, opacity: 0.8 }}>
					{t("unlockDetail")}
				</div>
			</button>
		);
	}

	if (!slot) {
		return (
			<div style={{ color: "#666", fontFamily: "sans-serif", padding: 24 }}>
				{t("empty")}
			</div>
		);
	}

	if (slot.missing) {
		return (
			<div style={{ color: "#666", fontFamily: "sans-serif", padding: 24 }}>
				{allMissing ? t("noPlayable") : t("skippingMissing")}
			</div>
		);
	}

	const videoNow = isVideoSlot(slot);
	const still = isImageSlot(slot);
	const audioOnly = isAudioSlot(slot);
	const preview = slot.mode === "preview";

	const onVideoEnded = (layer: 0 | 1) => {
		if (layer !== frontRef.current) return;
		if (slot.isBumper) {
			const el = layer === 0 ? videoARef.current : videoBRef.current;
			if (el) {
				el.currentTime = 0;
				void el.play().catch(() => undefined);
			}
			return;
		}
		endRef.current();
	};

	return (
		<div style={{ width: "100%", height: "100%", background: "#000", position: "relative" }}>
			<video
				ref={videoARef}
				playsInline
				preload="auto"
				onEnded={() => onVideoEnded(0)}
				style={{
					...LAYER_STYLE,
					opacity: videoNow && front === 0 ? 1 : 0,
					pointerEvents: "none",
					zIndex: front === 0 ? 1 : 0,
				}}
			/>
			<video
				ref={videoBRef}
				playsInline
				preload="auto"
				onEnded={() => onVideoEnded(1)}
				style={{
					...LAYER_STYLE,
					opacity: videoNow && front === 1 ? 1 : 0,
					pointerEvents: "none",
					zIndex: front === 1 ? 1 : 0,
				}}
			/>
			{still ? (
				<img src={slot.url} alt="" style={{ ...LAYER_STYLE, display: "block" }} />
			) : null}
			{isImageSlot(nextSlot) ? (
				<img
					src={nextSlot.url}
					alt=""
					style={{ position: "absolute", width: 1, height: 1, opacity: 0 }}
				/>
			) : null}
			{audioOnly ? (
				<div
					style={{
						...LAYER_STYLE,
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						color: "#eee",
						fontFamily: "sans-serif",
						fontSize: 36,
					}}
				>
					<audio
						ref={audioRef}
						autoPlay
						playsInline
						preload="auto"
						loop={slot.isBumper}
						onEnded={() => {
							if (slot.isBumper) return;
							if (slot.durationSec) return;
							endRef.current();
						}}
					/>
					{slot.title}
				</div>
			) : null}
			{isAudioSlot(nextSlot) ? (
				<audio src={nextSlot.url} preload="auto" style={{ display: "none" }} />
			) : null}
			{preview ? (
				<canvas
					ref={canvasRef}
					style={{
						...LAYER_STYLE,
						display: "block",
					}}
				/>
			) : null}
			{needsGesture && (
				<button
					type="button"
					onClick={() => {
						const el =
							(front === 0 ? videoARef.current : videoBRef.current) ??
							audioRef.current;
						const kicks = [
							...(el ? [kickPlayback(el)] : []),
							...previewAudioRef.current.map((previewEl) =>
								kickPlayback(previewEl),
							),
						];
						if (kicks.length === 0) return;
						void Promise.all(kicks).then((oks) =>
							setNeedsGesture(!oks.every(Boolean)),
						);
					}}
					style={{
						position: "absolute",
						inset: 0,
						width: "100%",
						height: "100%",
						border: 0,
						background: "rgba(0,0,0,0.45)",
						color: "#fff",
						fontFamily: "sans-serif",
						fontSize: 22,
						cursor: "pointer",
						zIndex: 2,
					}}
				>
					{t("clickToPlay")}
					<div style={{ fontSize: 13, marginTop: 10, opacity: 0.8 }}>
						{source.text?.gestureDetail ?? t("gestureDetail")}
					</div>
				</button>
			)}
		</div>
	);
}
