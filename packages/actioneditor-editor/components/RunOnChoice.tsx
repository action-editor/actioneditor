"use client";

/**
 * "Run on" beside a task: the same settings as Settings → AI Models ("Where
 * work runs") and Settings → My GPU, read and written in place, so a pick
 * here shows there and the other way round (lib/browser-ai/run-on.ts).
 *
 * A choice that is not open yet stays in the list with what opens it: a free
 * account for a guest, a plan for cloud processing, the person's own GPU
 * machine on AWS. Picking it opens that, and the setting stays as it was.
 */

import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useEffect, useState } from "react";
import type { AccountRouteField } from "@/lib/browser-ai/account-route-fields";
import type { ThreeWay } from "@/lib/browser-ai/browser-ai-preference";
import {
	cloudFromCapabilities,
	type GpuRunOn as GpuTarget,
	gpuOptions,
	type RunOnContext,
	type RunOnOption,
	type RunOnUnlock,
	orderWithFirst,
	routeOptions,
	shownGpu,
	shownRoute,
	type TranscribePlace,
	transcribeOptions,
	type WorkRunOnContext,
	workRunOptions,
	workRunUp,
} from "@/lib/browser-ai/run-on";
import { pickedTranscribeMachine, pickTranscribeMachine, subscribeTranscribeMachines, transcribeMachines } from "@/lib/transcript/machine-pick";
import type { LinkedSpace } from "@/lib/node-link/browser-spaces";
import { formatRunOrder, type GenerationKind, pickRunner, RUN_ORDER_FIELD, runOrderFor, type WorkRunner } from "@/lib/compute/work-routes";
import { desktopBridge } from "@/lib/desktop/bridge";
import { nextJobPick, setNextJobPick, subscribeNextJobPicks } from "@/lib/compute/next-job-pick";
import type { Feature } from "@/lib/plan/grants";
import { requestSignup } from "@/lib/plan/upgrade-offers";
import { loadMachineConfig, setMachineRunJobs, subscribeMachineConfig } from "../services/gpu-machine";
import { useSettingsStore } from "../stores/settings-store";
import { useUIStore } from "../stores/ui-store";
import { SITE_CLOUD_LANES, type SiteCloudLane, siteGpuShown } from "@/lib/site/site-gpu";
import { useSiteCloudOffer, useSiteGpuOffer } from "../services/site-gpu-offer";
import { useTrialLeft } from "@/lib/plan/trial-meter";

type RouteField = Exclude<AccountRouteField, "nudenetCloud">;

const selectClass =
	"rounded-md border border-border bg-background px-1.5 py-0.5 text-10px text-text-primary focus:outline-none focus:border-primary/60 disabled:opacity-50";

/** The site's cloud lane behind a route, where a Run on menu offers it (lib/site/site-gpu.ts). */
const ROUTE_LANE: Partial<Record<RouteField, SiteCloudLane>> = { transcribeInBrowser: "transcribe" };

/**
 * Guest, cloud processing and "inside the desktop app or AWS editor", as the routes need them; with
 * a route, also whether the site offers its cloud for that work and the free credits left for it.
 */
export function useRunOnContext(field?: RouteField): RunOnContext {
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const features = useUIStore((s) => s.capabilities.features);
	const enforced = useUIStore((s) => s.capabilities.enforced);
	const cloud = cloudFromCapabilities(guest, { features, enforced });
	const lane = field ? ROUTE_LANE[field] : undefined;
	const offer = useSiteCloudOffer(lane ?? "transcribe");
	const creditsLeft = useTrialLeft(lane && !cloud && !guest ? SITE_CLOUD_LANES[lane] : undefined);
	const [onMachine, setOnMachine] = useState(false);
	useEffect(() => setOnMachine(desktopBridge() !== null), []);
	return { guest, cloud, onMachine, ...(lane ? { cloudShown: siteGpuShown(offer, cloud), creditsLeft } : {}) };
}

/** Open what a locked choice offers. */
export function useUnlock(feature: Feature, signupDetail?: string): (unlock: RunOnUnlock) => void {
	const openSettings = useSettingsStore((s) => s.openSettings);
	return useCallback(
		(unlock: RunOnUnlock) => {
			if (unlock === "signup") requestSignup(feature, "cloud", signupDetail);
			else if (unlock === "upgrade") openSettings("plan");
			else if (unlock === "local-ai") openSettings("local-ai");
			// A GPU machine and Hugging Face are both connected in Settings → My GPU.
			else openSettings("gpu-machine");
		},
		[feature, signupDetail, openSettings],
	);
}

type RunOnT = ReturnType<typeof useTranslations<"generate.runOn">>;

/** Option values whose label is shown from the messages (lib/browser-ai/run-on.ts keeps the English). */
const OPTION_KEYS: Record<string, "auto" | "cloud" | "cloudGpu" | "yourMachine" | "thisMachine" | "yourHuggingFace" | "connectOwn"> = {
	"connect-own": "connectOwn",
	auto: "auto",
	"box-first": "cloud",
	cloud: "cloudGpu",
	machine: "yourMachine",
	// A generation row's runners (WorkRunOn).
	desktop: "thisMachine",
	gpu: "yourMachine",
	huggingface: "yourHuggingFace",
	site: "cloudGpu",
};

/** The callers' task names, shown from the messages; an unknown one stays as passed. */
const TASK_KEYS: Record<string, "aiImages" | "imagesAndVideo" | "transcription" | "imageToVideo" | "imageEdits" | "streetInterviews" | "talkingScenes"> = {
	"AI images": "aiImages",
	"Images and video": "imagesAndVideo",
	Transcription: "transcription",
	"image-to-video": "imageToVideo",
	"image edits": "imageEdits",
	"street interviews": "streetInterviews",
	"talking scenes": "talkingScenes",
};

function taskText(t: RunOnT, task: string): string {
	const key = TASK_KEYS[task];
	return key ? t(`tasks.${key}`) : task;
}

function optionText<V extends string>(t: RunOnT, option: RunOnOption<V>, onMachine: boolean): string {
	const key = Object.hasOwn(OPTION_KEYS, option.value) ? OPTION_KEYS[option.value] : undefined;
	const label =
		option.value === "browser-first"
			? onMachine
				? t("options.thisMachine")
				: t("options.thisBrowser")
			: key
				? t(`options.${key}`)
				: option.label;
	return option.unlock ? t("withUnlock", { label, unlock: t(`unlock.${option.unlock}`) }) : label;
}

function ChoiceSelect<V extends string>({
	label,
	value,
	options,
	onPick,
	onUnlock,
	disabled,
	testId,
	onMachine = false,
	title,
}: {
	label: string;
	/** Instead of "the same setting as Settings → AI Models", for a pick that is not that setting. */
	title?: string;
	onMachine?: boolean;
	value: V;
	options: RunOnOption<V>[];
	onPick: (value: V) => void;
	onUnlock: (unlock: RunOnUnlock) => void;
	disabled?: boolean;
	testId?: string;
}) {
	const t = useTranslations("generate.runOn");
	return (
		<select
			aria-label={label}
			title={title ?? t("sameSetting", { label })}
			className={selectClass}
			value={value}
			disabled={disabled}
			data-testid={testId}
			onClick={(e) => e.stopPropagation()}
			onChange={(e) => {
				const picked = options.find((o) => o.value === e.target.value);
				if (!picked) return;
				if (picked.unlock) onUnlock(picked.unlock);
				else onPick(picked.value);
			}}
		>
			{options.map((option) => (
				<option key={option.value} value={option.value}>
					{optionText(t, option, onMachine)}
				</option>
			))}
		</select>
	);
}

/** The stored route for one kind of work, as the relay and this page read it. */
export function useRoute(field: RouteField): ThreeWay | undefined {
	return useSettingsStore((s) => s.browserAi?.[field]) as ThreeWay | undefined;
}

/**
 * One of the account's routes (Transcription, Vision index, …): Auto, this
 * browser or machine, or Cloud.
 */
export const RouteRunOn: React.FC<{
	field: RouteField;
	/** What the work is, for the select's name ("Transcription"). */
	task: string;
	/** The plan feature a guest's sign-up offer names. */
	feature?: Feature;
	disabled?: boolean;
	className?: string;
}> = ({ field, task, feature = "cloud_compute", disabled, className }) => {
	const t = useTranslations("generate.runOn");
	const ctx = useRunOnContext(field);
	const stored = useRoute(field);
	const taskName = taskText(t, task);
	const setRoutes = useSettingsStore((s) => s.setBrowserAiRoutes);
	const hasPref = useSettingsStore((s) => s.browserAi !== null);
	const unlock = useUnlock(feature, t("routeSignupDetail", { task: taskName }));
	// Outside the editor (no preference loaded) there is nothing to keep in step with.
	if (!hasPref && !ctx.guest) return null;
	return (
		<span className={`inline-flex items-center gap-1 ${className ?? ""}`} data-run-on={field}>
			<span className="text-10px text-text-muted">{t("runOn")}</span>
			<ChoiceSelect<ThreeWay>
				label={t("whereItRuns", { task: taskName })}
				onMachine={ctx.onMachine}
				value={shownRoute(stored, ctx)}
				options={routeOptions(ctx)}
				onPick={(value) => setRoutes({ [field]: value })}
				onUnlock={unlock}
				disabled={disabled}
				testId={`run-on-${field}`}
			/>
		</span>
	);
};

/** The person's linked machines that can transcribe, and the one picked, kept current. */
export function useTranscribeMachines(): { machines: LinkedSpace[]; picked: LinkedSpace | null } {
	const [state, setState] = useState<{ machines: LinkedSpace[]; picked: LinkedSpace | null }>({ machines: [], picked: null });
	useEffect(() => {
		const update = () => setState({ machines: transcribeMachines(), picked: pickedTranscribeMachine() });
		update();
		return subscribeTranscribeMachines(update);
	}, []);
	return state;
}

/**
 * "Run on" beside Transcribe: the account's Transcription route (Auto, this
 * browser, Cloud), and the person's own linked machines by name. A machine is
 * this browser's pick (lib/transcript/machine-pick.ts); picking anything else
 * clears it.
 */
export const TranscribeRunOn: React.FC<{
	disabled?: boolean;
	/** A file only this computer has: the cloud cannot fetch it. */
	cloudOff?: boolean;
	/** A phone: its browser cannot hold the speech model. */
	deviceOff?: boolean;
	className?: string;
}> = ({ disabled, cloudOff, deviceOff, className }) => {
	const t = useTranslations("generate.runOn");
	const field = "transcribeInBrowser";
	const ctx = useRunOnContext(field);
	const stored = useRoute(field);
	const { machines, picked } = useTranscribeMachines();
	const setRoutes = useSettingsStore((s) => s.setBrowserAiRoutes);
	const hasPref = useSettingsStore((s) => s.browserAi !== null);
	const task = taskText(t, "Transcription");
	const unlock = useUnlock("cloud_compute", t("routeSignupDetail", { task }));
	// Outside the editor (no preference loaded) only a linked machine can be picked.
	if (!hasPref && !ctx.guest && machines.length === 0) return null;
	const options = transcribeOptions(ctx, machines, { cloudOff, deviceOff });
	const route = deviceOff ? "box-first" : cloudOff ? "browser-first" : shownRoute(stored, ctx);
	const label = t("whereItRuns", { task });
	return (
		<span className={`inline-flex items-center gap-1 ${className ?? ""}`} data-run-on={field}>
			<span className="text-10px text-text-muted">{t("runOn")}</span>
			<ChoiceSelect<TranscribePlace>
				label={label}
				title={picked ? label : undefined}
				onMachine={ctx.onMachine}
				value={picked ? `machine:${picked.nodeId}` : route}
				options={options}
				onPick={(value) => {
					if (value.startsWith("machine:")) {
						pickTranscribeMachine(value.slice("machine:".length));
						return;
					}
					pickTranscribeMachine(null);
					// On a phone or for a local file there is one other place, which is not a change of the account's setting.
					if (hasPref && !deviceOff && !cloudOff) setRoutes({ [field]: value as ThreeWay });
				}}
				onUnlock={unlock}
				disabled={disabled}
				testId={`run-on-${field}`}
			/>
		</span>
	);
};

/** The connected machine and its switch, kept current with Settings → My GPU. */
export function useMachineState(): { connected: boolean; runsJobs: boolean } {
	const read = () => {
		const config = loadMachineConfig();
		return { connected: config !== null, runsJobs: config !== null && config.runJobs !== false };
	};
	const [state, setState] = useState(read);
	useEffect(() => {
		const update = () =>
			setState((prev) => {
				const next = read();
				return prev.connected === next.connected && prev.runsJobs === next.runsJobs ? prev : next;
			});
		update();
		return subscribeMachineConfig(update);
	}, []);
	return state;
}

/**
 * The job kinds Local AI runs now (desktop app, Settings → Local AI), [] when
 * it is off or this is not the desktop app. Asked when mounted, every 15 s
 * and when the window gets focus: a checklist row can turn ready while the
 * panel is open, and the app keeps its own answer fresh for half a minute.
 */
export function useLocalAiKinds(): readonly string[] {
	const [kinds, setKinds] = useState<readonly string[]>([]);
	useEffect(() => {
		const localAi = desktopBridge()?.localAi;
		if (!localAi) return;
		let live = true;
		const read = async () => {
			let next: string[] = [];
			try {
				const answer = await localAi.machine();
				if (answer.ok) next = answer.kinds;
			} catch {
				// An app mid-restart: treat as off until the next ask.
			}
			if (!live) return;
			setKinds((prev) => (prev.length === next.length && prev.every((k, i) => k === next[i]) ? prev : next));
		};
		void read();
		const timer = window.setInterval(() => void read(), 15_000);
		const onFocus = () => void read();
		window.addEventListener("focus", onFocus);
		return () => {
			live = false;
			window.clearInterval(timer);
			window.removeEventListener("focus", onFocus);
		};
	}, []);
	return kinds;
}

/**
 * AI images and video: a cloud GPU or the person's own GPU machine. The same
 * switch as Settings → My GPU's "Use it for AI images and video".
 */
export const GpuRunOn: React.FC<{
	task: string;
	disabled?: boolean;
	className?: string;
	/** Told after a pick, with where the work will now go. */
	onChange?: (value: GpuTarget) => void;
}> = ({ task, disabled, className, onChange }) => {
	const t = useTranslations("generate.runOn");
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const machine = useMachineState();
	const unlock = useUnlock("comfy", t("gpuSignupDetail"));
	const value = shownGpu({ machineConnected: machine.connected, machineRunsJobs: machine.runsJobs });
	return (
		<span className={`inline-flex items-center gap-1 ${className ?? ""}`} data-run-on="gpu">
			<span className="text-10px text-text-muted">{t("runOn")}</span>
			<ChoiceSelect<GpuTarget>
				label={t("whereItRuns", { task: taskText(t, task) })}
				value={value}
				options={gpuOptions({ guest, machineConnected: machine.connected })}
				onPick={(next) => {
					if (next === value) return;
					void setMachineRunJobs(next === "machine", { guest }).then(() => onChange?.(next));
				}}
				onUnlock={unlock}
				disabled={disabled}
				testId="run-on-gpu"
			/>
		</span>
	);
};

/**
 * Where a "Your GPU machine" choice leads before one is connected:
 * Settings → My GPU, where its address and key go.
 */
export const GpuMachinePitch: React.FC<{ task: string; className?: string }> = ({ task, className }) => {
	const t = useTranslations("generate.runOn");
	const openSettings = useSettingsStore((s) => s.openSettings);
	return (
		<div
			className={`rounded-xl border border-border bg-background-secondary/60 p-4 space-y-2 ${className ?? ""}`}
			data-testid="gpu-machine-pitch"
		>
			<p className="text-2 font-semibold text-text-primary">{t("pitch.title", { task: taskText(t, task) })}</p>
			<p className="text-11px text-text-muted">{t("pitch.body")}</p>
			<div className="flex flex-wrap gap-2">
				<button
					type="button"
					className="text-11px rounded-md bg-primary px-2.5 py-1 font-medium text-primary-foreground hover:bg-primary/90"
					onClick={() => openSettings("gpu-machine")}
				>
					{t("pitch.connect")}
				</button>
			</div>
		</div>
	);
};

/**
 * Whether the person's Hugging Face takes this machine kind now: connected (on the account, or in
 * this browser for a guest) and run by the studio Space. Asked when mounted and on window focus,
 * so connecting it in Settings shows here once the person comes back.
 */
export function useHfTakes(machineKind: string): boolean {
	const [up, setUp] = useState(false);
	useEffect(() => {
		let live = true;
		const read = () => {
			void import("../services/hf-studio-runner")
				.then(async ({ forgetHfStudioReady, hfStudioReady, hfStudioTakes }) => {
					if (!hfStudioTakes(machineKind)) return false;
					forgetHfStudioReady();
					return hfStudioReady();
				})
				.then((ok) => {
					if (live) setUp(ok);
				})
				.catch(() => undefined);
		};
		read();
		window.addEventListener("focus", read);
		return () => {
			live = false;
			window.removeEventListener("focus", read);
		};
	}, [machineKind]);
	return up;
}

/**
 * Where a job of generation row `kind` (machine kind `machineKind`) goes from this tab now, by the
 * same rule as gpu-machine.ts routedMachine: the row's first runner that is up, else the site.
 */
export function useWorkRoute(
	kind: GenerationKind,
	machineKind: string,
): { runner: WorkRunner; ctx: WorkRunOnContext; order: WorkRunner[]; nextPick: WorkRunner | null } {
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const features = useUIStore((s) => s.capabilities.features);
	const enforced = useUIStore((s) => s.capabilities.enforced);
	const pref = useSettingsStore((s) => s.browserAi);
	const localKinds = useLocalAiKinds();
	const machine = useMachineState();
	const hfUp = useHfTakes(machineKind);
	const [inDesktopApp, setInDesktopApp] = useState(false);
	useEffect(() => setInDesktopApp(Boolean(desktopBridge()?.localAi)), []);
	const cloud = cloudFromCapabilities(guest, { features, enforced });
	const siteGpu = siteGpuShown(useSiteGpuOffer(), cloud);
	const creditsLeft = useTrialLeft(!cloud && !guest ? SITE_CLOUD_LANES.comfy : undefined);
	const ctx: WorkRunOnContext = {
		guest,
		cloud,
		siteGpu,
		creditsLeft,
		desktopUp: localKinds.includes(machineKind),
		inDesktopApp,
		machineConnected: machine.connected,
		hfUp,
	};
	// A row not set leaves My GPU out while its "Use it for AI images and video" box is off.
	const order = runOrderFor(kind, pref, { gpuRunsJobs: machine.runsJobs || !machine.connected });
	// "Just the next job" (lib/compute/next-job-pick.ts) wins for the job it is waiting for.
	const nextPick = useNextJobPick(kind);
	return { runner: nextPick ?? pickRunner(order, workRunUp(ctx)), ctx, order, nextPick };
}

/** The runner picked for the row's next job only, kept current. */
export function useNextJobPick(kind: GenerationKind): WorkRunner | null {
	const [pick, setPick] = useState<WorkRunner | null>(() => nextJobPick(kind));
	useEffect(() => {
		const update = () => setPick(nextJobPick(kind));
		update();
		return subscribeNextJobPicks(update);
	}, [kind]);
	return pick;
}

/**
 * "Run on" for a generation row (images, image edits, video, talking scenes, street interviews):
 * this computer, the person's GPU machine, their Hugging Face or the cloud GPU. Shows where the job
 * goes now. A pick under "Always" puts that runner first in the row, the same row as Settings → AI
 * Models → "Where work runs"; a pick under "Just the next job" sends only the row's next job there
 * and leaves the row as it was (lib/compute/next-job-pick.ts), and the menu says so until that job
 * starts.
 */
export const WorkRunOn: React.FC<{
	kind: GenerationKind;
	/** The machine job kind (txt2img, image_edit, i2v, interview…), for what each runner takes. */
	machineKind: string;
	task: string;
	disabled?: boolean;
	className?: string;
}> = ({ kind, machineKind, task, disabled, className }) => {
	const t = useTranslations("generate.runOn");
	const { runner, ctx, order, nextPick } = useWorkRoute(kind, machineKind);
	const setRoutes = useSettingsStore((s) => s.setBrowserAiRoutes);
	const unlock = useUnlock("comfy", t("gpuSignupDetail"));
	const options = workRunOptions(kind, ctx);
	const label = t("whereItRuns", { task: taskText(t, task) });
	const value = nextPick ? `next:${nextPick}` : `row:${runner}`;
	return (
		<span className={`inline-flex items-center gap-1 ${className ?? ""}`} data-run-on={`work-${kind}`} data-runner={runner}>
			<span className="text-10px text-text-muted">{t("runOn")}</span>
			<select
				aria-label={label}
				title={t("sameSetting", { label })}
				className={selectClass}
				value={value}
				disabled={disabled}
				data-testid={`run-on-${kind}`}
				onClick={(e) => e.stopPropagation()}
				onChange={(e) => {
					const [scope, picked] = e.target.value.split(":") as ["row" | "next" | "clear", WorkRunner];
					if (scope === "clear") {
						setNextJobPick(kind, null);
						return;
					}
					const option = options.find((o) => o.value === picked);
					if (!option) return;
					if (option.unlock) {
						unlock(option.unlock);
						return;
					}
					if (scope === "next") {
						setNextJobPick(kind, picked);
						return;
					}
					setNextJobPick(kind, null);
					if (picked === runner && !nextPick) return;
					setRoutes({ [RUN_ORDER_FIELD[kind]]: formatRunOrder(orderWithFirst(kind, order, picked)) });
				}}
			>
				<optgroup label={t("always")}>
					{options.map((option) => (
						<option key={`row:${option.value}`} value={`row:${option.value}`}>
							{optionText(t, option, ctx.inDesktopApp)}
						</option>
					))}
				</optgroup>
				<optgroup label={t("nextJobOnly")}>
					{options
						.filter((option) => !option.unlock)
						.map((option) => (
							<option key={`next:${option.value}`} value={`next:${option.value}`}>
								{t("nextJobOption", { label: optionText(t, option, ctx.inDesktopApp) })}
							</option>
						))}
					{nextPick && <option value="clear:">{t("nextJobClear")}</option>}
				</optgroup>
			</select>
		</span>
	);
};
