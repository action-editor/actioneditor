"use client";

import { ChevronDown, ChevronUp, Plus, Trash2, X } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useEffect, useMemo, useState } from "react";
import {
	emptyLine,
	lineToSpeak,
	type SceneLine,
} from "@/lib/ai-content/storyboard";
import { splitScriptForScenes } from "@/lib/avatar/script-words";
import {
	aiStorylineJsonError,
	emptyAiStorylineDraft,
	emptyEditorScene,
	isHttpMediaUrl,
	type MergeAiStorylineDraft,
	parseAiStorylineDraft,
	stillUrlForAvatarId,
	stringifyAiStorylineDraft,
} from "@/lib/bulk-generate/merge-ai-spec";
import { clampClipDuration, clipDurationForLine } from "@/lib/speech/placement";
import type { StorylineSceneDraft } from "@/lib/storyline/draft";
import { useAvatarsStore } from "../../stores/avatars-store";
import { ScriptTranslationBox } from "../inspector/ScriptTranslationBox";
import { MediaImg } from "../LocalMediaElements";
import { VoiceSelect } from "../VoiceSelect";

const FIELD =
	"mt-0.5 w-full rounded border border-border bg-background px-1.5 py-1 text-10px text-text-primary outline-none focus:border-primary";

export const AvatarLibrarySelect: React.FC<{
	value: string;
	onChange: (avatarId: string, stillUrl: string | null) => void;
	className?: string;
	noneLabel?: string;
	allowCustom?: boolean;
	disabled?: boolean;
}> = ({
	value,
	onChange,
	className,
	noneLabel,
	allowCustom = true,
	disabled,
}) => {
	const t = useTranslations("editorMisc.mergeStoryline");
	const avatars = useAvatarsStore((s) => s.avatars);
	const fetchAvatars = useAvatarsStore((s) => s.fetchAvatars);
	const loaded = useAvatarsStore((s) => s.loaded);

	useEffect(() => {
		if (!loaded) void fetchAvatars();
	}, [loaded, fetchAvatars]);

	const known = avatars.some((a) => a.id === value);
	const still = value ? stillUrlForAvatarId(value, avatars) : null;

	return (
		<div className="flex items-center gap-1">
			{still ? (
				<MediaImg
					src={still}
					alt=""
					className="h-6 w-6 shrink-0 rounded border border-border object-cover"
				/>
			) : null}
			<select
				value={value}
				disabled={disabled}
				onChange={(e) => {
					const id = e.target.value;
					onChange(id, id ? stillUrlForAvatarId(id, avatars) : null);
				}}
				className={className ?? FIELD}
			>
				<option value="">{noneLabel ?? t("whoSpeaks")}</option>
				{allowCustom && value && !known ? (
					<option value={value}>{t("notInLibrary", { id: value })}</option>
				) : null}
				{avatars.map((a) => (
					<option key={a.id} value={a.id}>
						{a.name}
					</option>
				))}
			</select>
		</div>
	);
};

function lineOf(scene: StorylineSceneDraft): SceneLine {
	return scene.lines[0] ?? emptyLine();
}

function withLine(
	scene: StorylineSceneDraft,
	patch: Partial<SceneLine>,
): StorylineSceneDraft {
	const line = { ...lineOf(scene), ...patch, startSec: 0 };
	return {
		...scene,
		lines: [line],
		durationSec: clipDurationForLine(lineToSpeak(line), scene.durationSec),
	};
}

const SceneCard: React.FC<{
	scene: StorylineSceneDraft;
	index: number;
	total: number;
	onChange: (scene: StorylineSceneDraft) => void;
	onAvatarResolved: (avatarId: string, stillUrl: string | null) => void;
	onMove: (to: number) => void;
	onRemove: () => void;
}> = ({
	scene,
	index,
	total,
	onChange,
	onAvatarResolved,
	onMove,
	onRemove,
}) => {
	const t = useTranslations("editorMisc.mergeStoryline");
	const line = lineOf(scene);
	const script = line.script;
	const overflow = splitScriptForScenes(script);
	const clipSec = clipDurationForLine(script, scene.durationSec);

	return (
		<div className="space-y-1.5 rounded border border-border/70 bg-background p-1.5">
			<div className="flex items-center justify-between gap-1">
				<p className="text-10px font-medium text-text-secondary">
					{script.trim()
						? t("scene", { number: index + 1 })
						: t("sceneMotionOnly", { number: index + 1 })}
				</p>
				<div className="flex items-center gap-0.5">
					<button
						type="button"
						disabled={index === 0}
						onClick={() => onMove(index - 1)}
						className="rounded border border-border px-1 py-0.5 text-text-muted disabled:opacity-30"
						title={t("moveUp")}
						aria-label={t("moveSceneUp")}
					>
						<ChevronUp size={11} />
					</button>
					<button
						type="button"
						disabled={index === total - 1}
						onClick={() => onMove(index + 1)}
						className="rounded border border-border px-1 py-0.5 text-text-muted disabled:opacity-30"
						title={t("moveDown")}
						aria-label={t("moveSceneDown")}
					>
						<ChevronDown size={11} />
					</button>
					<button
						type="button"
						disabled={total <= 1}
						onClick={onRemove}
						className="rounded border border-border px-1 py-0.5 text-text-muted hover:text-red-11 disabled:opacity-30"
						title={t("deleteScene")}
						aria-label={t("deleteScene")}
					>
						<Trash2 size={11} />
					</button>
				</div>
			</div>
			<label className="block text-9px text-text-muted">
				{t("motionPrompt")}
				<textarea
					value={scene.motionPrompt}
					onChange={(e) => onChange({ ...scene, motionPrompt: e.target.value })}
					rows={2}
					placeholder={t("motionPlaceholder")}
					className={FIELD}
				/>
			</label>
			{script.trim() ? (
				<p className="text-9px text-text-muted">
					{overflow.length > 1
						? t("clipLengthMore", { sec: clipSec, count: overflow.length - 1 })
						: t("clipLength", { sec: clipSec })}
				</p>
			) : (
				<label className="block text-9px text-text-muted">
					{t("clipLengthLabel")}
					<input
						type="number"
						min={1}
						max={5}
						step={0.5}
						value={clampClipDuration(scene.durationSec)}
						onChange={(e) => {
							if (e.target.value === "") return;
							onChange({
								...scene,
								durationSec: clampClipDuration(e.target.value),
							});
						}}
						className={FIELD}
					/>
				</label>
			)}
			<p className="text-9px font-medium text-text-secondary">
				{t("narration")}
			</p>
			<div className="space-y-1 rounded border border-border/60 p-1.5">
				<AvatarLibrarySelect
					value={line.avatarId ?? ""}
					noneLabel={t("whoSpeaks")}
					className={FIELD}
					onChange={(avatarId, stillUrl) => {
						const next = withLine(scene, {
							avatarId: avatarId || undefined,
						});
						onChange(
							!isHttpMediaUrl(next.startFrameUrl) && stillUrl
								? { ...next, startFrameUrl: stillUrl }
								: next,
						);
						onAvatarResolved(avatarId, stillUrl);
					}}
				/>
				<textarea
					value={script}
					onChange={(e) =>
						onChange(
							withLine(scene, { script: e.target.value, translation: "" }),
						)
					}
					autoComplete="off"
					rows={2}
					placeholder={t("scriptPlaceholder")}
					className={FIELD}
				/>
				<ScriptTranslationBox
					script={script}
					voiceId={line.voiceId ?? ""}
					translation={line.translation ?? ""}
					onTranslationChange={(next) =>
						onChange(withLine(scene, { translation: next }))
					}
				/>
				<VoiceSelect
					value={line.voiceId ?? ""}
					onChange={(voiceId) =>
						onChange(withLine(scene, { voiceId, translation: "" }))
					}
					noneLabel={t("defaultVoice")}
					className={FIELD}
				/>
			</div>
			<label className="block text-9px text-text-muted">
				{t("startImage")}
				<input
					type="url"
					value={scene.startFrameUrl ?? ""}
					onChange={(e) =>
						onChange({ ...scene, startFrameUrl: e.target.value || null })
					}
					placeholder={t("startPlaceholder")}
					className={FIELD}
				/>
			</label>
			<label className="block text-9px text-text-muted">
				{t("endImage")}
				<input
					type="url"
					value={scene.endFrameUrl ?? ""}
					onChange={(e) =>
						onChange({ ...scene, endFrameUrl: e.target.value || null })
					}
					placeholder={t("endPlaceholder")}
					className={FIELD}
				/>
			</label>
		</div>
	);
};

export const MergeAiStorylineEditor: React.FC<{
	value: string;
	onSave: (next: string) => void;
	onClose: () => void;
	statusLabel?: string | null;
}> = ({ value, onSave, onClose, statusLabel }) => {
	const t = useTranslations("editorMisc.mergeStoryline");
	const parsed = useMemo(() => parseAiStorylineDraft(value), [value]);
	const invalidJson = Boolean(
		aiStorylineJsonError(value) || (value.trim() && !parsed),
	);
	const [draft, setDraft] = useState<MergeAiStorylineDraft>(
		() => parsed ?? emptyAiStorylineDraft(),
	);
	const [showJson, setShowJson] = useState(invalidJson);
	const [jsonDraft, setJsonDraft] = useState(value);
	const [jsonError, setJsonError] = useState(
		invalidJson ? t("cellInvalid") : "",
	);

	const commitCards = () => {
		onSave(stringifyAiStorylineDraft(draft));
		onClose();
	};

	const commitJson = () => {
		const syntax = aiStorylineJsonError(jsonDraft);
		if (syntax) {
			setJsonError(syntax);
			return;
		}
		const next = parseAiStorylineDraft(jsonDraft);
		if (jsonDraft.trim() && !next) {
			setJsonError(t("jsonInvalid"));
			return;
		}
		setJsonError("");
		onSave(
			jsonDraft.trim()
				? stringifyAiStorylineDraft(next ?? emptyAiStorylineDraft())
				: "",
		);
		onClose();
	};

	const patchScene = (index: number, scene: StorylineSceneDraft) => {
		setDraft((prev) => ({
			...prev,
			scenes: prev.scenes.map((s, i) =>
				i === index ? { ...scene, sortOrder: i } : s,
			),
		}));
	};

	return (
		<div className="absolute z-30 left-0 top-full mt-1 w-[22rem] max-w-[90vw] max-h-[28rem] overflow-y-auto rounded-lg border border-border bg-background-secondary p-2 shadow-lg">
			<div className="mb-1.5 flex items-center justify-between gap-2">
				<div className="min-w-0">
					<span className="text-9px font-semibold uppercase tracking-wider text-text-secondary">
						{t("title")}
					</span>
					{statusLabel ? (
						<p className="truncate text-9px text-text-muted">{statusLabel}</p>
					) : null}
				</div>
				<button
					type="button"
					onClick={onClose}
					className="p-0.5 text-text-muted hover:text-text-primary"
					aria-label={t("close")}
				>
					<X size={12} />
				</button>
			</div>
			<p className="mb-1.5 text-8px leading-relaxed text-text-muted">
				{t("intro")}
			</p>

			{showJson ? (
				<>
					<textarea
						value={jsonDraft}
						onChange={(e) => {
							setJsonDraft(e.target.value);
							setJsonError("");
						}}
						rows={12}
						className="w-full resize-y rounded border border-border bg-background-tertiary px-1.5 py-1 font-mono text-10px text-text-primary outline-none focus:border-primary"
						spellCheck={false}
					/>
					{jsonError ? (
						<p className="mt-1 text-9px text-red-11">{jsonError}</p>
					) : null}
					<div className="mt-1.5 flex items-center justify-between gap-1">
						<button
							type="button"
							onClick={() => {
								const next = parseAiStorylineDraft(jsonDraft);
								if (next) setDraft(next);
								setShowJson(false);
							}}
							className="text-9px text-text-muted hover:text-text-primary"
						>
							{t("sceneCards")}
						</button>
						<button
							type="button"
							onClick={commitJson}
							className="rounded border border-primary/40 bg-primary/15 px-1.5 py-0.5 text-9px font-semibold text-primary"
						>
							{t("save")}
						</button>
					</div>
				</>
			) : (
				<>
					<div className="mb-1.5 grid grid-cols-2 gap-1">
						<label className="text-9px text-text-muted">
							{t("layout")}
							<select
								value={draft.layout}
								onChange={(e) =>
									setDraft((prev) => ({
										...prev,
										layout:
											e.target.value === "alternate"
												? "alternate"
												: "shared_scene",
									}))
								}
								className={FIELD}
							>
								<option value="shared_scene">shared_scene</option>
								<option value="alternate">alternate</option>
							</select>
						</label>
						<label className="text-9px text-text-muted">
							{t("fillsKey")}
							<input
								value={draft.targetKey}
								onChange={(e) =>
									setDraft((prev) => ({ ...prev, targetKey: e.target.value }))
								}
								className={FIELD}
							/>
						</label>
					</div>
					<div className="space-y-1.5">
						{draft.scenes.map((scene, index) => (
							<SceneCard
								key={`${scene.id ?? "scene"}-${index}`}
								scene={scene}
								index={index}
								total={draft.scenes.length}
								onChange={(next) => patchScene(index, next)}
								onAvatarResolved={(avatarId, stillUrl) =>
									setDraft((prev) => {
										const avatars = { ...prev.avatars };
										if (!avatarId) return prev;
										if (stillUrl) avatars[avatarId] = stillUrl;
										else if (!(avatarId in avatars)) avatars[avatarId] = "";
										return { ...prev, avatars };
									})
								}
								onMove={(to) =>
									setDraft((prev) => {
										const scenes = [...prev.scenes];
										const [moved] = scenes.splice(index, 1);
										scenes.splice(to, 0, moved);
										return {
											...prev,
											scenes: scenes.map((s, i) => ({ ...s, sortOrder: i })),
										};
									})
								}
								onRemove={() =>
									setDraft((prev) => ({
										...prev,
										scenes: prev.scenes
											.filter((_, i) => i !== index)
											.map((s, i) => ({ ...s, sortOrder: i })),
									}))
								}
							/>
						))}
					</div>
					<button
						type="button"
						onClick={() =>
							setDraft((prev) => ({
								...prev,
								scenes: [...prev.scenes, emptyEditorScene(prev.scenes.length)],
							}))
						}
						className="mt-1.5 flex items-center gap-1 text-9px font-semibold text-text-secondary hover:text-text-primary"
					>
						<Plus size={11} /> {t("addScene")}
					</button>
					<div className="mt-1.5 flex items-center justify-between gap-1">
						<button
							type="button"
							onClick={() => {
								setJsonDraft(stringifyAiStorylineDraft(draft));
								setJsonError("");
								setShowJson(true);
							}}
							className="text-9px text-text-muted hover:text-text-primary"
						>
							{t("editJson")}
						</button>
						<button
							type="button"
							onClick={commitCards}
							className="rounded border border-primary/40 bg-primary/15 px-1.5 py-0.5 text-9px font-semibold text-primary"
						>
							{t("save")}
						</button>
					</div>
				</>
			)}
		</div>
	);
};
