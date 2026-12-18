/**
 * PresenterSetupFields — who the presenter is and where it stands.
 *
 * Shared by the panel that adds a presenter and the inspector section that
 * edits one, because they are the same questions asked at two different times.
 * Splitting them is what left the inspector able to change only the script: a
 * clip whose character was wrong had to be deleted and rebuilt.
 *
 * Purely controlled — it owns no presenter state, only the transient business
 * of an upload in flight, so the create panel can keep its draft in component
 * state while the inspector writes each change straight onto the clip.
 */

import { ExternalLink, Loader2, Upload } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useId, useState } from "react";
import { useTranslations } from "use-intl";
import { uploadToAppStorage } from "@/lib/storage/app-upload";
import {
	isPresenterInScene,
	type PresenterMode,
	type PresenterPosition,
	type PresenterSetup,
} from "@/lib/editor/presenter-setup";
import type { AvatarManifest } from "@/lib/video-template/avatar";
import { toast } from "../../stores/notification-store";
import { useAvatarsStore } from "../../stores/avatars-store";

const selectCls =
	"w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary text-text-primary focus:ring-1 focus:ring-primary/50 outline-none";
const inputCls =
	"w-full text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary text-text-primary placeholder:text-text-muted focus:ring-1 focus:ring-primary/50 outline-none select-text";
const labelCls =
	"text-10px font-medium text-text-muted uppercase tracking-wider block mb-1";

export const PresenterSetupFields: React.FC<{
	setup: PresenterSetup;
	onChange: (patch: Partial<PresenterSetup>) => void;
	/**
	 * Start a fresh presenter on the first avatar in the manifest.
	 *
	 * Only for creating one. A saved presenter with no preset id was baked
	 * against whatever the manifest resolved at the time, and writing a guess
	 * onto its clip would change the character just for selecting it.
	 */
	autoSelectFirstPreset?: boolean;
}> = ({ setup, onChange, autoSelectFirstPreset = false }) => {
	const t = useTranslations("inspectorSections.presenterSetupFields");
	const uid = useId();
	const [avatarManifest, setAvatarManifest] = useState<AvatarManifest | null>(
		null,
	);
	const [uploadingChar, setUploadingChar] = useState(false);
	const [uploadingVrm, setUploadingVrm] = useState(false);
	const libraryAvatars = useAvatarsStore((s) => s.avatars);
	const fetchAvatars = useAvatarsStore((s) => s.fetchAvatars);
	const libraryLoaded = useAvatarsStore((s) => s.loaded);
	const libraryWithMesh = libraryAvatars.filter((a) => a.modelUrl);

	useEffect(() => {
		if (!libraryLoaded) void fetchAvatars();
	}, [libraryLoaded, fetchAvatars]);

	useEffect(() => {
		let cancelled = false;
		void (async () => {
			try {
				const { loadAvatarManifest } = await import(
					"@/lib/video-template/avatar"
				);
				const manifest = await loadAvatarManifest();
				if (cancelled) return;
				setAvatarManifest(manifest);
			} catch {
				/* manifest load failed — the preset grid stays empty */
			}
		})();
		return () => {
			cancelled = true;
		};
	}, []);

	// Only ever fills a blank, so it cannot overwrite the preset a draft already
	// has once the manifest finishes loading.
	useEffect(() => {
		if (!autoSelectFirstPreset || setup.avatarPresetId) return;
		const first = avatarManifest?.avatars[0]?.id;
		if (first) onChange({ avatarPresetId: first });
	}, [autoSelectFirstPreset, avatarManifest, setup.avatarPresetId, onChange]);

	const handleCharacterUpload = useCallback(
		async (fileList: FileList | null) => {
			const file = fileList?.[0];
			if (!file) return;
			setUploadingChar(true);
			try {
				const { url } = await uploadToAppStorage({
					blob: file,
					filename: file.name,
					contentType: file.type || "image/png",
				});
				if (url) {
					onChange({
						uploadedCharacterUrl: url,
						talkingObjectSource: "upload",
					});
				}
			} catch {
				toast.error(t("uploadFailed"), t("characterUploadFailed"));
			} finally {
				setUploadingChar(false);
			}
		},
		[onChange, t],
	);

	const handleVrmUpload = useCallback(
		async (fileList: FileList | null) => {
			const file = fileList?.[0];
			if (!file) return;
			setUploadingVrm(true);
			try {
				const { url } = await uploadToAppStorage({
					blob: file,
					filename: file.name,
					contentType: "model/gltf-binary",
				});
				if (url) {
					onChange({ avatarCustomGlbUrl: url, avatarSource: "custom" });
					toast.success(t("vrmUploadedTitle"), t("vrmUploadedBody"));
				}
			} catch {
				toast.error(t("uploadFailed"), t("vrmUploadFailed"));
			} finally {
				setUploadingVrm(false);
			}
		},
		[onChange, t],
	);

	const inScene = isPresenterInScene(setup);

	return (
		<div className="space-y-4">
			<div>
				<label htmlFor={`${uid}-mode`} className={labelCls}>{t("mode")}</label>
				<select
					id={`${uid}-mode`}
					value={setup.mode}
					onChange={(e) => onChange({ mode: e.target.value as PresenterMode })}
					className={selectCls}
				>
					<option value="avatar">{t("modeAvatar")}</option>
					<option value="talking-object">{t("modeTalkingObject")}</option>
				</select>
			</div>

			{setup.mode === "avatar" && (
				<div className="space-y-2">
					<div>
						<span className={labelCls}>{t("chooseAvatar")}</span>
						{avatarManifest &&
							avatarManifest.avatars.length > 0 &&
							setup.avatarSource === "preset" && (
								<div className="grid grid-cols-4 gap-1.5 mb-2">
									{avatarManifest.avatars.map((av) => (
										<button
											key={av.id}
											type="button"
											onClick={() => onChange({ avatarPresetId: av.id })}
											title={av.label}
											className={`relative flex flex-col items-center rounded-lg border-2 p-1 transition-all cursor-pointer hover:border-primary/60 ${
												setup.avatarPresetId === av.id
													? "border-primary bg-primary/10 shadow-sm"
													: "border-border bg-background-secondary hover:bg-primary/5"
											}`}
										>
											{av.thumbnail ? (
												<img
													src={av.thumbnail}
													alt={av.label}
													className="w-12 h-12 object-contain rounded"
												/>
											) : (
												<div className="w-12 h-12 rounded bg-background flex items-center justify-center text-4">
													🧑
												</div>
											)}
											<span className="text-9px text-text-muted mt-0.5 truncate w-full text-center">
												{av.label}
											</span>
										</button>
									))}
								</div>
							)}

						<div className="flex items-center gap-2 text-10px">
							{avatarManifest?.browseMoreUrl && (
								<a
									href={avatarManifest.browseMoreUrl}
									target="_blank"
									rel="noopener noreferrer"
									className="text-primary hover:underline flex items-center gap-0.5"
								>
									<ExternalLink className="w-2.5 h-2.5" /> {t("browseMore")}
								</a>
							)}
							{avatarManifest?.createYourOwnUrl && (
								<a
									href={avatarManifest.createYourOwnUrl}
									target="_blank"
									rel="noopener noreferrer"
									className="text-primary hover:underline flex items-center gap-0.5"
								>
									<ExternalLink className="w-2.5 h-2.5" /> {t("createYourOwn")}
								</a>
							)}
						</div>
					</div>

					{libraryWithMesh.length > 0 ? (
						<div>
							<label htmlFor={`${uid}-character`} className={labelCls}>{t("libraryCharacter")}</label>
							<select
								id={`${uid}-character`}
								value={
									libraryWithMesh.find((a) => a.modelUrl === setup.avatarCustomGlbUrl)?.id ??
									""
								}
								onChange={(e) => {
									const row = libraryWithMesh.find((a) => a.id === e.target.value);
									if (!row?.modelUrl) return;
									onChange({
										avatarSource: "custom",
										avatarCustomGlbUrl: row.modelUrl,
									});
								}}
								className={selectCls}
							>
								<option value="">{t("libraryPlaceholder")}</option>
								{libraryWithMesh.map((a) => (
									<option key={a.id} value={a.id}>
										{a.name}
									</option>
								))}
							</select>
						</div>
					) : null}

					<div>
						<label htmlFor={`${uid}-source`} className={labelCls}>{t("source")}</label>
						<select
							id={`${uid}-source`}
							value={setup.avatarSource}
							onChange={(e) =>
								onChange({
									avatarSource: e.target.value as "preset" | "custom",
								})
							}
							className={selectCls}
						>
							<option value="preset">{t("sourcePreset")}</option>
							<option value="custom">{t("sourceCustom")}</option>
						</select>
					</div>

					{setup.avatarSource === "custom" && (
						<div className="space-y-1.5">
							<label className="flex items-center justify-center gap-1.5 w-full text-1 px-2 py-2 rounded-lg border border-dashed border-border bg-background-secondary cursor-pointer hover:border-primary/50 hover:bg-primary/5 transition-colors text-text-secondary hover:text-text-primary">
								{uploadingVrm ? (
									<Loader2 className="w-3.5 h-3.5 animate-spin" />
								) : (
									<Upload className="w-3.5 h-3.5" />
								)}
								{setup.avatarCustomGlbUrl
									? t("replaceVrm")
									: t("uploadVrm")}
								<input
									type="file"
									accept=".vrm,.glb"
									className="hidden"
									onChange={(e) => void handleVrmUpload(e.target.files)}
								/>
							</label>
							<p className="text-9px text-text-muted">
								{t.rich("createAt", {
									link: (chunks) => (
										<a
											href="https://studio.m3org.com"
											target="_blank"
											rel="noopener noreferrer"
											className="text-primary hover:underline"
										>
											{chunks}
										</a>
									),
								})}
							</p>
						</div>
					)}
				</div>
			)}

			{setup.mode === "talking-object" && (
				<div className="space-y-2">
					<div className="grid grid-cols-2 gap-2">
						<div>
							<label htmlFor={`${uid}-source2`} className={labelCls}>{t("source")}</label>
							<select
								id={`${uid}-source2`}
								value={setup.talkingObjectSource}
								onChange={(e) =>
									onChange({
										talkingObjectSource: e.target.value as "ai" | "upload",
									})
								}
								className={selectCls}
							>
								<option value="ai">{t("sourceAi")}</option>
								<option value="upload">{t("sourceUpload")}</option>
							</select>
						</div>
						<div>
							<label htmlFor={`${uid}-render`} className={labelCls}>{t("render")}</label>
							<select
								id={`${uid}-render`}
								value={setup.talkingObjectMode}
								onChange={(e) =>
									onChange({ talkingObjectMode: e.target.value as "2d" | "3d" })
								}
								className={selectCls}
							>
								<option value="2d">{t("render2d")}</option>
								<option value="3d">{t("render3d")}</option>
							</select>
						</div>
					</div>
					{setup.talkingObjectSource === "ai" ? (
						<input
							type="text"
							value={setup.talkingObjectSubject}
							onChange={(e) =>
								onChange({ talkingObjectSubject: e.target.value })
							}
							placeholder={t("propPlaceholder")}
							className={inputCls}
						/>
					) : (
						<div className="space-y-1.5">
							<label className="flex items-center justify-center gap-1.5 w-full text-1 px-2 py-2 rounded-lg border border-dashed border-border bg-background-secondary cursor-pointer hover:border-primary/50 hover:bg-primary/5 transition-colors text-text-secondary hover:text-text-primary">
								{uploadingChar ? (
									<Loader2 className="w-3.5 h-3.5 animate-spin" />
								) : (
									<Upload className="w-3.5 h-3.5" />
								)}
								{setup.uploadedCharacterUrl
									? t("replaceCharacter")
									: t("uploadCharacter")}
								<input
									type="file"
									accept="image/*"
									className="hidden"
									onChange={(e) => void handleCharacterUpload(e.target.files)}
								/>
							</label>
							{setup.uploadedCharacterUrl && (
								<img
									src={setup.uploadedCharacterUrl}
									alt={t("characterAlt")}
									className="h-16 rounded-lg border border-border object-contain bg-background-secondary mx-auto"
								/>
							)}
						</div>
					)}
					<div>
						<label htmlFor={`${uid}-mouth`} className={labelCls}>{t("mouthKit")}</label>
						<select
							id={`${uid}-mouth`}
							value={setup.mouthSet}
							onChange={(e) => onChange({ mouthSet: e.target.value })}
							className={selectCls}
						>
							<option value="default">{t("mouthDefault")}</option>
						</select>
					</div>
					{setup.talkingObjectMode === "3d" && (
						<input
							type="text"
							value={setup.avatarCustomGlbUrl}
							onChange={(e) => onChange({ avatarCustomGlbUrl: e.target.value })}
							placeholder={t("glbPlaceholder")}
							className={inputCls}
						/>
					)}
				</div>
			)}

			{setup.mode === "avatar" && (
				<div>
					<label htmlFor={`${uid}-placement`} className={labelCls}>{t("placement")}</label>
					<select
						id={`${uid}-placement`}
						value={setup.placement}
						onChange={(e) =>
							onChange({
								placement: e.target.value as PresenterSetup["placement"],
							})
						}
						className={selectCls}
					>
						<option value="overlay">{t("placementOverlay")}</option>
						<option value="in-scene">{t("placementInScene")}</option>
					</select>
					{inScene && (
						<p className="text-10px text-text-muted mt-1 leading-relaxed">
							{t("inSceneHint")}
						</p>
					)}
				</div>
			)}

			{!inScene && (
				<div className="space-y-2">
					<div>
						<label htmlFor={`${uid}-position`} className={labelCls}>{t("position")}</label>
						<select
							id={`${uid}-position`}
							value={setup.position}
							onChange={(e) =>
								onChange({ position: e.target.value as PresenterPosition })
							}
							className={selectCls}
						>
							{(["corner", "side", "center", "full"] as const).map((s) => (
								<option key={s} value={s}>
									{t(`positions.${s}`)}
								</option>
							))}
						</select>
					</div>
					<div>
						<div className="flex justify-between items-center mb-1">
							<label htmlFor={`${uid}-size`} className={labelCls} style={{ marginBottom: 0 }}>
								{t("size")}
							</label>
							<span className="text-10px font-semibold text-primary">
								{Math.round(setup.size * 100)}%
							</span>
						</div>
						<input
							id={`${uid}-size`}
							type="range"
							min={0.1}
							max={1}
							step={0.05}
							value={setup.size}
							onChange={(e) => onChange({ size: parseFloat(e.target.value) })}
							className="w-full h-1.5 accent-primary"
						/>
					</div>
				</div>
			)}
		</div>
	);
};

export default PresenterSetupFields;
