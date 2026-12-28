/**
 * The Inspector's Motion section: the project Look first, then an Advanced
 * row with the knobs from MOTION_KNOBS, the Follow picker, the clip toggles,
 * the project-level toggles and "Save as my graphic". Every knob change is
 * one `applyMotionToClip` call, so one undo step. A hand-edited clip shows
 * "Custom" until a knob changes; the change starts from the Look's spec.
 */

import { ChevronDown, Loader2, Save } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { type ClipMotion, DEFAULT_LOOK, type Look, LOOKS } from "@/lib/template/components/motion";
import { toast } from "../../stores/notification-store";
import { useProjectStore } from "../../stores/project-store";
import { useUIStore } from "../../stores/ui-store";
import {
	applyMotionToClip,
	getClipMotion,
	getClipMotionEntry,
	getProjectMotionSettings,
	inPlaceOptions,
	setProjectLook,
	setProjectMotionSettings,
} from "../motion/apply-motion";
import { callComponentTool } from "../motion/component-tools";
import { findEditorClip } from "../motion/editor-clips";
import { addGuestGraphicKind } from "../motion/guest-kinds";
import {
	CUSTOM_VALUE,
	FOLLOW_OPTIONS,
	followValue,
	knobOptionLabel,
	knobRows,
	type MotionChange,
	nextSpec,
	toggleRows,
} from "../motion/inspector-model";
import type { ProjectMotionSettings } from "../motion/types";

const selectCls =
	"w-full text-11px px-2 py-1 rounded-lg border border-border bg-background text-text-primary";
const labelCls = "text-10px text-text-secondary";

const FALLBACK_SETTINGS: ProjectMotionSettings = {
	look: DEFAULT_LOOK,
	soundsEnabled: true,
	density: "medium",
	snapToBeat: true,
	avoidFace: true,
	motionVersion: 0,
};

function readSettings(): ProjectMotionSettings {
	try {
		return getProjectMotionSettings();
	} catch {
		return FALLBACK_SETTINGS;
	}
}

function readClipMotion(clipId: string): ClipMotion | null {
	try {
		return getClipMotion(clipId);
	} catch {
		return null;
	}
}

export const MotionSection: React.FC<{ clipId: string }> = ({ clipId }) => {
	const t = useTranslations("inspectorSections.motionSection");
	/** Knob values come from lib (the MCP reads them); translate at display by value. */
	const optionLabel = (opt: string) =>
		t.has(`options.${opt}` as never) ? t(`options.${opt}` as never) : knobOptionLabel(opt);
	const modifiedAt = useProjectStore((s) => s.project.modifiedAt);
	const [settings, setSettings] = useState<ProjectMotionSettings>(readSettings);
	const [motion, setMotion] = useState<ClipMotion | null>(() => readClipMotion(clipId));
	const [advancedOpen, setAdvancedOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [saving, setSaving] = useState(false);
	/** The name being typed for Save as my graphic; null while the field is closed. */
	const [saveName, setSaveName] = useState<string | null>(null);

	// The contract functions are not reactive: re-read on every project change.
	useEffect(() => {
		void modifiedAt;
		setMotion(readClipMotion(clipId));
		setSettings(readSettings());
	}, [clipId, modifiedAt]);

	// The graphic kind a clip came from (floating_clip, keyword_pop…) picks the
	// kind's own defaults under the Look; a plain clip has none.
	const kind = useMemo(() => {
		void modifiedAt;
		try {
			return getClipMotionEntry(clipId)?.kind;
		} catch {
			return undefined;
		}
	}, [clipId, modifiedAt]);
	const unframed = useMemo(() => findEditorClip(clipId)?.kind !== "media", [clipId]);
	const ctx = useMemo(() => ({ look: settings.look, kind, unframed }), [settings.look, kind, unframed]);
	const rows = useMemo(() => knobRows(motion, ctx), [motion, ctx]);
	const toggles = useMemo(() => toggleRows(motion, ctx), [motion, ctx]);
	const follow = followValue(motion);
	const isCustom = motion === CUSTOM_VALUE;

	const change = useCallback(
		async (c: MotionChange) => {
			const spec = nextSpec(motion, c, ctx);
			setBusy(true);
			try {
				const res = await applyMotionToClip(clipId, spec, inPlaceOptions(clipId, [c.knob]));
				if (!res.ok) {
					toast.error(t("toastTitle"), res.error || t("applyFailed"));
					return;
				}
				setMotion(res.applied);
				if (res.tracking?.fellBack) {
					toast.warning(t("toastTitle"), t("trackingLost"));
				}
			} catch (err) {
				toast.error(t("toastTitle"), err instanceof Error ? err.message : String(err));
			} finally {
				setBusy(false);
			}
		},
		[clipId, motion, ctx, t],
	);

	const changeLook = useCallback(async (look: Look) => {
		setBusy(true);
		try {
			await setProjectLook(look, { recompile: true });
			setSettings(readSettings());
		} catch (err) {
			toast.error(t("look"), err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(false);
		}
	}, [t]);

	const patchProject = useCallback((patch: Partial<ProjectMotionSettings>) => {
		try {
			setSettings(setProjectMotionSettings(patch));
		} catch (err) {
			toast.error(t("toastTitle"), err instanceof Error ? err.message : String(err));
		}
	}, [t]);

	const saveAsMine = useCallback(async (rawName: string) => {
		const selected = useUIStore.getState().getSelectedClipIds();
		const clipIds = selected.length > 0 ? selected : [clipId];
		const name = rawName.trim();
		if (!name) return;
		setSaving(true);
		try {
			const res = await callComponentTool("template_component_save", { clipIds, name });
			if (res.ok) {
				toast.success(t("savedTitle"), t("savedBody", { name }));
				setSaveName(null);
				return;
			}
			if (!getEditorHost().storage.account) {
				const slug = `guest_${name.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "") || "graphic"}_${Date.now().toString(36)}`;
				const stored = await addGuestGraphicKind({ slug, name, mine: true });
				if (stored) {
					setSaveName(null);
					toast.success(t("savedLocalTitle"), t("savedLocalBody", { name }));
					return;
				}
			}
			toast.error(t("saveAsMine"), res.error || t("saveFailed"));
		} finally {
			setSaving(false);
		}
	}, [clipId, t]);

	return (
		<div className="space-y-3">
			<div className="space-y-1">
				<div className="flex items-center justify-between">
					<span className={labelCls}>{t("look")}</span>
					{busy && <Loader2 size={10} className="animate-spin text-primary" />}
				</div>
				<select
					className={selectCls}
					value={settings.look}
					disabled={busy}
					aria-label={t("look")}
					onChange={(e) => void changeLook(e.target.value as Look)}
				>
					{LOOKS.map((look) => (
						<option key={look} value={look}>
							{t(`looks.${look}` as never)}
						</option>
					))}
				</select>
				<p className="text-10px text-text-muted">
					{isCustom
						? t("customHint")
						: t("lookHint")}
				</p>
			</div>

			<button
				type="button"
				onClick={() => setAdvancedOpen((o) => !o)}
				aria-expanded={advancedOpen}
				className="flex items-center gap-1.5 text-10px font-medium text-text-secondary hover:text-text-primary transition-colors"
			>
				<ChevronDown size={10} className={`transition-transform ${advancedOpen ? "" : "-rotate-90"}`} />
				{t("advanced")}
			</button>

			{advancedOpen && (
				<div className="space-y-3 pl-1">
					<div className="grid grid-cols-2 gap-x-2 gap-y-1.5">
						{rows.map((row) => (
							<label key={row.key} className="space-y-0.5">
								<span className={labelCls}>{t(`knobs.${row.key}` as never)}</span>
								<select
									className={selectCls}
									value={row.value}
									disabled={busy}
									aria-label={t(`knobs.${row.key}` as never)}
									onChange={(e) => void change({ knob: row.key, value: e.target.value })}
								>
									{row.custom && <option value={CUSTOM_VALUE}>{t("custom")}</option>}
									{row.options.map((opt) => (
										<option key={opt} value={opt}>
											{optionLabel(opt)}
										</option>
									))}
								</select>
							</label>
						))}
						<label className="space-y-0.5">
							<span className={labelCls}>{t("follow")}</span>
							<select
								className={selectCls}
								value={follow}
								disabled={busy}
								aria-label={t("follow")}
								onChange={(e) => void change({ knob: "follow", value: e.target.value })}
							>
								{isCustom && <option value={CUSTOM_VALUE}>{t("custom")}</option>}
								{FOLLOW_OPTIONS.map((opt) => (
									<option key={opt.value} value={opt.value}>
										{t(`followOptions.${opt.value}` as never)}
									</option>
								))}
							</select>
						</label>
					</div>

					<div className="grid grid-cols-2 gap-x-2 gap-y-1">
						{toggles.map((tg) => (
							<label key={tg.key} className="flex items-center gap-1.5 text-10px text-text-secondary">
								<input
									type="checkbox"
									checked={tg.value === true}
									ref={(el) => {
										if (el) el.indeterminate = tg.value === null;
									}}
									disabled={busy}
									onChange={(e) => void change({ knob: tg.key, value: e.target.checked })}
								/>
								{t(`toggles.${tg.key}` as never)}
							</label>
						))}
					</div>

					<div className="pt-2 border-t border-border space-y-1.5">
						<h4 className="text-10px font-medium text-text-muted">{t("project")}</h4>
						<div className="grid grid-cols-2 gap-x-2 gap-y-1">
							<label className="flex items-center gap-1.5 text-10px text-text-secondary">
								<input
									type="checkbox"
									checked={settings.soundsEnabled}
									onChange={(e) => patchProject({ soundsEnabled: e.target.checked })}
								/>
								{t("graphicsSounds")}
							</label>
							<label className="flex items-center gap-1.5 text-10px text-text-secondary">
								<input
									type="checkbox"
									checked={settings.snapToBeat}
									onChange={(e) => patchProject({ snapToBeat: e.target.checked })}
								/>
								{t("toggles.snapToBeat")}
							</label>
							<label className="flex items-center gap-1.5 text-10px text-text-secondary">
								<input
									type="checkbox"
									checked={settings.avoidFace}
									onChange={(e) => patchProject({ avoidFace: e.target.checked })}
								/>
								{t("toggles.avoidFace")}
							</label>
						</div>
					</div>

					{saveName === null ? (
						<button
							type="button"
							data-graphic-save-open
							onClick={() => setSaveName("")}
							className="w-full py-2 rounded-lg text-10px font-medium bg-background-tertiary border border-border text-text-secondary hover:text-text-primary transition-all flex items-center justify-center gap-1"
						>
							<Save size={10} />
							{t("saveAsMine")}
						</button>
					) : (
						/* biome-ignore lint/a11y/noNoninteractiveElementInteractions: Escape from the name field or its buttons cancels the save; the form holds that shortcut for its own children */
						<form
							data-graphic-save-form
							className="flex items-center gap-1"
							onSubmit={(e) => {
								e.preventDefault();
								void saveAsMine(saveName);
							}}
							onKeyDown={(e) => {
								if (e.key !== "Escape") return;
								e.stopPropagation();
								setSaveName(null);
							}}
						>
							<input
								type="text"
								autoFocus
								aria-label={t("nameGraphic")}
								placeholder={t("nameGraphic")}
								value={saveName}
								onChange={(e) => setSaveName(e.target.value)}
								className="flex-1 min-w-0 text-11px px-2 py-1 rounded-lg border border-border bg-background text-text-primary placeholder:text-text-muted"
							/>
							<button
								type="submit"
								disabled={saving || !saveName.trim()}
								className="px-2 py-1 rounded text-10px font-medium bg-primary text-primary-foreground flex items-center gap-1 disabled:opacity-60"
							>
								{saving ? <Loader2 size={10} className="animate-spin" /> : <Save size={10} />}
								{t("save")}
							</button>
							<button
								type="button"
								onClick={() => setSaveName(null)}
								className="px-1 py-1 text-10px text-text-secondary hover:text-text-primary"
							>
								{t("cancel")}
							</button>
						</form>
					)}
				</div>
			)}
		</div>
	);
};

export default MotionSection;
