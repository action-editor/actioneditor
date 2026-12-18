"use client";

/**
 * browser-keepalive.ts — Keep a long browser task running when its tab isn't
 * in the foreground.
 *
 * Browsers aggressively throttle background tabs: timer callbacks are clamped
 * to >=1s and "intensively" throttled to ~1/min after a few minutes hidden,
 * and the whole tab can be frozen. That stalls the heavy MCP-driven work the
 * relay runs (local LLM load, clip detection, WebCodecs render) and makes the
 * job look stalled to the server (no progress heartbeat).
 *
 * A tab that is *playing audio* is exempt from that throttling, so the core
 * mitigation is a near-silent Web Audio output held for the duration of the
 * work. We pair it with a Screen Wake Lock (keeps the display awake while the
 * tab is visible). Both are ref-counted so concurrent jobs share one instance.
 *
 * The AudioContext needs a user gesture to (re)start under autoplay policy, so
 * we arm gesture listeners on prime; once the user has interacted at least once
 * (they always have, having started the render), the context is available and
 * subsequent suspend/resume no longer need a fresh gesture.
 */

// Minimal structural types (WakeLock may be absent from the ambient DOM lib).
interface WakeLockSentinelLike {
	release: () => Promise<void>;
	released: boolean;
	addEventListener: (t: "release", cb: () => void) => void;
}
interface WakeLockLike {
	request: (type: "screen") => Promise<WakeLockSentinelLike>;
}

let audioCtx: AudioContext | null = null;
let toneStarted = false;
let gainNode: GainNode | null = null;
let wakeLock: WakeLockSentinelLike | null = null;
let refCount = 0;
let gestureArmed = false;
let visListener: (() => void) | null = null;

const isBrowser = () => typeof window !== "undefined";

/** Lazily build the (near-)silent audio graph. Returns null if unavailable. */
function ensureAudioGraph(): AudioContext | null {
	if (!isBrowser()) return null;
	if (audioCtx) return audioCtx;
	const Ctor =
		window.AudioContext ||
		(window as unknown as { webkitAudioContext?: typeof AudioContext })
			.webkitAudioContext;
	if (!Ctor) return null;
	try {
		const ctx = new Ctor();
		const gain = ctx.createGain();
		// Inaudible, but the audio pipeline is active — which is what exempts the
		// tab from background timer throttling (the perceptual loudness doesn't
		// matter for the exemption).
		gain.gain.value = 0.0001;
		const osc = ctx.createOscillator();
		osc.frequency.value = 440;
		osc.connect(gain).connect(ctx.destination);
		osc.start();
		toneStarted = true;
		gainNode = gain;
		audioCtx = ctx;
	} catch {
		audioCtx = null;
	}
	return audioCtx;
}

async function resumeAudio(): Promise<void> {
	const ctx = ensureAudioGraph();
	if (!ctx) return;
	if (ctx.state === "suspended") {
		try {
			await ctx.resume();
		} catch {
			/* still needs a user gesture — the gesture listeners will retry */
		}
	}
}

async function suspendAudio(): Promise<void> {
	if (audioCtx && audioCtx.state === "running") {
		try {
			await audioCtx.suspend();
		} catch {
			/* non-fatal */
		}
	}
}

function armGestureResume(): void {
	if (gestureArmed || !isBrowser()) return;
	gestureArmed = true;
	const onGesture = () => {
		// Only resume if something is actively holding the keepalive.
		if (refCount > 0) void resumeAudio();
		else void ensureAudioGraph(); // warm the graph so a later resume is instant
	};
	window.addEventListener("pointerdown", onGesture, { passive: true });
	window.addEventListener("keydown", onGesture, { passive: true });
	window.addEventListener("touchstart", onGesture, { passive: true });
}

async function acquireWakeLock(): Promise<void> {
	if (!isBrowser()) return;
	const wl = (navigator as unknown as { wakeLock?: WakeLockLike }).wakeLock;
	if (!wl) return;
	if (wakeLock && !wakeLock.released) return;
	try {
		wakeLock = await wl.request("screen");
		wakeLock.addEventListener("release", () => {
			wakeLock = null;
		});
	} catch {
		/* denied (e.g. tab hidden) — re-acquired on visibilitychange */
	}
}

function releaseWakeLock(): void {
	if (wakeLock) {
		try {
			void wakeLock.release();
		} catch {
			/* ignore */
		}
		wakeLock = null;
	}
}

/**
 * Prime the keepalive so it's ready to engage instantly. Call once when the
 * relay starts: it arms gesture listeners (to satisfy the AudioContext autoplay
 * policy) and warms the audio graph if a gesture already happened.
 */
export function primeKeepAlive(): void {
	if (!isBrowser()) return;
	armGestureResume();
}

/**
 * Engage the keepalive; returns a release function. Ref-counted — the audio
 * output and wake lock stay active until the last holder releases. Safe to call
 * for every relay job (short jobs release almost immediately).
 */
export function acquireKeepAlive(): () => void {
	if (!isBrowser()) return () => {};
	refCount += 1;
	if (refCount === 1) {
		void resumeAudio();
		void acquireWakeLock();
		// Screen wake locks auto-release when the tab is hidden; audio can also be
		// suspended by the OS. Re-arm both when the tab becomes visible again.
		visListener = () => {
			if (document.visibilityState === "visible" && refCount > 0) {
				void acquireWakeLock();
				void resumeAudio();
			}
		};
		document.addEventListener("visibilitychange", visListener);
	}
	let released = false;
	return () => {
		if (released) return;
		released = true;
		refCount = Math.max(0, refCount - 1);
		if (refCount === 0) {
			releaseWakeLock();
			if (visListener) {
				document.removeEventListener("visibilitychange", visListener);
				visListener = null;
			}
			// Stop being audible / burning cycles between jobs. The oscillator
			// keeps running (it can't be restarted) but the suspended context
			// produces no output until the next acquire resumes it.
			void suspendAudio();
		}
	};
}

/** Whether the audio keepalive is actually running (for diagnostics/UX). */
export function isKeepAliveAudioActive(): boolean {
	return !!audioCtx && audioCtx.state === "running" && toneStarted;
}
