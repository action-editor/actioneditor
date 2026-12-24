"use client";

import React, { useCallback, useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useTranslations } from "use-intl";
import {
	AlertTriangle,
	Brain,
	ChevronDown,
	Loader2,
	Pin,
	PinOff,
	Trash2,
	X,
} from "lucide-react";
import {
	aiWindowAvailable,
	aiWindowCall,
	type AiWindowState,
	closeAiWindow,
	getAiWindow,
	isAiWindowHost,
	openAiWindow,
	subscribeAiWindow,
} from "@/lib/browser-ai/ai-window";
import { purgeModelCaches, readStorageReport, type StorageReport } from "@/lib/browser-ai/cache-tools";
import { listBlocked, unblockFamily } from "@/lib/browser-ai/crash-guard";
import type { DeviceProbe } from "@/lib/browser-ai/device-probe";
import { readLocalPrefs, writeLocalPrefs } from "@/lib/browser-ai/local-prefs";
import {
	getPreloadStatus,
	PRELOAD_IDLE_MS,
	type PreloadStatus,
	subscribePreloadStatus,
} from "@/lib/browser-ai/preload";
import { pin, type RemoteCall, unload } from "@/lib/browser-ai/model-manager";
import type { StaircaseState } from "@/lib/browser-ai/ram-estimate";
import { measureNow, readStaircaseState } from "@/lib/browser-ai/staircase";
import type { LedgerEntry, ModelFamily } from "@/lib/browser-ai/types";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { useSettingsStore } from "../../stores/settings-store";
import { useBrowserAiText } from "./browser-ai-text";
import { useBrowserAi } from "./useBrowserAi";

export type BrowserAiStatusVariant = "full" | "card" | "chip";

/** Where the memory estimate came from → its key under `aiModels.status.sources`. */
const SOURCE_KEY: Record<string, string> = {
	override: "override",
	"ai-window": "aiWindow",
	proven: "proven",
	staircase: "staircase",
	"crowd-prior": "crowdPrior",
	"gpu-table": "gpuTable",
	"heap-limit": "heapLimit",
	deviceMemory: "deviceMemory",
	default: "default",
};

/** lib/browser-ai/preload shouldPreload reasons → their key under `aiModels.status.preload.reasons`. */
const PRELOAD_REASON_KEY: Record<string, string> = {
	"preload off": "preloadOff",
	"free policy": "freePolicy",
	mobile: "mobile",
	"save-data": "saveData",
	"already loaded": "alreadyLoaded",
	blocked: "blocked",
	"cache unknown": "cacheUnknown",
	"not cached": "notCached",
	hidden: "hidden",
	"no interaction yet": "noInteraction",
	"input recent": "inputRecent",
	"work running": "workRunning",
	"lease active": "leaseActive",
	"would evict": "wouldEvict",
};

type StatusT = ReturnType<typeof useTranslations<"aiModels.status">>;

/** lib/browser-ai/preload describePreloadStatus, in the reader's language. */
function preloadLine(t: StatusT, status: PreloadStatus | null): string {
	if (!status) return t("preload.notStarted");
	if (status.state === "loading") return t("preload.loading", { model: status.reason });
	if (status.state === "warm") return t("preload.warm", { model: status.reason });
	if (status.state === "failed") return t("preload.failed", { reason: status.reason });
	if (status.reason.startsWith("pressure ")) {
		return t("preload.waitingPressure", { level: status.reason.slice(9) });
	}
	const key = PRELOAD_REASON_KEY[status.reason];
	const reason = key
		? t(`preload.reasons.${key}` as never, { seconds: Math.round(PRELOAD_IDLE_MS / 1000) } as never)
		: status.reason;
	return t("preload.idle", { reason });
}

/** lib/browser-ai/device-probe describeProbeMode, in the reader's language. */
function probeLine(t: StatusT, probe: DeviceProbe): string {
	const gpu = probe.webgpu;
	if (gpu && !gpu.software) {
		const where = gpu.gpuClass === "unified" ? "unified" : gpu.gpuClass === "integrated" ? "integrated" : "discrete";
		const build = probe.wasm.jspi && probe.wasm.memory64 ? "wllamaGpu" : "webllmOnly";
		return t("probe.gpu", {
			name: gpu.description || gpu.vendor || "WebGPU",
			where: t(`probe.gpuClass.${where}`),
			build: t(`probe.build.${build}`),
		});
	}
	const threads = probe.crossOriginIsolated && probe.wasm.threads ? Math.max(1, Math.min(probe.cores - 1, 8)) : 1;
	return probe.crossOriginIsolated ? t("probe.cpu", { threads }) : t("probe.cpuNotIsolated", { threads });
}

/** lib/browser-ai/staircase formatStaircase, in the reader's language. */
function staircaseLine(t: StatusT, state: StaircaseState, num: (n: number) => string): string {
	if (state.confirmedBytes <= 0) return t("staircaseNotMeasured");
	const gb = state.confirmedBytes / (1024 * 1024 * 1024);
	return t("staircaseConfirmed", { size: `${num(gb >= 10 ? Math.round(gb) : Math.round(gb * 10) / 10)} GB` });
}

function dotClass(pressure: string): string {
	if (pressure === "critical") return "bg-red-9";
	if (pressure === "elevated") return "bg-amber-9";
	return "bg-emerald-9";
}

function ago(t: StatusT, ts: number): string {
	if (!ts) return "";
	const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
	if (s < 60) return t("ago.seconds", { count: s });
	if (s < 3600) return t("ago.minutes", { count: Math.round(s / 60) });
	return t("ago.hours", { count: Math.round(s / 3600) });
}

/** A call waiting on, or running in, the copy another tab holds. */
function remoteCallLine(t: StatusT, what: string, c: RemoteCall): string {
	const where = c.where === "worker" ? t("where.worker") : t("where.otherTab");
	if (!c.queue) return t("remoteCall.asking", { what, where });
	if (c.queue.running) return t("remoteCall.running", { what, where });
	return c.queue.aheadTabs > 0
		? t("remoteCall.waitingTabs", { what, where, jobs: c.queue.ahead, tabs: c.queue.aheadTabs })
		: t("remoteCall.waiting", { what, where, jobs: c.queue.ahead });
}

function Bar({ value, max, other }: { value: number; max: number; other: number }) {
	const t = useTranslations("aiModels.status");
	const pct = max > 0 ? Math.min(100, (value / max) * 100) : 0;
	const otherPct = max > 0 ? Math.min(100 - pct, (other / max) * 100) : 0;
	const over = max > 0 && value + other > max;
	return (
		<div className="h-2 w-full rounded-full bg-gray-a4 overflow-hidden flex">
			<div className={`h-full ${over ? "bg-red-9" : "bg-primary"}`} style={{ width: `${pct}%` }} />
			<div className="h-full bg-primary/40" style={{ width: `${otherPct}%` }} title={t("otherTabsBar")} />
		</div>
	);
}

function EntryRow({ e, full }: { e: LedgerEntry; full: boolean }) {
	const t = useTranslations("aiModels.status");
	const { bytes: formatBytes, modelLabel } = useBrowserAiText();
	const bytes = e.ramBytes + e.vramBytes;
	const state =
		e.state === "loading"
			? t("entry.loading")
			: e.state === "ready"
				? t("entry.ready")
				: e.state === "evicting"
					? t("entry.unloading")
					: e.state === "error"
						? t("entry.failed")
						: "";
	// One copy per browser (lib/browser-ai/shared-models/): where this model lives.
	const where = e.remote ? (e.remote.where === "worker" ? t("where.worker") : t("where.otherTab")) : null;
	const sharing = e.sharing && (e.sharing.tabs > 0 || e.sharing.leases > 0 || e.sharing.keptForOthers) ? e.sharing : null;
	return (
		<div className="flex items-center gap-2 text-11px py-1">
			{e.state === "loading" || e.state === "evicting" ? (
				<Loader2 size={11} className="animate-spin text-text-muted shrink-0" />
			) : (
				<span className={`size-1.5 rounded-full shrink-0 ${e.state === "ready" ? "bg-emerald-9" : e.state === "error" ? "bg-red-9" : "bg-text-muted/40"}`} />
			)}
			<span className="font-medium text-text-primary truncate">{modelLabel(e.family, e.variant)}</span>
			<span className="text-text-muted">{state}</span>
			{where ? (
				<span className="text-text-muted ml-auto whitespace-nowrap" title={t("entry.loadedOnce")}>
					{t("entry.inWhere", { where })}
				</span>
			) : (
				<span className="text-text-muted ml-auto whitespace-nowrap">
					{formatBytes(bytes)}
					{!e.measured && bytes > 0 ? <span title={t("entry.estimatedTitle")}> {t("entry.estimated")}</span> : null}
					{e.vramBytes > 0 ? <span className="opacity-70"> · {t("entry.gpuBytes", { size: formatBytes(e.vramBytes) })}</span> : null}
					{sharing ? (
						<span
							className="opacity-70"
							title={t("entry.sharedTitle")}
						>
							{" · "}
							{sharing.tabs > 0
								? sharing.queued > 0
									? t("entry.sharedWithWaiting", { tabs: sharing.tabs, queued: sharing.queued })
									: t("entry.sharedWith", { tabs: sharing.tabs })
								: t("entry.keptForOthers")}
						</span>
					) : null}
				</span>
			)}
			{full && (
				<>
					<span className="text-text-muted w-16 text-right">{e.leases > 0 ? t("entry.inUse", { count: e.leases }) : ago(t, e.lastUsed)}</span>
					<button
						type="button"
						title={e.pinned ? t("entry.unpin") : t("entry.pin")}
						onClick={() => pin(e.family, !e.pinned)}
						className={`p-1 rounded hover:bg-background-tertiary ${e.pinned ? "text-primary" : "text-text-muted"}`}
					>
						{e.pinned ? <Pin size={12} /> : <PinOff size={12} />}
					</button>
					<button
						type="button"
						title={e.leases > 0 ? t("entry.cannotUnload") : t("entry.unloadNow")}
						disabled={e.leases > 0 || e.state === "unloaded"}
						onClick={() => void unload(e.family, { reason: "user" }).catch(() => {})}
						className="p-1 rounded text-text-muted hover:text-red-11 hover:bg-background-tertiary disabled:opacity-30"
					>
						<Trash2 size={12} />
					</button>
				</>
			)}
		</div>
	);
}

/**
 * The chip's card. Both bars that mount the chip (the automation bar and the
 * Director header) clip their contents, so a card that sits inside the bar
 * is cut off at the bar's edge and the click looks like it did nothing. The
 * card is portaled to the body and pinned above the chip instead; it needs
 * `openreel-editor` on its root for the theme tokens to resolve there.
 */
const ChipPopover: React.FC<{ anchor: HTMLElement | null; onClose: () => void }> = ({ anchor, onClose }) => {
	const [panel, setPanel] = useState<HTMLDivElement | null>(null);
	const [pos, setPos] = useState<{ bottom: number; right: number } | null>(null);
	const t = useTranslations("aiModels.status");

	useLayoutEffect(() => {
		if (!anchor) return;
		const place = () => {
			const r = anchor.getBoundingClientRect();
			setPos({
				bottom: Math.max(8, window.innerHeight - r.top + 8),
				right: Math.max(8, window.innerWidth - r.right),
			});
		};
		place();
		window.addEventListener("resize", place);
		window.addEventListener("scroll", place, true);
		return () => {
			window.removeEventListener("resize", place);
			window.removeEventListener("scroll", place, true);
		};
	}, [anchor]);

	useEffect(() => {
		const onDown = (ev: MouseEvent) => {
			const target = ev.target as Node | null;
			if (!target) return;
			if (panel?.contains(target) || anchor?.contains(target)) return;
			onClose();
		};
		const onKey = (ev: KeyboardEvent) => {
			if (ev.key === "Escape") onClose();
		};
		// Capture phase: the editor's shortcut handlers stop Escape on the way up.
		document.addEventListener("mousedown", onDown, true);
		document.addEventListener("keydown", onKey, true);
		return () => {
			document.removeEventListener("mousedown", onDown, true);
			document.removeEventListener("keydown", onKey, true);
		};
	}, [anchor, panel, onClose]);

	if (typeof document === "undefined" || !pos) return null;
	return createPortal(
		<div
			ref={setPanel}
			role="dialog"
			aria-label={t("inBrowserAi")}
			style={{ bottom: pos.bottom, right: pos.right }}
			className="openreel-editor fixed z-(--layer-ai-panel) w-80 max-w-[calc(100vw-2rem)] rounded-xl border border-border bg-background-secondary shadow-2xl p-3 text-text-primary"
		>
			<div className="flex items-center justify-between mb-2">
				<span className="text-1 font-semibold text-text-primary">{t("inBrowserAi")}</span>
				<button type="button" onClick={onClose} aria-label={t("close")} className="p-1 rounded text-text-muted hover:text-text-primary">
					<X size={12} />
				</button>
			</div>
			<BrowserAiStatus variant="card" />
		</div>,
		document.body,
	);
};

/**
 * What in-browser AI holds right now: models, bytes against the budget, memory
 * pressure and recent decisions. `chip` is a one-line summary that opens the
 * card; `card` is the compact read-only view; `full` adds controls.
 */
export const BrowserAiStatus: React.FC<{ variant?: BrowserAiStatusVariant; className?: string }> = ({
	variant = "card",
	className = "",
}) => {
	const { snapshot, probe } = useBrowserAi();
	const [open, setOpen] = useState(false);
	const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
	const preload = useSyncExternalStore(subscribePreloadStatus, getPreloadStatus, () => null);
	const t = useTranslations("aiModels.status");
	const { bytes: formatBytes, modelLabel } = useBrowserAiText();

	if (variant === "chip") {
		// The artifact has no model on this device: Claude answers (claude-plan-backend.ts).
		if (isClaudeArtifact()) return null;
		const resident = snapshot ? snapshot.resident.ramBytes + snapshot.resident.vramBytes : 0;
		const count = snapshot ? snapshot.entries.filter((e) => e.state === "ready" || e.state === "loading").length : 0;
		const pressure = snapshot?.pressure ?? "ok";
		return (
			<div className={`relative ${className}`}>
				<button
					ref={setAnchor}
					type="button"
					onClick={() => setOpen((v) => !v)}
					aria-expanded={open}
					title={t("chipTitle")}
					className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-border px-2 py-0.5 text-11px text-text-secondary hover:text-text-primary hover:border-primary/50 transition-colors"
				>
					<span className={`size-1.5 rounded-full ${dotClass(pressure)}`} />
					<Brain size={11} />
					<span>
						{count > 0 ? t("chipModels", { count, size: formatBytes(resident) }) : t("chip")}
						{pressure !== "ok" ? ` · ${t(`pressureShort.${pressure}`)}` : ""}
					</span>
				</button>
				{open && <ChipPopover anchor={anchor} onClose={() => setOpen(false)} />}
			</div>
		);
	}

	const full = variant === "full";
	if (!snapshot) {
		return <p className={`text-11px text-text-muted ${className}`}>{t("starting")}</p>;
	}
	const resident = snapshot.resident.ramBytes + snapshot.resident.vramBytes + snapshot.scratchBytes;
	const other = snapshot.otherRealms.ramBytes + snapshot.otherRealms.vramBytes;
	const budget = snapshot.budget;
	const live = snapshot.entries.filter((e) => e.state !== "unloaded");
	const latest = snapshot.notices.slice(-(full ? 5 : 1)).reverse();

	return (
		<div className={`flex flex-col gap-2 ${className}`}>
			<div className="flex items-center gap-2 text-11px text-text-muted">
				<span className={`size-1.5 rounded-full ${dotClass(snapshot.pressure)}`} />
				<span className="text-text-secondary">{t(`pressure.${snapshot.pressure}`)}</span>
				<span className="ml-auto">{snapshot.mode === "observe" ? t("modeNow.observe") : snapshot.mode === "soft" ? t("modeNow.soft") : t("modeNow.enforce")}</span>
			</div>
			{probe && <p className="text-11px text-text-muted truncate">{probeLine(t, probe)}</p>}
			<div>
				<div className="flex items-center justify-between text-11px text-text-muted mb-1">
					<span>
						{other > 0
							? t("loadedWithOthers", {
									size: formatBytes(resident),
									other: formatBytes(other),
									count: snapshot.otherRealms.count,
								})
							: t("loaded", { size: formatBytes(resident) })}
					</span>
					<span>
						{budget
							? budget.sharedPool
								? t("budgetShared", { ram: formatBytes(budget.ramBytes) })
								: t("budgetSplit", { ram: formatBytes(budget.ramBytes), vram: formatBytes(budget.vramBytes) })
							: t("budgetPending")}
					</span>
				</div>
				<Bar value={resident} max={budget?.ramBytes ?? 0} other={other} />
			</div>
			{probe && (
				<p className="text-11px text-text-muted">
					{t("memoryAbout", { size: formatBytes(probe.ramEstimate.bytes) })}
					{probe.ramEstimate.source !== "default"
						? ` ${t("memoryFrom", {
								source: SOURCE_KEY[probe.ramEstimate.source]
									? t(`sources.${SOURCE_KEY[probe.ramEstimate.source]}` as never)
									: probe.ramEstimate.source,
							})}`
						: ""}
					{probe.ramEstimate.atDeviceMemoryCap && probe.ramEstimate.source === "deviceMemory" ? t("chromeCap") : ""}
					{` · ${t("policyNow", { policy: t.has(`policies.${snapshot.policy}` as never) ? t(`policies.${snapshot.policy}` as never) : snapshot.policy })}`}
				</p>
			)}
			{live.length > 0 ? (
				<div className="divide-y divide-border/60">
					{live.map((e) => (
						<EntryRow key={e.family} e={e} full={full} />
					))}
				</div>
			) : (
				<p className="text-11px text-text-muted">{t("noModels")}</p>
			)}
			{!live.some((e) => e.family === "llm") && (
				<p className="text-11px text-text-muted">{preloadLine(t, preload)}</p>
			)}
			{(snapshot.sharing?.calls ?? []).map((c) => (
				<p key={c.id} className="text-11px text-text-secondary flex items-center gap-1.5">
					<Loader2 size={11} className="animate-spin text-text-muted shrink-0" />
					<span>{remoteCallLine(t, modelLabel(c.family, c.variant), c)}</span>
				</p>
			))}
			{full && (snapshot.others ?? []).some((o) => o.models.length > 0) && (
				<div className="text-11px text-text-muted">
					<p className="mb-0.5">{t("othersTitle")}</p>
					<ul className="flex flex-col gap-0.5">
						{(snapshot.others ?? []).flatMap((o) =>
							o.models.map((m) => (
								<li key={`${o.id}:${m.family}:${m.variant ?? ""}`} className="flex gap-2">
									<span className="truncate">{modelLabel(m.family as ModelFamily, m.variant)}</span>
									<span className="ml-auto whitespace-nowrap">
										{formatBytes(m.ramBytes + m.vramBytes)}
										{o.kind === "worker" ? ` · ${t("sharedWorker")}` : ""}
									</span>
								</li>
							)),
						)}
					</ul>
				</div>
			)}
			{latest.length > 0 && (
				<ul className="flex flex-col gap-1">
					{latest.map((n) => (
						<li key={n.at} className="text-11px text-text-secondary flex items-start gap-1.5">
							{n.kind === "evicted" ? null : <AlertTriangle size={11} className="text-amber-11 shrink-0 mt-0.5" />}
							<span>{n.message}</span>
						</li>
					))}
				</ul>
			)}
			{full && <AiWindowControls />}
			{full && <FullControls />}
		</div>
	);
};

const AI_WINDOW_SERVER_STATE: AiWindowState = {
	status: "closed",
	isolated: false,
	threads: null,
	measuredBytes: null,
	ledger: null,
	pressure: null,
	storage: null,
	since: null,
	error: null,
};

/**
 * The isolated AI window: a top-level page of our own origin with COOP/COEP,
 * where wllama gets threads and memory is measured. Offered on desktops that
 * can open a pop-up; the window itself and phones never see this.
 */
const AiWindowControls: React.FC = () => {
	const { probe } = useBrowserAi();
	const win = useSyncExternalStore(subscribeAiWindow, getAiWindow, () => AI_WINDOW_SERVER_STATE);
	const browserAi = useSettingsStore((s) => s.browserAi);
	const setBrowserAi = useSettingsStore((s) => s.setBrowserAi);
	const [clearing, setClearing] = useState(false);
	const t = useTranslations("aiModels.status.aiWindow");
	const { bytes: formatBytes } = useBrowserAiText();
	if (!probe || isAiWindowHost() || !aiWindowAvailable({ isMobile: probe.isMobile })) return null;

	const cores = Math.max(1, Math.min(probe.cores - 1, 8));
	const connected = win.status === "connected";
	const line = connected
		? [
				t("connected", { threads: win.threads ?? cores }),
				win.measuredBytes !== null ? t("using", { size: formatBytes(win.measuredBytes) }) : null,
				win.storage?.usageBytes ? t("cachedThere", { size: formatBytes(win.storage.usageBytes) }) : null,
			]
				.filter(Boolean)
				.join(", ")
		: win.status === "opening"
			? t("opening")
			: win.status === "lost"
				? (win.error ?? t("lost"))
				: t("notOpen", { threads: cores });

	return (
		<div className="mt-1 border-t border-border/60 pt-2 flex flex-col gap-1 text-11px">
			<div className="flex flex-wrap items-center gap-2">
				<span className="font-medium text-text-secondary">{t("title")}</span>
				{connected || win.status === "opening" ? (
					<button
						type="button"
						onClick={() => closeAiWindow()}
						className="rounded border border-border px-2 py-0.5 text-text-secondary hover:text-text-primary hover:border-primary/50"
					>
						{t("close")}
					</button>
				) : (
					<button
						type="button"
						onClick={() => openAiWindow()}
						className="rounded border border-border px-2 py-0.5 text-text-secondary hover:text-text-primary hover:border-primary/50"
					>
						{t("open")}
					</button>
				)}
				{browserAi && (
					<label className="flex items-center gap-1 text-text-muted ml-auto">
						{t("onStart")}
						<select
							value={browserAi.aiWindow}
							onChange={(e) => setBrowserAi({ ...browserAi, aiWindow: e.target.value as typeof browserAi.aiWindow })}
							className="rounded border border-border bg-background px-1.5 py-0.5 text-text-primary"
						>
							<option value="ask">{t("remindMe")}</option>
							<option value="always">{t("alwaysOffer")}</option>
							<option value="never">{t("never")}</option>
						</select>
					</label>
				)}
			</div>
			<p className="text-text-muted">{line}</p>
			{win.error && win.status === "closed" && <p className="text-amber-11">{win.error}</p>}
			{connected && (
				<div>
					<button
						type="button"
						disabled={clearing}
						onClick={() => {
							setClearing(true);
							void aiWindowCall("caches.clear")
								.then(() => aiWindowCall("storage.estimate"))
								.catch(() => null)
								.finally(() => setClearing(false));
						}}
						className="rounded border border-border px-2 py-0.5 text-text-secondary hover:text-red-11 hover:border-red-8/50 disabled:opacity-40"
					>
						{clearing ? t("clearing") : t("clearCaches")}
					</button>
				</div>
			)}
		</div>
	);
};

const FullControls: React.FC = () => {
	const { probe } = useBrowserAi();
	const [prefs, setPrefs] = useState(() => readLocalPrefs());
	const [storage, setStorage] = useState<StorageReport | null>(null);
	const [measuring, setMeasuring] = useState<number | null>(null);
	const [blocked, setBlocked] = useState(() => listBlocked());
	const [advanced, setAdvanced] = useState(false);
	const t = useTranslations("aiModels.status");
	const { bytes: formatBytes, modelLabel, num } = useBrowserAiText();

	useEffect(() => {
		void readStorageReport().then(setStorage);
	}, []);

	const update = useCallback((patch: Parameters<typeof writeLocalPrefs>[0]) => {
		setPrefs(writeLocalPrefs(patch));
	}, []);

	const measure = useCallback(async () => {
		if (!probe) return;
		setMeasuring(readStaircaseState().confirmedBytes);
		try {
			await measureNow(
				{
					isMobile: probe.isMobile,
					visible: true,
					pressure: "ok",
					anyLeaseActive: false,
					saveData: false,
					currentEstimateBytes: probe.ramEstimate.bytes,
				},
				(b) => setMeasuring(b),
			);
		} finally {
			setMeasuring(null);
		}
	}, [probe]);

	const staircase = readStaircaseState();

	return (
		<div className="mt-1 border-t border-border/60 pt-2 flex flex-col gap-2 text-11px">
			<div className="flex flex-wrap items-center gap-2">
				<label className="flex items-center gap-1 text-text-muted">
					{t("controls.mode")}
					<select
						value={prefs.mode}
						onChange={(e) => update({ mode: e.target.value as typeof prefs.mode })}
						className="rounded border border-border bg-background px-1.5 py-0.5 text-text-primary"
					>
						<option value="observe">{t("controls.observe")}</option>
						<option value="soft">{t("controls.soft")}</option>
						<option value="enforce">{t("controls.enforce")}</option>
					</select>
				</label>
				<label className="flex items-center gap-1 text-text-muted">
					{t("controls.policy")}
					<select
						value={prefs.policy}
						onChange={(e) => update({ policy: e.target.value as typeof prefs.policy })}
						className="rounded border border-border bg-background px-1.5 py-0.5 text-text-primary"
					>
						<option value="auto">{t("policies.auto")}</option>
						<option value="pin">{t("policies.pin")}</option>
						<option value="balanced">{t("policies.balanced")}</option>
						<option value="free">{t("policies.free")}</option>
					</select>
				</label>
				<button
					type="button"
					onClick={() => setAdvanced((v) => !v)}
					className="inline-flex items-center gap-1 text-text-muted hover:text-text-primary"
				>
					{t("controls.advanced")} <ChevronDown size={11} className={advanced ? "rotate-180" : ""} />
				</button>
			</div>
			{advanced && (
				<div className="flex flex-col gap-2">
					<div className="flex flex-wrap items-center gap-2">
						<label className="flex items-center gap-1 text-text-muted">
							{t("controls.ramBudget")}
							<input
								type="number"
								min={1}
								max={128}
								step={0.5}
								value={prefs.ramBudgetGb ?? ""}
								placeholder={t("controls.autoPlaceholder")}
								onChange={(e) => update({ ramBudgetGb: e.target.value ? Number(e.target.value) : null })}
								className="w-16 rounded border border-border bg-background px-1.5 py-0.5 text-text-primary"
							/>
						</label>
						<label className="flex items-center gap-1 text-text-muted">
							{t("controls.gpuBudget")}
							<input
								type="number"
								min={0}
								max={128}
								step={0.5}
								value={prefs.vramBudgetGb ?? ""}
								placeholder={t("controls.autoPlaceholder")}
								onChange={(e) => update({ vramBudgetGb: e.target.value ? Number(e.target.value) : null })}
								className="w-16 rounded border border-border bg-background px-1.5 py-0.5 text-text-primary"
							/>
						</label>
					</div>
					<div className="flex flex-wrap items-center gap-2 text-text-muted">
						<span>{t("controls.memoryTest", { result: staircaseLine(t, staircase, num) })}</span>
						<button
							type="button"
							disabled={measuring !== null || !probe || probe.isMobile}
							onClick={() => void measure()}
							className="rounded border border-border px-2 py-0.5 text-text-secondary hover:text-text-primary hover:border-primary/50 disabled:opacity-40"
						>
							{measuring !== null ? t("controls.measuring", { size: formatBytes(measuring) }) : t("controls.measure")}
						</button>
					</div>
					{storage && (
						<div className="flex flex-wrap items-center gap-2 text-text-muted">
							<span>
								{storage.quotaBytes !== null
									? t("controls.cachedOf", {
											size: storage.usageBytes !== null ? formatBytes(storage.usageBytes) : "?",
											quota: formatBytes(storage.quotaBytes),
										})
									: t("controls.cached", {
											size: storage.usageBytes !== null ? formatBytes(storage.usageBytes) : "?",
										})}
								{storage.persisted === false ? ` ${t("controls.mayEvict")}` : ""}
							</span>
							<button
								type="button"
								onClick={() =>
									void purgeModelCaches().then(() => readStorageReport().then(setStorage))
								}
								className="rounded border border-border px-2 py-0.5 text-text-secondary hover:text-red-11 hover:border-red-8/50"
							>
								{t("controls.clearCaches")}
							</button>
						</div>
					)}
					{blocked.length > 0 && (
						<div className="text-text-muted">
							{t("controls.pausedAfterCrash")}{" "}
							{blocked.map((b) => (
								<button
									key={`${b.family}:${b.variant ?? ""}`}
									type="button"
									onClick={() => {
										unblockFamily(b.family as ModelFamily, b.variant);
										setBlocked(listBlocked());
									}}
									className="underline mr-2"
									title={t("controls.allowAgain")}
								>
									{modelLabel(b.family as ModelFamily, b.variant)} ×
								</button>
							))}
						</div>
					)}
				</div>
			)}
		</div>
	);
};

export default BrowserAiStatus;
