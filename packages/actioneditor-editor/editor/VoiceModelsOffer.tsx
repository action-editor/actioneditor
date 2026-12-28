"use client";

/**
 * On a first visit, once the first tour is closed (or none started), offer to
 * download the on-device models right then: Kokoro for AI voices, Chatterbox for
 * voice cloning and the Vision Index's for video search. Downloaded once, they
 * stay in this browser, so the AI Director narrates, clones and searches from
 * then on without a wait. Asked
 * once per browser (lib/browser-ai/voice-models-prefetch.ts does the download).
 */

import { Download, Loader2, X } from "lucide-react";
import React, { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { guestPanelDismissed } from "@/lib/editor/session";
import { guestLandingOpen } from "@/lib/guest/landing-state";
import { onboardingSettled } from "@/lib/onboarding/state";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { getEditorHost } from "@/packages/editor-host";
import { isAnyTourActive } from "../tour/createTour";

const ASKED_KEY = "ae.voice-models-offer";
/** Shown when no tour opened within this long. */
const NO_TOUR_WAIT_MS = 20_000;
let claimed = false;

type Phase = "hidden" | "offer" | "downloading" | "done" | "failed";

function askedAlready(): boolean {
	try {
		return localStorage.getItem(ASKED_KEY) !== null;
	} catch {
		return true;
	}
}

function markAsked(answer: string): void {
	try {
		localStorage.setItem(ASKED_KEY, answer);
	} catch {
		/* private mode: asked again next time */
	}
}

/** A phone or a small-memory computer gets cloning unticked: it is 1.4 GB and needs the memory to run. */
function cloneByDefault(): boolean {
	const memory = (navigator as unknown as { deviceMemory?: number }).deviceMemory;
	return !(typeof memory === "number" && memory < 8) && !/Android|iPhone|iPad/i.test(navigator.userAgent);
}

export function VoiceModelsOffer() {
	const t = useTranslations("browserAi.voiceOffer");
	const [mine] = useState(() => {
		if (claimed) return false;
		claimed = true;
		return true;
	});
	const [phase, setPhase] = useState<Phase>("hidden");
	const [kokoro, setKokoro] = useState(true);
	const [clone, setClone] = useState(true);
	const [vision, setVision] = useState(true);
	const [have, setHave] = useState<{ kokoro: boolean; clone: boolean; vision: boolean }>({ kokoro: false, clone: false, vision: false });
	const [progress, setProgress] = useState(0);
	const [error, setError] = useState("");
	const [minimized, setMinimized] = useState(false);
	const stop = useRef<AbortController | null>(null);

	useEffect(() => {
		if (!mine || askedAlready() || typeof caches === "undefined") return;
		let sawTour = false;
		let started = Date.now();
		let done = false;
		const poll = setInterval(async () => {
			if (done) return;
			if (guestLandingOpen() || (getEditorHost().identity.promptForAccount && !guestPanelDismissed())) return;
			// The first-visit questions come first, then the tour: its wait starts when they are done.
			if (!onboardingSettled()) {
				started = Date.now();
				return;
			}
			// Not over a dialog the person is using (the Voices window, an export).
			if (document.querySelector("[role='dialog'][data-state='open'], action-editor-files")) return;
			if (isAnyTourActive()) {
				sawTour = true;
				return;
			}
			if (!sawTour && Date.now() - started < NO_TOUR_WAIT_MS) return;
			done = true;
			clearInterval(poll);
			const { voiceModelsPresent } = await import("@/lib/browser-ai/voice-models-prefetch");
			const present = await voiceModelsPresent().catch(() => null);
			if (present?.kokoro && present.clone && present.vision) {
				markAsked("present");
				return;
			}
			setHave(present ?? { kokoro: false, clone: false, vision: false });
			setKokoro(!present?.kokoro);
			setClone(!present?.clone && cloneByDefault());
			setVision(!present?.vision && cloneByDefault());
			setPhase("offer");
		}, 1000);
		return () => clearInterval(poll);
	}, [mine]);

	if (!mine || phase === "hidden") return null;

	const start = async () => {
		const models = (
			[
				["kokoro", kokoro],
				["clone", clone],
				["vision", vision],
			] as const
		)
			.filter(([m, on]) => on && !have[m])
			.map(([m]) => m);
		markAsked(models.join(",") || "none");
		if (!models.length) {
			setPhase("hidden");
			return;
		}
		setPhase("downloading");
		setError("");
		stop.current = new AbortController();
		try {
			const { prefetchVoiceModels } = await import("@/lib/browser-ai/voice-models-prefetch");
			await prefetchVoiceModels(models, { onProgress: setProgress, signal: stop.current.signal });
			setPhase("done");
			setTimeout(() => setPhase("hidden"), 6000);
		} catch (e) {
			if (stop.current?.signal.aborted) {
				setPhase("hidden");
				return;
			}
			setError(e instanceof Error ? e.message : String(e));
			setPhase("failed");
		}
	};

	const later = () => {
		markAsked("later");
		setPhase("hidden");
	};

	if (minimized && phase === "downloading") {
		return (
			<button
				type="button"
				onClick={() => setMinimized(false)}
				className="fixed bottom-24 left-4 z-(--layer-modal) flex items-center gap-2 rounded-full border bg-background px-3 py-1.5 text-xs shadow-lg"
			>
				<Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden />
				{t("downloading", { percent: Math.round(progress * 100) })}
			</button>
		);
	}

	return (
		<section
			aria-labelledby="voice-offer-title"
			className="fixed bottom-24 left-4 z-(--layer-modal) w-[min(22rem,calc(100vw-2rem))] rounded-lg border bg-background p-4 text-sm shadow-xl"
		>
			<div className="mb-2 flex items-start justify-between gap-2">
				<h2 id="voice-offer-title" className="font-semibold">
					{phase === "done" ? t("doneTitle") : t("title")}
				</h2>
				<button
					type="button"
					aria-label={phase === "downloading" ? t("hide") : t("close")}
					onClick={() => (phase === "downloading" ? setMinimized(true) : phase === "offer" ? later() : setPhase("hidden"))}
					className="rounded p-0.5 opacity-70 hover:opacity-100"
				>
					<X className="h-4 w-4" />
				</button>
			</div>
			{phase === "offer" && (
				<>
					<p className="mb-3 text-muted-foreground">{t("body")}</p>
					<label className="mb-1.5 flex items-center gap-2">
						<input type="checkbox" checked={kokoro || have.kokoro} disabled={have.kokoro} onChange={(e) => setKokoro(e.target.checked)} />
						<span>{have.kokoro ? t("kokoroHave") : t("kokoro")}</span>
					</label>
					<label className="mb-1.5 flex items-center gap-2">
						<input type="checkbox" checked={clone || have.clone} disabled={have.clone} onChange={(e) => setClone(e.target.checked)} />
						<span>{have.clone ? t("cloneHave") : t("clone")}</span>
					</label>
					<label className="mb-3 flex items-center gap-2">
						<input type="checkbox" checked={vision || have.vision} disabled={have.vision} onChange={(e) => setVision(e.target.checked)} />
						<span>{have.vision ? t("visionHave") : t("vision")}</span>
					</label>
					{isClaudeArtifact() && <p className="mb-3 text-xs text-muted-foreground">{t("artifactNote")}</p>}
					<div className="flex justify-end gap-2">
						<button type="button" onClick={later} className="rounded-md border px-3 py-1.5">
							{t("later")}
						</button>
						<button
							type="button"
							onClick={() => void start()}
							disabled={!(kokoro && !have.kokoro) && !(clone && !have.clone) && !(vision && !have.vision)}
							className="flex items-center gap-1.5 rounded-md bg-primary px-3 py-1.5 text-primary-foreground disabled:opacity-50"
						>
							<Download className="h-3.5 w-3.5" aria-hidden />
							{t("download")}
						</button>
					</div>
				</>
			)}
			{phase === "downloading" && (
				<>
					<p className="mb-2 text-muted-foreground" role="status">
						{t("downloading", { percent: Math.round(progress * 100) })}
					</p>
					<div className="h-1.5 w-full overflow-hidden rounded bg-muted" aria-hidden>
						<div className="h-full bg-primary transition-all" style={{ width: `${Math.round(progress * 100)}%` }} />
					</div>
					<div className="mt-3 flex justify-end">
						<button type="button" onClick={() => stop.current?.abort()} className="rounded-md border px-3 py-1.5">
							{t("cancel")}
						</button>
					</div>
				</>
			)}
			{phase === "done" && <p className="text-muted-foreground" role="status">{t("done")}</p>}
			{phase === "failed" && (
				<>
					<p className="mb-3 text-muted-foreground" role="alert">
						{t("failed", { error })}
					</p>
					<div className="flex justify-end gap-2">
						<button type="button" onClick={() => setPhase("hidden")} className="rounded-md border px-3 py-1.5">
							{t("close")}
						</button>
						<button type="button" onClick={() => void start()} className="rounded-md bg-primary px-3 py-1.5 text-primary-foreground">
							{t("retry")}
						</button>
					</div>
				</>
			)}
		</section>
	);
}
