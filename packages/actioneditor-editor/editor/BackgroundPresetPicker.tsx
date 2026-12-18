"use client";

import { Ban, Check } from "lucide-react";
import { useTranslations } from "use-intl";
import { useMemo, useState } from "react";
import {
	BACKGROUND_PRESETS,
	type BackgroundPreset,
} from "../services/background-generator";

type Category = "all" | BackgroundPreset["category"];

const CATEGORIES: Category[] = ["all", "solid", "gradient", "mesh", "pattern"];

export interface BackgroundPresetPickerProps {
	/** Currently applied preset, highlighted with a tick. */
	selectedPresetId?: string | null;
	onSelect: (preset: BackgroundPreset) => void;
	/** Shown as a "None" swatch when provided — clearing means different things
	 * to the pipeline default (disable) and to a single video (drop the track). */
	onClear?: () => void;
	/** Preset id currently being rasterised, if any. */
	busyPresetId?: string | null;
	disabled?: boolean;
	className?: string;
}

/**
 * The solid / gradient / mesh / pattern swatch grid, shared by the pipeline
 * Generate settings and the Inspector so a background looks the same wherever
 * it is chosen.
 */
export function BackgroundPresetPicker({
	selectedPresetId,
	onSelect,
	onClear,
	busyPresetId,
	disabled = false,
	className = "",
}: BackgroundPresetPickerProps) {
	const t = useTranslations("editorDialogs.backgroundPresetPicker");
	const presetName = (preset: BackgroundPreset) =>
		t.has(`presets.${preset.id}` as never) ? t(`presets.${preset.id}` as never) : preset.name;
	const [category, setCategory] = useState<Category>("all");

	const presets = useMemo(
		() =>
			BACKGROUND_PRESETS.filter(
				(preset) => category === "all" || preset.category === category,
			),
		[category],
	);

	return (
		<div className={className}>
			<div className="flex gap-1.5 mb-3 flex-wrap">
				{CATEGORIES.map((cat) => (
					<button
						key={cat}
						type="button"
						onClick={() => setCategory(cat)}
						className={`px-2.5 py-1 text-10px rounded-md transition-all ${
							category === cat
								? "bg-primary text-primary-foreground"
								: "bg-background-tertiary text-text-muted hover:text-text-secondary"
						}`}
					>
						{t(`categories.${cat}`)}
					</button>
				))}
			</div>

			<div className="grid grid-cols-4 gap-2">
				{onClear && (
					<button
						type="button"
						onClick={onClear}
						disabled={disabled}
						title={t("none")}
						className={`aspect-square rounded-lg border transition-all flex items-center justify-center bg-background-tertiary disabled:opacity-50 ${
							selectedPresetId
								? "border-border hover:border-primary/50"
								: "border-primary"
						}`}
					>
						<Ban size={14} className="text-text-muted" />
					</button>
				)}

				{presets.map((preset) => {
					const isSelected = preset.id === selectedPresetId;
					return (
						<button
							key={preset.id}
							type="button"
							onClick={() => onSelect(preset)}
							disabled={disabled || busyPresetId !== null}
							className={`aspect-square rounded-lg border transition-all overflow-hidden relative group disabled:opacity-50 ${
								isSelected
									? "border-primary ring-1 ring-primary"
									: "border-border hover:border-primary/50"
							}`}
							title={presetName(preset)}
							style={{ background: preset.thumbnail }}
						>
							{busyPresetId === preset.id && (
								<div className="absolute inset-0 bg-black/50 flex items-center justify-center">
									<div className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin" />
								</div>
							)}
							{isSelected && busyPresetId !== preset.id && (
								<div className="absolute inset-0 flex items-center justify-center">
									<span className="rounded-full bg-primary p-0.5">
										<Check size={10} className="text-gray-12" />
									</span>
								</div>
							)}
							<span className="absolute bottom-0 left-0 right-0 text-8px text-white bg-black/60 py-0.5 px-1 truncate opacity-0 group-hover:opacity-100 transition-opacity">
								{presetName(preset)}
							</span>
						</button>
					);
				})}
			</div>
		</div>
	);
}
