"use client";

import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import {
	Check,
	ChevronDown,
	ChevronRight,
	Download,
	Eye,
	Folder,
	History,
	ImageIcon,
	Images,
	Loader2,
	Plus,
	Sparkles,
	X,
} from "lucide-react";
import type { ReactNode } from "react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useFormatter, useTranslations } from "use-intl";
import { isHttpStillUrl } from "@/lib/ai-content/chain";
import { applyOpenPipelineBrandToPrompt } from "../stores/pipeline-brand-guide-store";
import {
	COMPOSE_MAX_IMAGES,
	COMPOSE_SIZE_PRESETS,
	composePresetId,
	frameExtendNote,
	frameExtendPlan,
	snapComposeSize,
} from "@/lib/image/compose";
import { sizeKeyFromPixels } from "@/lib/bulk-generate/row-templates";
import {
	GENERATE_PANEL_MAX_COUNT,
	type GeneratedStill,
	type ImageShape,
	keptStillsFromResult,
} from "@/lib/image/gen";
import { seedFromText } from "@/lib/image/seed";
import { getEditorHost } from "@/packages/editor-host";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { isMcpJobCancelled } from "@/lib/mcp/job-cancelled";
import { saveBlobToComputer } from "../services/save-to-computer";
import { machineRunGoing, useGenerateImageStore } from "../stores/generate-image-store";
import { toast } from "../stores/notification-store";
import {
	GENERATE_VIDEO_IMAGE_HOST_ID,
	useGenerateVideoStore,
} from "../stores/generate-video-store";
import { useUIStore } from "../stores/ui-store";
import { LibraryFolderTree } from "./LibraryFolderTree";
import { LibraryImageTree } from "./LibraryImageTree";
import {
	SourceFilePreviewDialog,
	openSourcePreview,
	type SourcePreviewSession,
} from "./SourceFilePreviewDialog";
import {
	defaultLibraryFolderPick,
	formatLibraryFolderLabel,
	generatedImageNeedsCopy,
	isLibraryFolderRoot,
	type LibraryFolderPick,
	sameLibraryFolderPick,
} from "./library-folder-pick";
import {
	generatedStillFileName,
	saveBlobToLibraryFolder,
	saveStillsToLibraryFolder,
} from "./save-stills-to-folder";
import { machineForKind, runMachineJob } from "../services/gpu-machine";
import { useWorkRoute, WorkRunOn } from "../components/RunOnChoice";
import { recordMachinePrompt, recordMachinePromptSeed } from "../services/machine-prompt-history";
import { machineCaptionKey } from "../services/machine-still";
import { SeedField } from "./SeedField";
import { RunLater, scheduleToolCallLater } from "./RunLater";
import { addLocalScheduled } from "../services/local-scheduled-work";
import { GPU_IMAGE_KIND, GPU_JOB_KIND } from "../services/local-scheduled-runners";
import { cancelMcpJob } from "./cancel-mcp-job";
import { useMcpJobProgress } from "./use-mcp-job-progress";
import { FeatureLockBadge } from "./feature-lock";

/** Where a picture is made from the Claude artifact, which has no GPU of ours to ask. */
const ARTIFACT_IMAGE_SITES = [
	{ name: "Higgsfield", href: "https://higgsfield.ai" },
	{ name: "HeyGen", href: "https://www.heygen.com" },
] as const;

type PromptHistoryRow = {
	id: string;
	prompt: string;
	style: string | null;
	shape: ImageShape | null;
	imageCount: number;
	seed?: number | null;
	createdAt: string;
	outputs?: Array<{
		url: string;
		mediaId: string | null;
		jobId: string;
		createdAt: string;
		seed?: number | null;
		filingFailed?: { folderId: string; error: string };
	}>;
};

type Phase = "draft" | "generating" | "save";
type GenMode = "text" | "refs";

/**
 * The "Save to" pick, sent with the job so the server files the result even
 * when this panel is closed before it finishes. Only a My Files folder can be
 * filed that way (lib/storage/generated-save-to.ts); other picks are copied here.
 */
function jobSaveTo(pick: LibraryFolderPick): { saveTo?: { provider: "SharedStorage"; folderId: string } } {
	if (pick.provider !== "SharedStorage" || isLibraryFolderRoot(pick)) return {};
	return { saveTo: { provider: "SharedStorage", folderId: pick.folderId } };
}

/** Whether the job's `savedTo` says it filed into the folder picked now. */
function serverFiledInto(filedTo: unknown, pick: LibraryFolderPick): boolean {
	if (!filedTo || typeof filedTo !== "object") return false;
	const { provider, folderId, status } = filedTo as {
		provider?: unknown;
		folderId?: unknown;
		status?: unknown;
	};
	return status === "filed" && provider === pick.provider && folderId === pick.folderId;
}

/** The folder and reason when the job could not file into its My Files folder. */
function serverFilingFailed(
	filedTo: unknown,
): { folderId: string; error: string } | null {
	if (!filedTo || typeof filedTo !== "object") return null;
	const { status, folderId, error } = filedTo as {
		status?: unknown;
		folderId?: unknown;
		error?: unknown;
	};
	if (status !== "failed" || typeof folderId !== "string") return null;
	return { folderId, error: typeof error === "string" ? error : "" };
}

function shapeForSize(width: number, height: number): ImageShape {
	if (width === height) return "square";
	return height > width ? "portrait" : "landscape";
}

function sizeForShape(shape: ImageShape): { width: number; height: number } {
	if (shape === "portrait") return { width: 768, height: 1344 };
	if (shape === "landscape") return { width: 1344, height: 768 };
	return { width: 1024, height: 1024 };
}

function addRefUrls(prev: string[], incoming: string[]): string[] {
	const next = [...prev];
	for (const raw of incoming) {
		if (!isHttpStillUrl(raw) || next.includes(raw)) continue;
		if (next.length >= COMPOSE_MAX_IMAGES) break;
		next.push(raw.trim());
	}
	return next;
}

function CollapseSection({
	title,
	open,
	onToggle,
	summary,
	action,
	children,
}: {
	title: string;
	open: boolean;
	onToggle: () => void;
	summary: ReactNode;
	action?: ReactNode;
	children?: ReactNode;
}) {
	return (
		<div className="rounded-lg border border-border bg-background overflow-hidden">
			<div className="flex items-center gap-1 pr-1">
				<button
					type="button"
					onClick={onToggle}
					className="flex-1 min-w-0 px-3 py-2 flex items-center gap-2 text-left hover:bg-background-tertiary"
				>
					{open ? (
						<ChevronDown size={12} className="text-text-muted shrink-0" />
					) : (
						<ChevronRight size={12} className="text-text-muted shrink-0" />
					)}
					<span className="text-10px font-semibold uppercase tracking-wider text-text-muted shrink-0">
						{title}
					</span>
					<div className="min-w-0 flex-1 flex items-center justify-end gap-1.5">
						{summary}
					</div>
				</button>
				{action}
			</div>
			{open ? <div className="px-2 pb-2">{children}</div> : null}
		</div>
	);
}

/** Put generated stills on disk; one still opens a save dialog, several download. */
async function saveStillsToComputer(
	stills: readonly { url: string }[],
	prompt: string,
): Promise<void> {
	for (let i = 0; i < stills.length; i += 1) {
		const blob = await fetch(stills[i].url).then((r) => r.blob());
		await saveBlobToComputer(blob, generatedStillFileName(prompt, blob.type, i, stills.length), {
			ask: stills.length === 1,
		});
	}
}

export function GenerateImagePanel({
	isOpen,
	onClose,
	inShell = false,
}: {
	isOpen: boolean;
	onClose: () => void;
	/** Parent dialog owns the chrome. Skip this panel's own Dialog. */
	inShell?: boolean;
}) {
	const t = useTranslations("generate.image");
	const tDialogs = useTranslations("editorDialogs.scheduledWork");
	const format = useFormatter();
	const useAction = useGenerateImageStore((s) => s.useAction);
	const requestedMode = useGenerateImageStore((s) => s.mode);
	const embedWithVideo = useGenerateImageStore((s) => s.embedWithVideo);
	const videoOpen = useGenerateVideoStore((s) => s.isOpen);
	const [embedHost, setEmbedHost] = useState<HTMLElement | null>(null);

	const [mode, setMode] = useState<GenMode>("text");
	const [prompt, setPrompt] = useState("");
	const [style, setStyle] = useState("");
	const [shape, setShape] = useState<ImageShape>("square");
	const [count, setCount] = useState(1);
	const [refUrls, setRefUrls] = useState<string[]>([]);
	const [backgroundUrl, setBackgroundUrl] = useState<string | null>(null);
	const [width, setWidth] = useState(1024);
	const [height, setHeight] = useState(1024);
	/** From images edits at the photo’s own size until a target frame is chosen. */
	const [matchPhoto, setMatchPhoto] = useState(true);
	const [removeBackground, setRemoveBackground] = useState(false);
	const [backgroundNote, setBackgroundNote] = useState<string | null>(null);
	const [customWidth, setCustomWidth] = useState("1024");
	const [customHeight, setCustomHeight] = useState("1024");
	const [sourceSize, setSourceSize] = useState<{
		width: number;
		height: number;
	} | null>(null);
	const [history, setHistory] = useState<PromptHistoryRow[]>([]);
	const [historyOpen, setHistoryOpen] = useState(true);
	const [phase, setPhase] = useState<Phase>("draft");
	const [jobId, setJobId] = useState<string | null>(null);
	const [stills, setStills] = useState<GeneratedStill[]>([]);
	const [replay, setReplay] = useState<{
		jobId: string;
		displayPrompt: string;
		width?: number;
		height?: number;
	} | null>(null);
	// Blank: a new random seed each time. A number stays until it is cleared.
	const [seedText, setSeedText] = useState("");
	const [seedOpen, setSeedOpen] = useState(false);
	/** The seed the last finished picture (a batch's first) was drawn with, when the runner said. */
	const [lastSeed, setLastSeed] = useState<number | null>(null);
	/** Where lastSeed came from: the run just made, a prompt picked from the list, or a past picture opened. */
	const [lastSeedFrom, setLastSeedFrom] = useState<"run" | "prompt" | "picture">("run");
	const [error, setError] = useState<string | null>(null);
	const [submitting, setSubmitting] = useState(false);
	// Where the job goes, as machineForKind decides it: the first of this computer's Local AI, My GPU,
	// the person's Hugging Face and the site that the row ("Where work runs") puts first and is up.
	const route = useWorkRoute(mode === "refs" ? "imageEdit" : "imageGen", mode === "refs" ? "image_edit" : "txt2img");
	const onLocalAi = route.runner === "desktop";
	const onOwnMachine = route.runner !== "site";
	const [saving, setSaving] = useState(false);
	const [saved, setSaved] = useState(false);
	const [usedUrl, setUsedUrl] = useState<string | null>(null);
	/**
	 * The shown stills' job asked the server to file them into a My Files
	 * folder and it could not. They are safe at the top of My Files; the panel
	 * offers to try again rather than copying them a second time itself.
	 */
	const [filing, setFiling] = useState<{
		jobId: string;
		folderId: string;
		error: string;
	} | null>(null);
	const [refiling, setRefiling] = useState(false);

	const [dest, setDest] = useState<LibraryFolderPick>(defaultLibraryFolderPick);
	const [refsOpen, setRefsOpen] = useState(true);
	const [libraryPreview, setLibraryPreview] =
		useState<SourcePreviewSession | null>(null);
	const [destOpen, setDestOpen] = useState(false);
	const destRef = useRef(dest);
	destRef.current = dest;

	// A guest has no folder anywhere: a still stays in the project library on this device.
	const keepsOnDevice = useUIStore((s) => s.sessionMode === "guest");
	const jobProgress = useMcpJobProgress(jobId, { typicalMs: 3 * 60_000 });
	// A run on the person's own compute: its progress line and its stop live in the store, so the
	// run outlives this window. Closed while it runs, the window shows it again when it opens.
	const machineRun = useGenerateImageStore((s) => s.machineRun);
	const setMachineRun = useGenerateImageStore((s) => s.setMachineRun);
	const machineCaption = machineRun?.status === "running" ? machineRun.caption : null;
	// Whether this window is on screen now: a run that ends while it is not leaves its result for the next open.
	const showingRef = useRef(false);
	useEffect(() => {
		showingRef.current = isOpen;
		return () => {
			showingRef.current = false;
		};
	}, [isOpen]);
	const composeSize = snapComposeSize(width, height);
	const preset = composePresetId(composeSize.width, composeSize.height);

	const destNeedsCopy = useCallback(
		(folder: LibraryFolderPick) =>
			generatedImageNeedsCopy(folder, "cloud"),
		[],
	);

	const saveToDest = useCallback(
		async (folder: LibraryFolderPick, images: GeneratedStill[]) => {
			if (images.length === 0) return;
			if (!destNeedsCopy(folder)) {
				setSaved(true);
				return;
			}
			setSaving(true);
			setError(null);
			try {
				await saveStillsToLibraryFolder({
					stills: images,
					dest: folder,
					prompt,
				});
				setSaved(true);
			} catch (e) {
				setError(e instanceof Error ? e.message : t("errors.couldNotSave"));
				setSaved(false);
			} finally {
				setSaving(false);
			}
		},
		[destNeedsCopy, prompt, t],
	);

	const showStills = useCallback(
		(images: GeneratedStill[], filedTo?: unknown, jobId?: string) => {
			setStills(images);
			setPhase("save");
			setDestOpen(true);
			setFiling(null);
			// The job already filed them into this folder; a second copy would
			// leave two of each.
			if (serverFiledInto(filedTo, destRef.current)) {
				setSaved(true);
				return;
			}
			const failed = serverFilingFailed(filedTo);
			if (failed && jobId && jobSaveTo(destRef.current).saveTo) {
				setSaved(false);
				setFiling({ jobId, ...failed });
				return;
			}
			void saveToDest(destRef.current, images);
		},
		[saveToDest],
	);

	const loadHistory = useCallback(async () => {
		// A guest has no history on the server, and asking would open the sign-up prompt unasked.
		if (!getEditorHost().libraries.account) return;
		const res = await fetch("/api/ai-content/generate-image", {
			credentials: "include",
		});
		if (!res.ok) return;
		const json = (await res.json()) as { history?: PromptHistoryRow[] };
		setHistory(json.history ?? []);
	}, []);

	useEffect(() => {
		if (!isOpen) return;
		setPhase("draft");
		setJobId(null);
		setStills([]);
		setError(null);
		setSaved(false);
		setUsedUrl(null);
		setLibraryPreview(null);
		setMode(requestedMode);
		void loadHistory();
	}, [isOpen, loadHistory, requestedMode]);

	// A run on the person's own compute that went on while the window was closed: show where it is,
	// or what it made, once. After the reset above, which runs first.
	useEffect(() => {
		if (!isOpen || !machineRun) return;
		if (machineRun.status === "running") {
			setPhase("generating");
			setSubmitting(true);
			return;
		}
		if (machineRun.seen) return;
		setMachineRun({ ...machineRun, seen: true });
		setSubmitting(false);
		if (machineRun.status === "failed") {
			setError(machineRun.error);
			setPhase("draft");
			return;
		}
		setLastSeed(machineRun.seed);
		setLastSeedFrom("run");
		if (machineRun.onDevice) {
			showStills(machineRun.stills);
			return;
		}
		setStills(machineRun.stills);
		setPhase("save");
		setDestOpen(true);
		setFiling(null);
		setSaved(true);
	}, [isOpen, machineRun, setMachineRun, showStills]);

	useLayoutEffect(() => {
		if (!isOpen || !videoOpen || !embedWithVideo) {
			setEmbedHost(null);
			return;
		}
		setEmbedHost(document.getElementById(GENERATE_VIDEO_IMAGE_HOST_ID));
	}, [isOpen, videoOpen, embedWithVideo]);

	useEffect(() => {
		if (!jobId) return;
		if (jobProgress.job?.failed) {
			if (!isMcpJobCancelled(jobProgress.job.error)) {
				setError(jobProgress.job.error || t("errors.generateFailed"));
			}
			setJobId(null);
			setPhase("draft");
			setSubmitting(false);
			return;
		}
		if (!jobProgress.job?.done) return;
		const kept = keptStillsFromResult(jobProgress.job.result);
		if (kept.length === 0 && jobProgress.job.url) {
			kept.push({
				url: jobProgress.job.url,
				mediaId: jobProgress.job.mediaId,
			});
		}
		if (kept.length === 0) {
			setError(t("errors.finishedWithoutImage"));
			setPhase("draft");
		} else {
			const result = jobProgress.job.result as
				| {
						backgroundRemoved?: boolean;
						generationRecipe?: { seed?: number; width?: number; height?: number };
						savedTo?: unknown;
				  }
				| undefined;
			const removed = result?.backgroundRemoved;
			const recipe = result?.generationRecipe;
			if (recipe && Number(recipe.seed) > 0) {
				setLastSeed(Number(recipe.seed));
				setLastSeedFrom("run");
				setReplay({
					jobId,
					displayPrompt: prompt,
					width: recipe.width,
					height: recipe.height,
				});
			} else {
				setReplay(null);
			}
			setBackgroundNote(
				removeBackground && removed === false
					? t("errors.backgroundNotRemoved")
					: null,
			);
			showStills(kept, result?.savedTo, jobId);
		}
		setJobId(null);
		setSubmitting(false);
		void loadHistory();
	}, [jobId, jobProgress.job, loadHistory, prompt, showStills, t]);

	const applySize = (w: number, h: number) => {
		const snapped = snapComposeSize(w, h);
		setMatchPhoto(false);
		setWidth(snapped.width);
		setHeight(snapped.height);
		setShape(shapeForSize(snapped.width, snapped.height));
		setCustomWidth(String(snapped.width));
		setCustomHeight(String(snapped.height));
	};

	useEffect(() => {
		const url = backgroundUrl || refUrls[0];
		if (!url) {
			setSourceSize(null);
			return;
		}
		const img = new Image();
		img.onload = () =>
			setSourceSize({ width: img.naturalWidth, height: img.naturalHeight });
		img.src = url;
	}, [backgroundUrl, refUrls]);

	const setTextMode = () => setMode("text");
	const setRefsMode = () => {
		if (mode !== "refs") {
			const sized = sizeForShape(shape);
			setWidth(sized.width);
			setHeight(sized.height);
			setRefsOpen(true);
		}
		setMode("refs");
	};
	const toggleRefUrl = (url: string) => {
		if (url === backgroundUrl) return;
		setRefUrls((prev) =>
			prev.includes(url)
				? prev.filter((u) => u !== url)
				: addRefUrls(prev, [url]),
		);
	};

	const addRefUrlBatch = (urls: string[]) => {
		setRefUrls((prev) =>
			addRefUrls(
				prev,
				urls.filter((url) => url !== backgroundUrl),
			),
		);
	};

	const chooseBackground = (url: string) => {
		setBackgroundUrl((prev) => (prev === url ? null : url));
		setRefUrls((prev) => prev.filter((item) => item !== url));
		setMatchPhoto(true);
	};

	/** From images: what /api/ai-content/compose and ai_content_compose_still take. */
	const { seed: typedSeed, wrong: seedWrong } = seedFromText(seedText);

	const composeBody = () => ({
		prompt: applyOpenPipelineBrandToPrompt(prompt.trim()),
		images: refUrls,
		...(backgroundUrl ? { backgroundImage: backgroundUrl } : {}),
		keepScene: true,
		...(matchPhoto
			? {}
			: {
					targetWidth: composeSize.width,
					targetHeight: composeSize.height,
				}),
		...(removeBackground ? { removeBackground: true } : {}),
		...(typedSeed ? { seed: typedSeed } : {}),
		...jobSaveTo(destRef.current),
	});

	const generate = async () => {
		if (!prompt.trim()) {
			setError(t("promptRequired"));
			return;
		}
		if (submitting) return;
		if (mode === "refs" && refUrls.length < 1) {
			setError(t("errors.addRefs", { max: COMPOSE_MAX_IMAGES }));
			return;
		}
		setSubmitting(true);
		setError(null);
		setSaved(false);
		// The last take again at another size. At the same size its seed would only draw the same
		// picture, so that press is a new one, as is any press with a seed typed in.
		const sameTake =
			replay != null &&
			typedSeed === undefined &&
			prompt.trim() === replay.displayPrompt.trim() &&
			Boolean(replay.width && replay.height) &&
			(replay.width !== composeSize.width || replay.height !== composeSize.height);
		// ComfyUI on this computer (Local AI) or the person's own GPU machine
		// (Settings → My GPU), on any plan: the pictures come back to this tab.
		// A guest keeps them on this device; an account's go into the folder
		// picked below, as a local run's do.
		const picked = sameTake ? null : await machineForKind(mode === "refs" ? "image_edit" : "txt2img");
		if (picked) {
			const machine = picked.config;
			const g = picked.local ? "gpu.local" : picked.config.runner === "huggingface" ? "gpu.huggingface" : "gpu";
			const stop = new AbortController();
			const runs = useGenerateImageStore.getState;
			const caption = (text: string) => {
				const run = runs().machineRun;
				if (run?.status === "running" && run.stop === stop) setMachineRun({ ...run, caption: text });
			};
			setMachineRun({ status: "running", caption: t(`${g}.sending`), stop });
			try {
				setPhase("generating");
				const fullPrompt = applyOpenPipelineBrandToPrompt(prompt.trim());
				// Before the run, as our server does: a failed run keeps its prompt too.
				const historyRow = recordMachinePrompt({
					prompt: fullPrompt,
					style: mode === "refs" ? "" : style,
					shape: shapeForSize(composeSize.width, composeSize.height),
					count: mode === "refs" ? 1 : count,
					seed: typedSeed,
				}).then((saved) => {
					if (saved) void loadHistory();
					return saved;
				});
				const refFiles =
					mode === "refs"
						? await Promise.all(
								[...(backgroundUrl ? [backgroundUrl] : []), ...refUrls].slice(0, 3).map(async (url, i) => {
									const blob = await fetch(url).then((r) => r.blob());
									return new File([blob], `reference-${i + 1}.png`, { type: blob.type || "image/png" });
								}),
							)
						: [];
				const { files, job: finished } = await runMachineJob(
					machine,
					mode === "refs" ? "image_edit" : "txt2img",
					mode === "refs"
						? {
								prompt: fullPrompt,
								image: refFiles[0],
								...(refFiles.length > 1 ? { images: refFiles.slice(1) } : {}),
								...(removeBackground ? { removeBackground: true } : {}),
								...(matchPhoto ? {} : { width: composeSize.width, height: composeSize.height }),
								...(typedSeed ? { seed: typedSeed } : {}),
							}
						: {
								prompt: style.trim() ? `${fullPrompt}, ${style.trim()}` : fullPrompt,
								count,
								width: composeSize.width,
								height: composeSize.height,
								...(typedSeed ? { seed: typedSeed } : {}),
								...(removeBackground ? { removeBackground: true } : {}),
							},
					{
						signal: stop.signal,
						onUpdate: (job) => {
							const c = machineCaptionKey(job);
							// Only the studio Space wakes, so only its group has the words.
							caption(c.key === "waking" ? t("gpu.huggingface.waking") : t(`${g}.${c.key}`, c.pct == null ? undefined : { pct: c.pct }));
						},
					},
				);
				if (stop.signal.aborted) return;
				const pictures = files.filter((file) => file.type.startsWith("image/"));
				if (pictures.length === 0) throw new Error(t(`${g}.noImage`));
				// Only the studio Space says which seed it drew with.
				const seed = Number(finished.result?.seed) || null;
				setLastSeed(seed);
				setLastSeedFrom("run");
				// The Prompts list keeps it with the prompt, so the picture can be drawn again.
				if (seed && seed !== typedSeed) {
					void historyRow.then((saved) => recordMachinePromptSeed(saved, seed)).then((ok) => {
						if (ok) void loadHistory();
					});
				}
				setBackgroundNote(null);
				if (keepsOnDevice) {
					const onDevice = pictures.map((file) => ({ url: URL.createObjectURL(file), mediaId: null }));
					showStills(onDevice);
					setMachineRun({ status: "done", stills: onDevice, seed, onDevice: true, seen: showingRef.current });
				} else {
					// Stored first so the stills have the http address the panel's actions use.
					const kept: GeneratedStill[] = [];
					for (const file of pictures) {
						const up = await saveBlobToLibraryFolder({ blob: file, dest: destRef.current, prompt });
						kept.push({ url: up.url || URL.createObjectURL(file), mediaId: null });
					}
					setStills(kept);
					setPhase("save");
					setDestOpen(true);
					setFiling(null);
					setSaved(true);
					setMachineRun({ status: "done", stills: kept, seed, onDevice: false, seen: showingRef.current });
				}
				if (!showingRef.current) toast.success(t("background.done"));
			} catch (e) {
				if (!stop.signal.aborted) {
					const message = e instanceof Error ? t(`${g}.failedWith`, { message: e.message }) : t(`${g}.failed`);
					setError(message);
					setPhase("draft");
					setMachineRun({ status: "failed", error: message, seen: showingRef.current });
					if (!showingRef.current) toast.error(message);
				}
			} finally {
				// Stopped, or ended without a result: nothing is left to show.
				const run = runs().machineRun;
				if (run?.status === "running" && run.stop === stop) setMachineRun(null);
				setSubmitting(false);
			}
			return;
		}
		try {
			const res = sameTake
				? await fetch("/api/ai-content/replay", {
						method: "POST",
						credentials: "include",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							jobId: replay?.jobId,
							width: composeSize.width,
							height: composeSize.height,
							shape: shapeForSize(composeSize.width, composeSize.height),
						}),
					})
				: mode === "refs"
					? await fetch("/api/ai-content/compose", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify(composeBody()),
						})
					: await fetch("/api/ai-content/generate-image", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({
								prompt: applyOpenPipelineBrandToPrompt(prompt.trim()),
								style: style.trim() || undefined,
								shape: shapeForSize(composeSize.width, composeSize.height),
								width: composeSize.width,
								height: composeSize.height,
								count,
								...(typedSeed ? { seed: typedSeed } : {}),
								...(removeBackground ? { removeBackground: true } : {}),
								...jobSaveTo(destRef.current),
							}),
						});
			const json = (await res.json()) as {
				status?: string;
				jobId?: string;
				url?: string | null;
				kept?: GeneratedStill[];
				backgroundRemoved?: boolean;
				error?: string;
			};
			if (!res.ok) throw new Error(json.error || t("errors.generateFailed"));
			if (json.status === "running" && json.jobId) {
				setJobId(json.jobId);
				setPhase("generating");
				return;
			}
			const kept = json.kept ?? [];
			if (kept.length === 0 && json.url) {
				kept.push({ url: json.url, mediaId: null });
			}
			if (kept.length === 0)
				throw new Error(t("errors.finishedWithoutImage"));
			setBackgroundNote(
				removeBackground && json.backgroundRemoved === false
					? t("errors.backgroundNotRemoved")
					: null,
			);
			showStills(kept);
			void loadHistory();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("errors.generateFailed"));
			setPhase("draft");
		} finally {
			setSubmitting(false);
		}
	};

	const cancelCloud = () => {
		// Stops waiting; the machine finishes what it started and keeps the result on its panel.
		const run = useGenerateImageStore.getState().machineRun;
		if (run?.status === "running") run.stop.abort();
		setMachineRun(null);
		const id = jobId;
		setJobId(null);
		setPhase("draft");
		setSubmitting(false);
		if (id) void cancelMcpJob(id).catch(() => undefined);
	};

	const pickDest = (folder: LibraryFolderPick) => {
		if (sameLibraryFolderPick(dest, folder)) {
			setDest(folder);
			return;
		}
		setDest(folder);
		// "Try again" files into whichever My Files folder is picked now. Any
		// other destination is a plain copy, as before.
		if (filing && jobSaveTo(folder).saveTo) return;
		setFiling(null);
		setSaved(false);
		if (phase === "save" && stills.length > 0) {
			void saveToDest(folder, stills);
		}
	};

	const applyHistory = (row: PromptHistoryRow) => {
		setPrompt(row.prompt);
		setStyle(row.style ?? "");
		if (row.shape) {
			setShape(row.shape);
			const sized = sizeForShape(row.shape);
			setWidth(sized.width);
			setHeight(sized.height);
		}
		setCount(Math.min(GENERATE_PANEL_MAX_COUNT, row.imageCount || 1));
		// Offered, not filled in: the same seed draws the same picture again.
		setLastSeed(row.seed ?? null);
		setLastSeedFrom("prompt");
		if (row.seed) setSeedOpen(true);
		setMode("text");
		setPhase("draft");
	};

	// What earlier runs of the prompt in the box made. A finished job is filed
	// in the media library with no folder, so without this a picture from last
	// night is only findable by scrolling the whole library.
	const promptKey = prompt.replace(/\s+/g, " ").trim();
	const pastOutputs =
		history.find((row) => row.prompt === promptKey)?.outputs ?? [];
	const openPastOutput = (out: NonNullable<PromptHistoryRow["outputs"]>[number]) => {
		if (out.seed) {
			setLastSeed(out.seed);
			setLastSeedFrom("picture");
		}
		setReplay(null);
		setBackgroundNote(null);
		setError(null);
		setSaved(false);
		setUsedUrl(null);
		showStills(
			[{ url: out.url, mediaId: out.mediaId }],
			out.filingFailed
				? { provider: "SharedStorage", status: "failed", ...out.filingFailed }
				: undefined,
			out.jobId,
		);
	};

	/** Run the server's copy, confirm, delete again, into the folder picked now. */
	const retryFiling = async () => {
		if (!filing || refiling) return;
		const folderId = jobSaveTo(dest).saveTo?.folderId ?? filing.folderId;
		setRefiling(true);
		try {
			const res = await fetch("/api/ai-content/file-generated", {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ jobId: filing.jobId, folderId }),
			});
			const json = (await res.json().catch(() => ({}))) as {
				savedTo?: { status?: string; error?: string };
				kept?: GeneratedStill[];
				error?: string;
			};
			if (!res.ok) throw new Error(json.error || t("errors.couldNotFile"));
			// A filed picture has a new url; the old copy is gone.
			const kept = (json.kept ?? []).filter((k) => k.url);
			if (kept.length > 0) setStills(kept);
			if (json.savedTo?.status === "filed") {
				setFiling(null);
				setSaved(true);
				void loadHistory();
			} else {
				setFiling({
					...filing,
					folderId,
					error: json.savedTo?.error || t("errors.stillAtTop"),
				});
			}
		} catch (e) {
			setFiling({
				...filing,
				folderId,
				error: e instanceof Error ? e.message : t("errors.couldNotFile"),
			});
		} finally {
			setRefiling(false);
		}
	};

	if (!isOpen) return null;
	// Generate Video is already a Dialog; never paint a second overlay on it.
	// Only when this open was asked for from inside Video. The Image tab stays
	// visible while that store is closed.
	if (videoOpen && !embedHost && embedWithVideo) return null;

	const canGenerate =
		Boolean(prompt.trim()) &&
		!submitting &&
		!seedWrong &&
		phase !== "generating" &&
		(mode !== "refs" || refUrls.length >= 1);

	const destLabel = formatLibraryFolderLabel(dest);
	const embedded = Boolean(embedHost) || inShell;
	const title = (
		<div className="flex items-center gap-2">
			<Sparkles size={16} className="text-primary" />
			{embedded ? (
				<p className="text-2 font-bold text-text-primary tracking-tight">
					{t("title")}
				</p>
			) : (
				<DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
					{t("title")}
				</DialogTitle>
			)}
		</div>
	);

	const card = (
		<>
				<div className="flex items-center justify-between px-5 py-4 border-b border-border">
					{title}
					{!inShell || embedHost ? (
					<button
						type="button"
						data-tour="generate-image-close"
						onClick={onClose}
						className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary"
						aria-label={t("close")}
					>
						<X size={14} />
					</button>
					) : null}
				</div>

				<div className="relative flex min-h-[28rem] max-h-[70vh] min-w-0 w-full max-w-full overflow-hidden">
					<div
						className={`border-r border-border shrink-0 min-h-0 overflow-y-auto ${
							historyOpen ? "w-52" : "w-10"
						}`}
					>
						<button
							type="button"
							onClick={() => setHistoryOpen((v) => !v)}
							className="w-full flex items-center gap-1.5 px-3 py-2 text-10px font-semibold uppercase tracking-wider text-text-muted hover:text-text-primary"
						>
							<History size={12} />
							{historyOpen
								? history.length
									? t("promptsCount", { count: history.length })
									: t("prompts")
								: ""}
						</button>
						{historyOpen ? (
							history.length === 0 ? (
								<p className="px-3 text-10px text-text-muted">
									{t("promptsEmpty")}
								</p>
							) : (
								<ul className="px-2 pb-3 space-y-1">
									{history.map((row) => (
										<li key={row.id}>
											<button
												type="button"
												onClick={() => applyHistory(row)}
												className="w-full text-left px-2 py-1.5 rounded-lg hover:bg-background-elevated"
												title={row.prompt}
											>
												<p className="text-11px text-text-primary line-clamp-2">
													{row.prompt}
												</p>
												<p className="text-9px text-text-muted mt-0.5">
													{t(`shapes.${row.shape ?? "square"}`)}
													{row.style ? ` · ${row.style}` : ""}
													{row.seed ? ` · ${t("seed.short", { seed: String(row.seed) })}` : ""}
												</p>
											</button>
										</li>
									))}
								</ul>
							)
						) : null}
					</div>

					<div className="flex-1 min-w-0 min-h-0 overflow-y-auto p-5 space-y-3">
						{phase === "generating" ? (
							<div className="flex flex-col items-center justify-center py-16 gap-3">
								<Loader2 size={22} className="animate-spin text-primary" />
								<p className="text-2 text-text-primary">
									{t("generating")}
								</p>
								{
									<>
										<p
											className="text-11px text-text-muted"
											title={machineCaption ?? jobProgress.label}
										>
											{machineCaption ?? jobProgress.caption}
										</p>
										<button
											type="button"
											onClick={cancelCloud}
											className="px-3 py-1.5 rounded-lg border border-border text-11px text-text-secondary hover:text-text-primary"
										>
											{t("cancel")}
										</button>
									</>
								}
							</div>
						) : null}

						{phase === "draft" ? (
							<>
								<div className="flex rounded-lg border border-border p-0.5">
									<button
										type="button"
										data-tour="generate-image-tab-text"
										onClick={setTextMode}
										className={`flex-1 flex items-center justify-center gap-1.5 text-11px py-1.5 rounded-md ${
											mode === "text"
												? "bg-primary/10 text-text-primary font-medium"
												: "text-text-muted"
										}`}
									>
										<ImageIcon size={12} />
										{t("modeText")}
									</button>
									<button
										type="button"
										data-tour="generate-image-tab-refs"
										onClick={setRefsMode}
										className={`flex-1 flex items-center justify-center gap-1.5 text-11px py-1.5 rounded-md ${
											mode === "refs"
												? "bg-primary/10 text-text-primary font-medium"
												: "text-text-muted"
										}`}
									>
										<Images size={12} />
										{t("modeFromImages")}
									</button>
								</div>
								<p className="text-11px text-text-muted">
									{mode === "refs"
										? t("hintRefs", { max: COMPOSE_MAX_IMAGES })
										: t("hintText")}
								</p>

								{mode === "refs" ? (
									<CollapseSection
										title={t("refs.title")}
										open={refsOpen}
										onToggle={() => setRefsOpen((v) => !v)}
										summary={
											refUrls.length === 0 && !backgroundUrl ? (
												<span className="text-10px text-text-muted">
													{t("refs.noneSelected")}
												</span>
											) : (
												<div className="flex items-center gap-1">
													{backgroundUrl ? (
														<span className="relative w-7 h-7 shrink-0">
															<img
																src={backgroundUrl}
																alt={t("refs.backgroundAlt")}
																className="w-full h-full rounded object-cover bg-black"
															/>
															<span className="absolute bottom-0 left-0 text-7px px-0.5 bg-black/70 text-white leading-none">
																{t("refs.backgroundBadge")}
															</span>
														</span>
													) : null}
													{refUrls.map((url, i) => (
														<span
															key={url}
															className="relative w-7 h-7 shrink-0"
														>
															<img
																src={url}
																alt={t("refs.referenceAlt", { n: i + 1 })}
																className="w-full h-full rounded object-cover bg-black"
															/>
															<span className="absolute bottom-0 left-0 text-7px px-0.5 bg-black/70 text-white leading-none">
																{i + 1}
															</span>
														</span>
													))}
													<span className="text-10px text-primary font-medium">
														{refUrls.length}/{COMPOSE_MAX_IMAGES}
													</span>
												</div>
											)
										}
									>
										<div className="px-1 pb-2 space-y-1.5">
											<p className="text-10px text-text-muted">
												{t("refs.backgroundHint")}
											</p>
											<div className="flex items-center gap-2">
												{backgroundUrl ? (
													<div className="relative w-14 h-14 shrink-0">
														<img
															src={backgroundUrl}
															alt={t("refs.backgroundAlt")}
															className="w-full h-full rounded-lg border border-border object-cover bg-black"
														/>
														<button
															type="button"
															onClick={() => setBackgroundUrl(null)}
															className="absolute top-0 right-0 h-4 w-4 rounded-bl bg-black/70 text-white flex items-center justify-center"
															aria-label={t("refs.removeBackgroundPhoto")}
														>
															<X size={9} />
														</button>
													</div>
												) : (
													<span className="text-10px text-text-muted">
														{t("refs.none")}
													</span>
												)}
											</div>
											<LibraryImageTree
												selectedUrls={backgroundUrl ? [backgroundUrl] : []}
												max={1}
												onToggle={chooseBackground}
												onAdd={(urls) => {
													const next = urls.find((url) => isHttpStillUrl(url));
													if (!next) return;
													const trimmed = next.trim();
													setBackgroundUrl(trimmed);
													setRefUrls((prev) =>
														prev.filter((item) => item !== trimmed),
													);
													setMatchPhoto(true);
												}}
												onPreview={(file, siblings) =>
													setLibraryPreview(openSourcePreview(file, siblings))
												}
											/>
										</div>
										<p className="px-1 pb-1 text-10px text-text-muted">
											{t("refs.photosHint")}
										</p>
										{refUrls.length > 0 ? (
											<div className="flex gap-1.5 flex-wrap px-1 pb-2">
												{refUrls.map((url, i) => (
													<div
														key={url}
														className="relative w-14 h-14 shrink-0"
													>
														<img
															src={url}
															alt={t("refs.referenceAlt", { n: i + 1 })}
															className="w-full h-full rounded-lg border border-border object-cover bg-black"
														/>
														<span className="absolute bottom-0 left-0 text-8px px-0.5 bg-black/70 text-white rounded-tr">
															{i + 1}
														</span>
														<button
															type="button"
															onClick={() => toggleRefUrl(url)}
															className="absolute top-0 right-0 h-4 w-4 rounded-bl bg-black/70 text-white flex items-center justify-center"
															aria-label={t("refs.removePicture", { n: i + 1 })}
														>
															<X size={9} />
														</button>
														<button
															type="button"
															title={t("refs.preview")}
															onClick={() =>
																setLibraryPreview(
																	openSourcePreview(
																		{
																			name: t("refs.pictureName", { n: i + 1 }),
																			url,
																			contentType: "image/*",
																		},
																		refUrls.map((u, j) => ({
																			name: t("refs.pictureName", { n: j + 1 }),
																			url: u,
																			contentType: "image/*",
																		})),
																	),
																)
															}
															className="absolute bottom-0 right-0 h-4 w-4 rounded-tl bg-black/70 text-white flex items-center justify-center"
															aria-label={t("refs.previewPicture", { n: i + 1 })}
														>
															<Eye size={9} />
														</button>
													</div>
												))}
											</div>
										) : null}
										<LibraryImageTree
											selectedUrls={refUrls}
											max={COMPOSE_MAX_IMAGES}
											onToggle={toggleRefUrl}
											onAdd={addRefUrlBatch}
											onPreview={(file, siblings) =>
												setLibraryPreview(openSourcePreview(file, siblings))
											}
										/>
									</CollapseSection>
								) : null}

								<textarea
									value={prompt}
									onChange={(e) => setPrompt(e.target.value)}
									autoComplete="off"
									rows={mode === "text" ? 5 : 4}
									placeholder={
										mode === "refs"
											? t("placeholderRefs")
											: t("placeholderText")
									}
									className="w-full text-2 px-3 py-2 rounded-lg border border-border bg-background text-text-primary resize-y min-h-[6rem]"
								/>
								{!prompt.trim() ? (
									<p className="text-11px text-red-11">{t("promptRequired")}</p>
								) : null}
								{mode === "text" || mode === "refs" ? (
									<label className="flex items-start gap-2 text-11px text-text-muted">
										<input
											type="checkbox"
											className="mt-0.5"
											checked={removeBackground}
											onChange={(e) => setRemoveBackground(e.target.checked)}
										/>
										<span>
											{t("removeBackground")}
										</span>
									</label>
								) : null}

								{mode === "text" || mode === "refs" ? (
									<div className="space-y-1.5">
										<div className="flex flex-wrap gap-1">
											{mode === "refs" ? (
												<button
													type="button"
													onClick={() => setMatchPhoto(true)}
													className={`text-10px px-1.5 py-0.5 rounded border ${
														matchPhoto
															? "border-primary bg-primary/10 text-text-primary"
															: "border-border text-text-muted"
													}`}
												>
													{backgroundUrl ? t("size.matchBackground") : t("size.matchPhoto")}
												</button>
											) : null}
											{COMPOSE_SIZE_PRESETS.map((p) => (
												<button
													key={p.id}
													type="button"
													onClick={() => applySize(p.width, p.height)}
													className={`text-10px px-1.5 py-0.5 rounded border ${
														(mode === "text" || !matchPhoto) &&
														preset === p.id
															? "border-primary bg-primary/10 text-text-primary"
															: "border-border text-text-muted"
													}`}
												>
													{p.label}
													<span className="ml-1 tabular-nums opacity-70">
														{p.width}×{p.height}
													</span>
												</button>
											))}
										</div>
										<div className="flex flex-wrap items-end gap-1.5">
											<label className="text-10px text-text-muted">
												{t("size.width")}
												<input
													type="number"
													min={256}
													step={16}
													value={customWidth}
													onChange={(e) => {
														setCustomWidth(e.target.value);
														setMatchPhoto(false);
													}}
													className="mt-0.5 block w-20 rounded border border-border bg-background px-1.5 py-1 text-11px text-text-primary"
												/>
											</label>
											<label className="text-10px text-text-muted">
												{t("size.height")}
												<input
													type="number"
													min={256}
													step={16}
													value={customHeight}
													onChange={(e) => {
														setCustomHeight(e.target.value);
														setMatchPhoto(false);
													}}
													className="mt-0.5 block w-20 rounded border border-border bg-background px-1.5 py-1 text-11px text-text-primary"
												/>
											</label>
											<button
												type="button"
												onClick={() => {
													const w = Number(customWidth);
													const h = Number(customHeight);
													if (w > 0 && h > 0) applySize(w, h);
												}}
												className="rounded border border-border px-1.5 py-1 text-10px text-text-primary"
											>
												{t("size.useSize")}
											</button>
											<span className="pb-1 text-10px text-text-muted tabular-nums">
												{matchPhoto && mode === "refs"
													? sourceSize
														? t(backgroundUrl ? "size.backgroundIs" : "size.photoIs", {
																size: sizeKeyFromPixels(sourceSize.width, sourceSize.height),
															})
														: backgroundUrl
															? t("size.backgroundSize")
															: t("size.photoSize")
													: t("size.dimsAre", {
															width: composeSize.width,
															height: composeSize.height,
															size: sizeKeyFromPixels(composeSize.width, composeSize.height),
														})}
											</span>
										</div>
										{mode === "refs" ? (
											<p className="text-10px text-text-muted leading-relaxed">
												{matchPhoto || !sourceSize
													? backgroundUrl
														? t("size.addedAtBackground")
														: t("size.changeAtPhoto")
													: (() => {
															const plan = frameExtendPlan(
																sourceSize.width,
																sourceSize.height,
																composeSize.width,
																composeSize.height,
															);
															return t.has(`size.frameNote.${plan}`)
																? t(`size.frameNote.${plan}`)
																: frameExtendNote(plan);
														})()}
											</p>
										) : null}
									</div>
								) : null}
								{mode === "text" ? (
									<>
										<div className="flex flex-wrap gap-2 items-center">
											<label className="text-11px text-text-muted ml-auto flex items-center gap-1">
												{t("count")}
												<select
													value={count}
													onChange={(e) =>
														setCount(Number(e.target.value) || 1)
													}
													className="text-11px px-1 py-0.5 rounded border border-border bg-background"
												>
													{Array.from(
														{ length: GENERATE_PANEL_MAX_COUNT },
														(_, i) => i + 1,
													).map((n) => (
														<option key={n} value={n}>
															{n}
														</option>
													))}
												</select>
											</label>
										</div>
										<input
											value={style}
											onChange={(e) => setStyle(e.target.value)}
											placeholder={t("stylePlaceholder")}
											className="w-full text-12px px-3 py-1.5 rounded-lg border border-border bg-background text-text-primary"
										/>
									</>
								) : null}

								<CollapseSection
									title={t("seed.title")}
									open={seedOpen}
									onToggle={() => setSeedOpen((v) => !v)}
									summary={
										<span className={`text-11px font-medium truncate tabular-nums ${seedWrong ? "text-red-11" : "text-text-primary"}`}>
											{seedText.trim() || t("seed.random")}
										</span>
									}
								>
									<div className="px-1 pt-1">
										<SeedField
											id="generate-image-seed"
											value={seedText}
											onChange={setSeedText}
											hint={t("seed.hint")}
											last={lastSeed}
											lastLabel={
												lastSeed && lastSeedFrom !== "run"
													? t(lastSeedFrom === "prompt" ? "seed.ofPrompt" : "seed.ofPicture", { seed: String(lastSeed) })
													: undefined
											}
										/>
									</div>
								</CollapseSection>
								<CollapseSection
									title={t("saveTo")}
									open={destOpen}
									onToggle={() => setDestOpen((v) => !v)}
									summary={
										<span className="flex items-center gap-1 min-w-0">
											<Folder size={12} className="text-amber-11 shrink-0" />
											<span className="text-11px text-text-primary font-medium truncate">
												{destLabel}
											</span>
										</span>
									}
								>
									<LibraryFolderTree
										dest={dest}
										onPick={pickDest}
										hideStatusBar
									/>
								</CollapseSection>
								{/* The Claude artifact reaches no GPU of ours: pictures are made at Higgsfield or HeyGen for now. */}
								{isClaudeArtifact() ? (
									<div className="rounded-lg border border-border bg-background-tertiary p-3 space-y-2">
										<p className="text-1 text-text-secondary">{t("artifact.note")}</p>
										<div className="flex flex-wrap gap-2">
											{ARTIFACT_IMAGE_SITES.map((site) => (
												<a
													key={site.href}
													href={site.href}
													target="_blank"
													rel="noopener noreferrer"
													className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-1 font-medium bg-primary text-primary-foreground"
												>
													<ImageIcon size={12} />
													{t("artifact.open", { name: site.name })}
												</a>
											))}
										</div>
									</div>
								) : null}
								{/* The row of Settings → AI Models → "Where work runs": this computer, My GPU, Hugging Face or the cloud. */}
								<div className={isClaudeArtifact() ? "hidden" : "flex justify-end"}>
									<WorkRunOn
										kind={mode === "refs" ? "imageEdit" : "imageGen"}
										machineKind={mode === "refs" ? "image_edit" : "txt2img"}
										task={mode === "refs" ? "image edits" : "AI images"}
										disabled={submitting}
									/>
								</div>
								<button
									type="button"
									hidden={isClaudeArtifact()}
									data-tour="generate-image-submit"
									disabled={!canGenerate}
									onClick={() =>
										void generate()
									}
									className={`w-full flex items-center justify-center gap-2 px-3 py-2 rounded-lg text-2 font-medium ${
										canGenerate
											? "bg-primary text-primary-foreground"
											: "bg-background-tertiary text-text-muted border border-border cursor-not-allowed"
									}`}
								>
									{submitting ? (
										<Loader2 size={14} className="animate-spin" />
									) : mode === "refs" ? (
										<Images size={14} />
									) : (
										<ImageIcon size={14} />
									)}
									{mode === "refs"
										? t("submit.compose")
										: replay &&
												  prompt.trim() === replay.displayPrompt.trim()
												? t("submit.regenerate")
												: t("submit.generate")}
									{onOwnMachine ? (
										<span className="text-10px font-normal opacity-80">
											{onLocalAi
												? t("submit.onThisComputer")
												: route.runner === "huggingface"
													? t("submit.onYourHuggingFace")
													: t("submit.onYourGpu")}
										</span>
									) : (
										<FeatureLockBadge feature="comfy" bucket="comfy_generation" />
									)}
								</button>
								{mode === "refs" && !onOwnMachine ? (
									<RunLater
										className="flex justify-end"
										disabled={!canGenerate}
										schedule={async (at) => {
											if (!prompt.trim()) throw new Error(t("promptRequired"));
											const local = [...refUrls, ...(backgroundUrl ? [backgroundUrl] : [])].some(
												(url) => !/^https?:\/\//i.test(url),
											);
											// A picture only this tab holds is gone by the time the call runs.
											if (local) throw new Error(t("runLater.savePicturesFirst"));
											await scheduleToolCallLater("ai_content_compose_still", composeBody(), at);
										}}
									/>
								) : null}
								{mode === "refs" && onOwnMachine && (keepsOnDevice || onLocalAi) ? (
									<RunLater
										className="flex justify-end"
										guest
										disabled={!canGenerate}
										schedule={async (at) => {
											if (!prompt.trim()) throw new Error(t("promptRequired"));
											const fullPrompt = applyOpenPipelineBrandToPrompt(prompt.trim());
											// The pictures are kept with the work: this tab's copies are gone by then.
											const refFiles = await Promise.all(
												[...(backgroundUrl ? [backgroundUrl] : []), ...refUrls].slice(0, 3).map(async (url, i) => {
													const blob = await fetch(url).then((r) => r.blob());
													return new File([blob], `reference-${i + 1}.png`, { type: blob.type || "image/png" });
												}),
											);
											if (refFiles.length === 0) throw new Error(t("errors.addRefs", { max: COMPOSE_MAX_IMAGES }));
											await addLocalScheduled({
												kind: GPU_JOB_KIND,
												label: "Image from pictures on your GPU",
												detail: fullPrompt.slice(0, 80),
												at,
												args: {
													kindId: "image_edit",
													kindName: "From images",
													values: {
														prompt: fullPrompt,
														image: refFiles[0],
														...(refFiles.length > 1 ? { images: refFiles.slice(1) } : {}),
														...(removeBackground ? { removeBackground: true } : {}),
														...(matchPhoto ? {} : { width: composeSize.width, height: composeSize.height }),
														...(typedSeed ? { seed: typedSeed } : {}),
													},
												},
											});
											return t("runLater.scheduledOnGpu");
										}}
									/>
								) : null}
								{mode !== "refs" && onOwnMachine && (keepsOnDevice || onLocalAi) ? (
									<RunLater
										className="flex justify-end"
										guest
										disabled={!canGenerate}
										schedule={async (at) => {
											if (!prompt.trim()) throw new Error(t("promptRequired"));
											const fullPrompt = applyOpenPipelineBrandToPrompt(prompt.trim());
											await addLocalScheduled({
												kind: GPU_IMAGE_KIND,
												label: tDialogs("generateImageOnGpu"),
												detail: fullPrompt.slice(0, 80),
												at,
												args: {
													prompt: style.trim() ? `${fullPrompt}, ${style.trim()}` : fullPrompt,
													count,
													width: composeSize.width,
													height: composeSize.height,
													...(typedSeed ? { seed: typedSeed } : {}),
													...(removeBackground ? { removeBackground: true } : {}),
												},
											});
											return t("runLater.scheduledOnGpu");
										}}
									/>
								) : null}
								{mode !== "refs" && !onOwnMachine ? (
									<RunLater
										className="flex justify-end"
										disabled={!canGenerate}
										tool="editor_generate_image"
										schedule={async (at, runOn) => {
											if (!prompt.trim()) throw new Error(t("promptRequired"));
											await scheduleToolCallLater(
												"editor_generate_image",
												{
													prompt: applyOpenPipelineBrandToPrompt(prompt.trim()),
													...(style.trim() ? { style: style.trim() } : {}),
													shape: shapeForSize(composeSize.width, composeSize.height),
													width: composeSize.width,
													height: composeSize.height,
													count,
													...(typedSeed ? { seed: typedSeed } : {}),
													provider: "comfy",
													requireFace: false,
													preferContainer: true,
													...(removeBackground ? { removeBackground: true } : {}),
													...jobSaveTo(destRef.current),
												},
												at,
												runOn,
											);
										}}
									/>
								) : null}
								{pastOutputs.length > 0 ? (
									<div data-past-generations className="space-y-1.5">
										<p className="text-10px font-semibold uppercase tracking-wider text-text-muted">
											{t("pastGenerations", { count: pastOutputs.length })}
										</p>
										<div className="flex gap-2 flex-wrap">
											{pastOutputs.map((out) => (
												<button
													key={out.url}
													type="button"
													onClick={() => openPastOutput(out)}
													className="w-16 h-16 rounded-lg border border-border overflow-hidden bg-black hover:border-primary"
													title={t("pastMade", {
																											time: format.dateTime(new Date(out.createdAt), {
																												dateStyle: "medium",
																												timeStyle: "short",
																											}),
																										})}
												>
													<img
														src={out.url}
														alt=""
														loading="lazy"
														className="w-full h-full object-cover"
													/>
												</button>
											))}
										</div>
									</div>
								) : null}
							</>
						) : null}

						{phase === "save" ? (
							<>
								<p className="text-11px font-medium text-text-secondary">
									{t("ready", { count: stills.length })}
								</p>
								<p className="text-10px text-text-muted line-clamp-2">
									{t("promptLabel", { prompt })}
								</p>
								{backgroundNote ? (
									<p className="text-11px text-amber-11 dark:text-amber-12">{backgroundNote}</p>
								) : null}
								<div className="flex gap-2 flex-wrap">
									{stills.map((still) => (
										<div key={still.url} className="space-y-1">
											<button
												type="button"
												className={`w-20 h-20 rounded-lg border border-border overflow-hidden ${
													removeBackground && !backgroundNote
														? "bg-[linear-gradient(45deg,#d4d4d4_25%,transparent_25%),linear-gradient(-45deg,#d4d4d4_25%,transparent_25%),linear-gradient(45deg,transparent_75%,#d4d4d4_75%),linear-gradient(-45deg,transparent_75%,#d4d4d4_75%)] bg-[length:12px_12px] bg-[position:0_0,0_6px,6px_-6px,-6px_0]"
														: "bg-black"
												}`}
												title={prompt}
											>
												<img
													src={still.url}
													alt=""
													className="w-full h-full object-cover"
												/>
											</button>
											{/* A blob URL is only good inside this tab, so there is
											    nothing to hand a caller. */}
											{useAction && (isHttpStillUrl(still.url) || (keepsOnDevice && String(still.url).startsWith("blob:"))) ? (
												<button
													type="button"
													onClick={() => {
														useAction.onUse(still);
														setUsedUrl(still.url);
													}}
													className="w-20 text-9px px-1 py-0.5 rounded border border-border text-text-secondary hover:text-text-primary"
												>
													{usedUrl === still.url ? t("used") : useAction.label}
												</button>
											) : null}
										</div>
									))}
								</div>
								{filing ? (
									<div
										data-still-filing-failed
										className="space-y-2 rounded-lg border border-amber-8/40 bg-amber-9/10 p-2.5"
									>
										<p className="text-11px text-amber-11 dark:text-amber-12">
											{filing.error
												? t("filing.failedWithError", { count: stills.length, error: filing.error })
												: t("filing.failed", { count: stills.length })}
										</p>
										<button
											type="button"
											disabled={refiling}
											onClick={() => void retryFiling()}
											className="w-full flex items-center justify-center gap-2 px-3 py-1.5 rounded-lg bg-primary text-primary-foreground text-12px font-medium disabled:opacity-60"
										>
											{refiling ? <Loader2 size={12} className="animate-spin" /> : <Folder size={12} />}
											{refiling
												? t("filing.putting")
												: jobSaveTo(dest).saveTo
													? t("filing.putIn", { folder: destLabel })
													: t("filing.tryAgain")}
										</button>
									</div>
								) : null}
								{keepsOnDevice ? (
									<div data-still-on-device className="space-y-2">
										<p className="text-11px text-text-muted">
											{saved ? t("onDevice.inLibrary") : t("onDevice.kept")}
										</p>
										<div className="flex gap-2">
											<button
												type="button"
												onClick={() => void saveStillsToComputer(stills, prompt)}
												className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-primary text-primary-foreground text-2 font-medium"
											>
												<Download size={14} />
												{t("onDevice.saveToComputer")}
											</button>
											<button
												type="button"
												onClick={() => {
													setReplay(null);
													setPhase("draft");
												}}
												className="px-3 py-2 rounded-lg border border-border text-12px text-text-secondary"
											>
												{t("onDevice.new")}
											</button>
										</div>
									</div>
								) : null}
								{keepsOnDevice ? null : (
								<>
								<CollapseSection
									title={saved ? t("savedTo") : t("saveTo")}
									open={destOpen}
									onToggle={() => setDestOpen((v) => !v)}
									summary={
										<span className="flex items-center gap-1 min-w-0">
											<Folder size={12} className="text-amber-11 shrink-0" />
											<span className="text-11px text-text-primary font-medium truncate">
												{destLabel}
											</span>
										</span>
									}
								>
									<LibraryFolderTree
										dest={dest}
										onPick={pickDest}
										hideStatusBar
									/>
								</CollapseSection>
								<div className="flex gap-2">
									<button
										type="button"
										disabled={saving || (saved && !destNeedsCopy(dest))}
										onClick={() => void saveToDest(dest, stills)}
										className="flex-1 flex items-center justify-center gap-2 px-3 py-2 rounded-lg bg-primary text-primary-foreground text-2 font-medium disabled:opacity-40"
									>
										{saving ? (
											<Loader2 size={14} className="animate-spin" />
										) : saved ? (
											<Check size={14} />
										) : (
											<Plus size={14} />
										)}
										{saved
											? t("saved")
											: t("saveToFolder", { folder: formatLibraryFolderLabel(dest) })}
									</button>
									{replay ? (
										<button
											type="button"
											onClick={() => {
												if (replay.width && replay.height) {
													applySize(replay.width, replay.height);
												}
												setPhase("draft");
											}}
											className="px-3 py-2 rounded-lg border border-border text-12px text-text-secondary"
										>
											{t("submit.regenerate")}
										</button>
									) : null}
									<button
										type="button"
										onClick={() => {
											setReplay(null);
											setPhase("draft");
											setStills([]);
											setSaved(false);
										}}
										className="px-3 py-2 rounded-lg border border-border text-12px text-text-secondary"
									>
										{t("newPrompt")}
									</button>
								</div>
								</>
								)}
							</>
						) : null}

						{error ? <p className="text-11px text-red-11">{error}</p> : null}
					</div>
					<SourceFilePreviewDialog
						file={libraryPreview?.file ?? null}
						siblings={libraryPreview?.siblings}
						onSelect={(file) =>
							setLibraryPreview((p) => (p ? { ...p, file } : null))
						}
						embedded
						onClose={() => setLibraryPreview(null)}
					/>
				</div>
		</>
	);

	if (inShell && !embedHost) {
		return (
			<div data-tour="generate-image-panel" className="min-w-0 max-w-full bg-background-secondary">
				{card}
			</div>
		);
	}

	if (embedHost) {
		return createPortal(
			<div
				data-tour="generate-image-panel"
				className="flex flex-col min-h-[28rem] max-h-[64vh] min-w-0 max-w-full overflow-hidden rounded-xl border border-border bg-background-secondary"
			>
				{card}
			</div>,
			embedHost,
		);
	}

	return (
		<Dialog open onOpenChange={(open) => !open && onClose()}>
			<DialogContent
				data-tour="generate-image-panel"
				onPointerDownOutside={(event) => {
					if (machineRunGoing()) event.preventDefault();
				}}
				onEscapeKeyDown={(event) => {
					if (machineRunGoing()) event.preventDefault();
				}}
				className="max-w-3xl min-w-0 p-0 gap-0 top-[8vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
				hideCloseButton
			>
				{card}
			</DialogContent>
		</Dialog>
	);
}

export default GenerateImagePanel;
