/**
 * BackgroundInspectorSection — pick or change the backdrop behind this video.
 *
 * Reachable whether or not the project already has a background: with none, the
 * first swatch creates the track; with one, a swatch re-skins it in place. That
 * matters because a pipeline bakes a backdrop into every video it generates and
 * the point of this panel is overriding it for one of them.
 *
 * The track is full-canvas and stretched to the content, so there is
 * deliberately no transform, trim or media-swap here.
 */

import { Loader2 } from "lucide-react";
import type React from "react";
import { useState } from "react";
import { useTranslations } from "use-intl";
import type { BackgroundPreset } from "../../services/background-generator";
import {
	applyBackgroundPreset,
	findBackgroundTrack,
	removeBackgroundTrack,
} from "../../services/background-track-ops";
import { toast } from "../../stores/notification-store";
import { useProjectStore } from "../../stores/project-store";
import { useShotstackMetadataStore } from "../../stores/shotstack-metadata-store";
import { BackgroundPresetPicker } from "../BackgroundPresetPicker";

export const BackgroundInspectorSection: React.FC = () => {
	const t = useTranslations("inspector.backgroundInspectorSection");
	const project = useProjectStore((state) => state.project);
	const backgroundClipData = useShotstackMetadataStore(
		(state) => state.metadata.backgroundClipData,
	);
	const [busyPresetId, setBusyPresetId] = useState<string | null>(null);

	const track = findBackgroundTrack(project);
	const clip = track?.clips[0];
	const presetId = clip ? backgroundClipData?.[clip.id]?.presetId : undefined;

	const handleSelect = async (preset: BackgroundPreset) => {
		setBusyPresetId(preset.id);
		try {
			const clipId = await applyBackgroundPreset(preset);
			if (!clipId) toast.error(t("applyFailed"));
		} catch (err) {
			console.error("[background] Failed to apply preset:", err);
			toast.error(t("applyFailed"));
		} finally {
			setBusyPresetId(null);
		}
	};

	const handleClear = async () => {
		await removeBackgroundTrack();
	};

	return (
		<div className="space-y-2">
			<p className="text-9px text-text-muted leading-relaxed">
				{track
					? t("hintExisting")
					: t("hintNew")}
			</p>

			<BackgroundPresetPicker
				selectedPresetId={presetId}
				onSelect={handleSelect}
				onClear={track ? handleClear : undefined}
				busyPresetId={busyPresetId}
			/>

			{busyPresetId && (
				<p className="text-9px text-text-muted flex items-center gap-1.5">
					<Loader2 size={10} className="animate-spin" />
					{t("rendering")}
				</p>
			)}
		</div>
	);
};
