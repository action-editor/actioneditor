"use client";

import { useEffect } from "react";
import { getModelById } from "@/lib/llm/backends/model-catalog";
import { getPersistentDeviceId } from "@/lib/device/persistent-id";
import { toast } from "../../stores/notification-store";
import { DeviceKeyUnlock } from "./DeviceKeyUnlock";
import { RunnersDownAsk } from "./RunnersDownAsk";
import { ModelDownloadConsent } from "./ModelDownloadConsent";

/**
 * Boots the browser AI manager in this realm: probe, ledger, pressure monitor,
 * cross-realm accounting, telemetry, crash assessment, the idle memory
 * staircase, and user-facing notices, and draws the question asked before a
 * model download (ModelDownloadConsent) and the master password question for a
 * key kept on this device (DeviceKeyUnlock). Mount once per page next to the relay.
 *
 * `host` marks the isolated AI window (Phase 1b), which runs the heavy
 * families on behalf of the embedded tab.
 */
export function BrowserAiBoot({
	host = false,
	guest = false,
}: {
	host?: boolean;
	/** Nobody is signed in: the models still load here, but nothing is reported or looked up. */
	guest?: boolean;
}) {
	useEffect(() => {
		let stopped = false;
		const stops: Array<() => void> = [];
		// A person's own AI keys, read once, so the gates that ask "does a key answer this work?" know early.
		// A guest has only keys kept on this device, and their account is not asked for (there is none).
		if (!host) void import("@/lib/browser-ai/own-key-route").then((m) => m.primeOwnKeys());
		void (async () => {
			const [manager, telemetry, families, probeMod, prefs, staircase, pressure] = await Promise.all([
				import("@/lib/browser-ai/model-manager"),
				import("@/lib/browser-ai/telemetry"),
				import("@/lib/browser-ai/families"),
				import("@/lib/browser-ai/device-probe"),
				import("@/lib/browser-ai/local-prefs"),
				import("@/lib/browser-ai/staircase"),
				import("@/lib/browser-ai/pressure-monitor"),
			]);
			if (stopped) return;

			telemetry.setTelemetryContext({ deviceId: getPersistentDeviceId() });
			// A guest's device sends nothing about itself to the server.
			telemetry.setTelemetryEnabled(!guest);
			if (!guest) stops.push(telemetry.startTelemetry());
			await families.registerDefaultFamilies();
			prefs.applyLocalPrefs();
			stops.push(manager.startBrowserAiManager());
			// Stage 2 of one copy per browser: the shared AI worker, when its flag is on.
			void import("@/packages/actioneditor-editor/services/browser-ai/shared-ai-link").then((link) => {
				if (!stopped) stops.push(link.linkSharedAiWorker());
			});

			// Notices the user should see. Evictions are informational; the rest warn.
			// The manager raises them from background work too (the idle sweep, a
			// pressure level that flaps, every load of a blocked model), so each
			// kind is one toast, shown at most once a minute.
			stops.push(
				manager.subscribeNotices((n) => {
					const once = { key: `browser-ai:${n.kind}`, cooldown: 60_000 };
					if (n.kind === "evicted") toast.info("Browser AI", n.message, once);
					else if (
						n.kind === "pressure" ||
						n.kind === "over-budget" ||
						n.kind === "gpu-oom" ||
						n.kind === "crash" ||
						n.kind === "blocked" ||
						// A tab holding a model this tab uses stopped answering.
						n.kind === "shared" ||
						// Captions or the language model ran here, not on the machine (lib/desktop/machine-fallback.ts).
						n.kind === "machine-fallback"
					) {
						toast.warning("Browser AI", n.message, undefined, once);
					}
				}),
			);

			const probe = await probeMod.getDeviceProbe().catch(() => null);
			if (stopped || !probe) return;
			telemetry.setTelemetryContext({ group: probe.priorGroup });

			// The one browser AI preference. First run: fold the legacy keys (the
			// per-task picker, the Director's localStorage choice) into it. Then
			// its policy and budget overrides configure the manager, and the
			// Director's localStorage choice stays mirrored so both agree.
			try {
				const [{ useSettingsStore }, prefMod, choice] = await Promise.all([
					import("../../stores/settings-store"),
					import("@/lib/browser-ai/browser-ai-preference"),
					import("@/lib/ai-director/model-choice"),
				]);
				if (stopped) return;
				const device = { isMobile: probe.isMobile, ramBudgetBytes: manager.getBudget()?.ramBytes ?? null };
				const store = useSettingsStore.getState();
				if (!store.browserAi) {
					store.setBrowserAi(
						prefMod.migrateLegacyPreference({
							taskModelPreferences: store.taskModelPreferences,
							directorModel: choice.getDirectorModelChoice(),
							device,
						}),
					);
				} else {
					const normalized = prefMod.normalizeBrowserAiPreference(store.browserAi, device);
					if (normalized && JSON.stringify(normalized) !== JSON.stringify(store.browserAi)) {
						store.setBrowserAi(normalized);
					}
				}
				const applyPref = (pref: typeof store.browserAi) => {
					if (!pref) return;
					manager.configureBudget({
						policyOverride: pref.policy === "auto" ? undefined : pref.policy,
						ramBudgetOverride: pref.ramBudgetGb ? pref.ramBudgetGb * 1024 ** 3 : undefined,
						vramBudgetOverride: pref.vramBudgetGb ? pref.vramBudgetGb * 1024 ** 3 : undefined,
					});
				};
				applyPref(useSettingsStore.getState().browserAi);
				stops.push(useSettingsStore.subscribe((s) => s.browserAi, applyPref));
				stops.push(
					choice.subscribeDirectorChoice(() => {
						const id = choice.getDirectorModelChoice();
						const s = useSettingsStore.getState();
						if (!s.browserAi) return;
						// The account's own key is no browser model: the mirror reads "builtin" for it.
						const entry = choice.isBrowserDirectorChoice(id) ? getModelById(id) : null;
						s.setBrowserAi({
							...prefMod.withChoice(
								s.browserAi,
								"director",
								entry ? { modelId: entry.id, backendId: entry.backend } : s.browserAi.primary,
							),
							directorMode: entry ? "browser" : "builtin",
						});
					}),
				);
			} catch (err) {
				console.warn("[browser-ai] preference setup failed:", err);
			}

			// Bring back the model a navigation dropped; preload the primary when
			// the device is idle and already has the weights (preload.ts).
			try {
				const warm = await import("@/lib/browser-ai/preload");
				if (stopped) return;
				stops.push(warm.startLlmWarmers({ host }));
			} catch (err) {
				console.warn("[browser-ai] warmers failed to start:", err);
			}

			// The isolated AI window needs a click (pop-ups need a gesture), so
			// "always" can only remind, once per tab session, on desktops.
			try {
				if (!host && !probe.isMobile && !sessionStorage.getItem("ec_ai_window_reminded")) {
					const [{ useSettingsStore: store }, aw] = await Promise.all([
						import("../../stores/settings-store"),
						import("@/lib/browser-ai/ai-window"),
					]);
					const pref = store.getState().browserAi;
					if (pref?.aiWindow === "always" && aw.aiWindowAvailable({ isMobile: probe.isMobile }) && !aw.isAiWindowConnected()) {
						sessionStorage.setItem("ec_ai_window_reminded", "1");
						manager._noticeFromOutside({
							kind: "ai-window",
							message: "Open the AI window (Settings → AI Models) for faster language models and exact memory.",
						});
					}
				}
			} catch {
				/* sessionStorage blocked; no reminder */
			}

			// Crowd prior, once a day: what similar devices have held.
			const local = prefs.readLocalPrefs();
			if (!guest && !probe.isMobile && (!local.crowdPriorFetchedAt || Date.now() - local.crowdPriorFetchedAt > 24 * 60 * 60_000)) {
				fetch(`/api/browser-ai/device-prior?group=${encodeURIComponent(probe.priorGroup)}`, { credentials: "include" })
					.then((r) => (r.ok ? r.json() : null))
					.then((data: { priorBytes?: number | null } | null) => {
						if (stopped) return;
						prefs.writeLocalPrefs({ crowdPriorFetchedAt: Date.now() });
						if (data && typeof data.priorBytes === "number" && data.priorBytes > 0) {
							probeMod.updateRamSignals({ crowdPriorBytes: data.priorBytes, crowdPriorAt: Date.now() });
						}
					})
					.catch(() => {});
			}

			// Idle input tracking for the staircase.
			let lastInput = Date.now();
			const onInput = () => {
				lastInput = Date.now();
			};
			for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) {
				window.addEventListener(ev, onInput, { passive: true });
			}
			stops.push(() => {
				for (const ev of ["pointerdown", "keydown", "wheel", "touchstart"]) window.removeEventListener(ev, onInput);
			});
			const saveData = !!(navigator as unknown as { connection?: { saveData?: boolean } }).connection?.saveData;
			let stepping = false;
			const tick = setInterval(() => {
				if (stepping || host) return;
				const snap = manager.getSnapshot();
				const p = probeMod.getDeviceProbeSync();
				if (!p) return;
				stepping = true;
				void staircase
					.maybeStaircaseStep({
						now: Date.now(),
						isMobile: p.isMobile,
						visible: typeof document !== "undefined" && !document.hidden,
						idleMs: Date.now() - lastInput,
						pressure: pressure.getPressure(),
						anyLeaseActive: snap.entries.some((e) => e.leases > 0 || e.state === "loading"),
						saveData,
						currentEstimateBytes: p.ramEstimate.bytes,
					})
					.finally(() => {
						stepping = false;
					});
			}, 60_000);
			stops.push(() => clearInterval(tick));
		})();
		return () => {
			stopped = true;
			for (const fn of stops.splice(0)) {
				try {
					fn();
				} catch {
					/* ignore */
				}
			}
		};
	}, [host]);
	// The question before a model download. The AI window asks nothing: the tab
	// that sends it a load asked already.
	// The AI window serves other tabs: it asks nobody about a download or a password.
	return host ? null : (
		<>
			<ModelDownloadConsent />
			<DeviceKeyUnlock />
			<RunnersDownAsk />
		</>
	);
}

export default BrowserAiBoot;
