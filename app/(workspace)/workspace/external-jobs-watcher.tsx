"use client";

/**
 * Finishes the signed-in person's jobs on their own AI accounts (HeyGen, Higgsfield) while any
 * page of theirs is open, so a missed vendor callback never leaves one hanging.
 *
 * It asks POST /api/providers/jobs/mine only while it knows of a running job: the layout's
 * one lookup on load said so (`initiallyRunning`), or this page started one
 * (EXTERNAL_JOB_STARTED_EVENT). It stops when the server says nothing is running, and asks
 * nothing while the tab is hidden. Someone who never uses an AI account never calls the route.
 * Timing: lib/generators/external-watch.ts and externalCheckIntervalMs in
 * lib/generators/external-job.ts.
 */

import { useEffect } from "react";
import {
	EXTERNAL_JOB_STARTED_EVENT,
	EXTERNAL_JOBS_SETTLED_EVENT,
	EXTERNAL_WATCH_FIRST_MS,
	externalWatchDelayMs,
} from "@/lib/generators/external-watch";

export function ExternalJobsWatcher({ initiallyRunning }: { initiallyRunning: boolean }) {
	useEffect(() => {
		if (typeof window === "undefined" || typeof document === "undefined") return;
		let active = false;
		let stopped = false;
		let timer: ReturnType<typeof setTimeout> | null = null;
		let dueAt = 0;
		let failures = 0;
		let asking = false;

		const clear = () => {
			if (timer) clearTimeout(timer);
			timer = null;
		};
		const schedule = (ms: number) => {
			clear();
			dueAt = Date.now() + ms;
			// A hidden tab asks nothing; coming back on screen asks at once if it is due (below).
			timer = setTimeout(() => {
				if (document.visibilityState === "visible") void ask();
			}, ms);
		};
		const ask = async () => {
			if (stopped || !active || asking) return;
			asking = true;
			let answer: { nextCheckMs: number | null; settled?: number } | null = null;
			try {
				const res = await fetch("/api/providers/jobs/mine", { method: "POST", credentials: "same-origin" });
				if (res.ok) answer = (await res.json()) as { nextCheckMs: number | null; settled?: number };
			} catch {
				answer = null;
			} finally {
				asking = false;
			}
			if (stopped) return;
			failures = answer ? 0 : failures + 1;
			if (answer?.settled) window.dispatchEvent(new CustomEvent(EXTERNAL_JOBS_SETTLED_EVENT, { detail: { settled: answer.settled } }));
			const wait = externalWatchDelayMs(answer, failures);
			if (wait == null) {
				active = false;
				clear();
				return;
			}
			schedule(wait);
		};
		const start = (firstMs: number) => {
			if (active) return;
			active = true;
			failures = 0;
			schedule(firstMs);
		};
		const onStarted = () => start(EXTERNAL_WATCH_FIRST_MS);
		const onVisible = () => {
			if (active && document.visibilityState === "visible" && Date.now() >= dueAt) void ask();
		};

		window.addEventListener(EXTERNAL_JOB_STARTED_EVENT, onStarted);
		document.addEventListener("visibilitychange", onVisible);
		// A job left running from before this page: ask right away (it may have finished meanwhile).
		if (initiallyRunning) start(0);
		return () => {
			stopped = true;
			clear();
			window.removeEventListener(EXTERNAL_JOB_STARTED_EVENT, onStarted);
			document.removeEventListener("visibilitychange", onVisible);
		};
	}, [initiallyRunning]);
	return null;
}
