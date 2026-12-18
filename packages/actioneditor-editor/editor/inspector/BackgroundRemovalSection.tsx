import {
	type BackgroundMode,
	type BackgroundRemovalSettings,
	DEFAULT_BACKGROUND_SETTINGS,
	getBackgroundRemovalEngine,
	initializeBackgroundRemovalEngine,
	type SegmentationMethod,
} from "@actioneditor/core";
import { Slider } from "@actioneditor/ui";
import {
	Droplets,
	ImageIcon,
	Info,
	Loader2,
	Palette,
	User,
} from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useId, useState } from "react";
import { useProcessingStore } from "../../services/processing-manager";
import { toast } from "../../stores/notification-store";
import { useTranslations } from "use-intl";

interface BackgroundRemovalSectionProps {
	clipId: string;
	onSettingsChange?: (settings: BackgroundRemovalSettings) => void;
}

const BACKGROUND_MODES: {
	value: BackgroundMode;
	icon: React.ReactNode;
}[] = [
	{ value: "blur", icon: <Droplets size={14} /> },
	{ value: "color", icon: <Palette size={14} /> },
	{ value: "image", icon: <ImageIcon size={14} /> },
	{ value: "transparent", icon: <User size={14} /> },
];

const PRESET_COLORS = [
	"#00ff00",
	"#0000ff",
	"#ffffff",
	"#000000",
	"#ff0000",
	"#ffff00",
	"#00ffff",
	"#ff00ff",
];

export const BackgroundRemovalSection: React.FC<
	BackgroundRemovalSectionProps
> = ({ clipId, onSettingsChange }) => {
	const t = useTranslations("inspectorSections.backgroundRemovalSection");
	const uid = useId();
	const [settings, setSettings] = useState<BackgroundRemovalSettings>(
		DEFAULT_BACKGROUND_SETTINGS,
	);
	const [isInitializing, setIsInitializing] = useState(false);
	const [isInitialized, setIsInitialized] = useState(false);
	const [isProcessing, setIsProcessing] = useState(false);
	const [method, setMethod] = useState<SegmentationMethod | null>(null);
	const { addTask, updateTaskProgress, completeTask, failTask } =
		useProcessingStore();

	useEffect(() => {
		const engine = getBackgroundRemovalEngine();
		if (engine) {
			setSettings(engine.getSettings(clipId));
			setIsInitialized(engine.isInitialized());
			setMethod(engine.getLastMethod());
		}
	}, [clipId]);

	const handleInitialize = useCallback(
		async (onProgress?: (progress: number, message: string) => void) => {
			setIsInitializing(true);
			try {
				const engine = initializeBackgroundRemovalEngine();
				await engine.initialize(onProgress);
				setIsInitialized(true);
				setMethod(engine.getLastMethod());
				return engine;
			} catch (error) {
				console.error("Failed to initialize background removal:", error);
				throw error;
			} finally {
				setIsInitializing(false);
			}
		},
		[],
	);

	const updateSettings = useCallback(
		(updates: Partial<BackgroundRemovalSettings>) => {
			const newSettings = { ...settings, ...updates };
			setSettings(newSettings);

			const engine = getBackgroundRemovalEngine();
			if (engine) {
				engine.setSettings(clipId, newSettings);
			}

			onSettingsChange?.(newSettings);
		},
		[settings, clipId, onSettingsChange],
	);

	const processBackgroundRemoval = useCallback(async () => {
		const taskId = addTask(clipId, "background-removal");
		setIsProcessing(true);

		try {
			// Real model-load progress, rather than the fixed sleeps this used to
			// report while nothing was actually loading.
			const engine = isInitialized
				? initializeBackgroundRemovalEngine()
				: await handleInitialize((progress, message) =>
						updateTaskProgress(taskId, progress, message),
					);

			const activeMethod = engine.getLastMethod();
			setMethod(activeMethod);

			updateSettings({ enabled: true });
			completeTask(taskId);

			if (activeMethod === "mediapipe") {
				toast.success(
					t("readyTitle"),
					t("readyBody"),
				);
			} else {
				toast.warning(
					t("fallbackTitle"),
					t("fallbackBody"),
				);
			}
		} catch (error) {
			failTask(
				taskId,
				error instanceof Error ? error.message : t("unknownError"),
			);
			toast.error(t("processingFailed"), t("couldNotEnable"));
		} finally {
			setIsProcessing(false);
		}
	}, [
		clipId,
		isInitialized,
		handleInitialize,
		updateSettings,
		addTask,
		updateTaskProgress,
		completeTask,
		failTask,
		t,
	]);

	const handleToggleEnabled = useCallback(() => {
		if (settings.enabled) {
			updateSettings({ enabled: false });
			toast.info(t("disabled"));
		} else {
			processBackgroundRemoval();
		}
	}, [settings.enabled, updateSettings, processBackgroundRemoval, t]);

	return (
		<div className="space-y-3">
			<div className="flex items-center justify-between">
				{method ? (
					<span
						className={`text-10px ${
							method === "mediapipe" ? "text-text-secondary" : "text-amber-11"
						}`}
						title={
							method === "mediapipe"
								? t("mediapipeTitle")
								: t("fallbackTooltip")
						}
					>
						{method === "mediapipe"
							? t("segmentationModel")
							: t("fallbackLabel")}
					</span>
				) : (
					<span />
				)}
				<button
					onClick={handleToggleEnabled}
					disabled={isInitializing || isProcessing}
					className={`px-3 py-1 text-10px font-medium rounded transition-colors ${
						settings.enabled
							? "bg-primary text-primary-foreground"
							: "bg-background-tertiary text-text-secondary hover:bg-background-secondary"
					}`}
				>
					{isInitializing || isProcessing ? (
						<Loader2 size={12} className="animate-spin" />
					) : settings.enabled ? (
						t("on")
					) : (
						t("off")
					)}
				</button>
			</div>

			{settings.enabled && (
				<div className="space-y-3 p-3 bg-background-tertiary rounded-lg">
					<div>
						<span className="text-10px text-text-secondary block mb-2">
							{t("backgroundMode")}
						</span>
						<div className="grid grid-cols-4 gap-1">
							{BACKGROUND_MODES.map((mode) => (
								<button
									key={mode.value}
									onClick={() => updateSettings({ mode: mode.value })}
									className={`flex flex-col items-center gap-1 p-2 rounded transition-colors ${
										settings.mode === mode.value
											? "bg-primary/20 border border-primary"
											: "bg-background-secondary hover:bg-background-primary border border-transparent"
									}`}
								>
									{mode.icon}
									<span className="text-9px text-text-primary">
										{t(`modes.${mode.value}` as never)}
									</span>
								</button>
							))}
						</div>
					</div>

					{settings.mode === "blur" && (
						<div>
							<div className="flex items-center justify-between mb-1">
								<span id={`${uid}-blur`} className="text-10px text-text-secondary">
									{t("blurAmount")}
								</span>
								<span className="text-10px text-text-muted font-mono">
									{settings.blurAmount}px
								</span>
							</div>
							<Slider
								aria-labelledby={`${uid}-blur`}
								min={0}
								max={50}
								step={1}
								value={[settings.blurAmount]}
								onValueChange={(value) =>
									updateSettings({ blurAmount: value[0] })
								}
							/>
						</div>
					)}

					{settings.mode === "color" && (
						<div>
							<span id={`${uid}-color`} className="text-10px text-text-secondary block mb-2">
								{t("backgroundColor")}
							</span>
							<div className="grid grid-cols-8 gap-1 mb-2">
								{PRESET_COLORS.map((color) => (
									<button
										key={color}
										onClick={() => updateSettings({ backgroundColor: color })}
										className={`w-6 h-6 rounded border-2 transition-all ${
											settings.backgroundColor === color
												? "border-primary scale-110"
												: "border-transparent hover:scale-105"
										}`}
										style={{ backgroundColor: color }}
									/>
								))}
							</div>
							<input
								type="color"
								aria-labelledby={`${uid}-color`}
								value={settings.backgroundColor}
								onChange={(e) =>
									updateSettings({ backgroundColor: e.target.value })
								}
								className="w-full h-8 rounded cursor-pointer"
							/>
						</div>
					)}

					{settings.mode === "image" && (
						<div>
							<span className="text-10px text-text-secondary block mb-2">
								{t("backgroundImage")}
							</span>
							<button
								onClick={() => {
									const input = document.createElement("input");
									input.type = "file";
									input.accept = "image/*";
									input.onchange = async (e) => {
										const file = (e.target as HTMLInputElement).files?.[0];
										if (file) {
											const url = URL.createObjectURL(file);
											updateSettings({ backgroundImageUrl: url });
											const engine = getBackgroundRemovalEngine();
											if (engine) {
												await engine.setBackgroundImage(url);
											}
										}
									};
									input.click();
								}}
								className="w-full py-2 bg-background-secondary hover:bg-background-primary text-text-primary rounded text-10px transition-colors flex items-center justify-center gap-2"
							>
								<ImageIcon size={14} />
								{t("chooseImage")}
							</button>
							{settings.backgroundImageUrl && (
								<div className="mt-2 text-9px text-text-muted truncate">
									{t("imageLoaded")}
								</div>
							)}
						</div>
					)}

					<div>
						<div className="flex items-center justify-between mb-1">
							<span id={`${uid}-edge`} className="text-10px text-text-secondary">
								{t("edgeSmoothing")}
							</span>
							<span className="text-10px text-text-muted font-mono">
								{settings.edgeBlur}
							</span>
						</div>
						<Slider
							aria-labelledby={`${uid}-edge`}
							min={0}
							max={10}
							step={1}
							value={[settings.edgeBlur]}
							onValueChange={(value) => updateSettings({ edgeBlur: value[0] })}
						/>
					</div>

					<div>
						<div className="flex items-center justify-between mb-1">
							<span id={`${uid}-detection`} className="text-10px text-text-secondary">
								{t("detectionThreshold")}
							</span>
							<span className="text-10px text-text-muted font-mono">
								{Math.round(settings.threshold * 100)}%
							</span>
						</div>
						<Slider
							aria-labelledby={`${uid}-detection`}
							min={0}
							max={100}
							step={1}
							value={[settings.threshold * 100]}
							onValueChange={(value) =>
								updateSettings({ threshold: value[0] / 100 })
							}
						/>
					</div>

					<div className="flex items-start gap-2 p-2 bg-primary/10 rounded border border-primary/20">
						<Info size={14} className="text-primary flex-shrink-0 mt-0.5" />
						<p className="text-9px text-text-muted">
							{t("info")}
						</p>
					</div>
				</div>
			)}
		</div>
	);
};

export default BackgroundRemovalSection;
