"use client";

import { useTranslations } from "use-intl";
import { useId } from "react";
import {
	PRESET_ORDER,
	PRESET_SIZES_PT,
	fromPoints,
	resolvePageSizePt,
	toPoints,
} from "../lib/model/page-sizes";
import type {
	CustomSizeUnit,
	DocumentPageSize,
	PageOrientation,
	PageSizePresetName,
} from "../lib/model/types";

type Props = {
	value: DocumentPageSize;
	onChange: (next: DocumentPageSize) => void;
	disabled?: boolean;
};

export function PageSizeControls({ value, onChange, disabled }: Props) {
	const t = useTranslations("documentEditor.pageSize");
	const baseId = useId();
	const presetId = `${baseId}-preset`;
	const orientationId = `${baseId}-orientation`;
	const unitId = `${baseId}-unit`;
	const widthId = `${baseId}-width`;
	const heightId = `${baseId}-height`;

	const resolved = resolvePageSizePt(value);
	const unit: CustomSizeUnit = value.kind === "custom" ? value.unit : "pt";
	const customW =
		value.kind === "custom"
			? fromPoints(value.widthPt, value.unit)
			: fromPoints(resolved.widthPt, unit);
	const customH =
		value.kind === "custom"
			? fromPoints(value.heightPt, value.unit)
			: fromPoints(resolved.heightPt, unit);

	return (
		<div
			style={{
				display: "flex",
				flexWrap: "wrap",
				gap: "0.5rem",
				alignItems: "end",
			}}
		>
			<div className="document-field" style={{ marginBottom: 0 }}>
				<label htmlFor={presetId}>{t("pageSize")}</label>
				<select
					id={presetId}
					disabled={disabled}
					value={value.kind === "preset" ? value.name : "custom"}
					onChange={(e) => {
						const v = e.target.value;
						if (v === "custom") {
							onChange({
								kind: "custom",
								widthPt: resolved.widthPt,
								heightPt: resolved.heightPt,
								unit: "mm",
							});
							return;
						}
						onChange({
							kind: "preset",
							name: v as PageSizePresetName,
							orientation:
								value.kind === "preset" ? value.orientation : "portrait",
						});
					}}
				>
					{PRESET_ORDER.map((name) => (
						<option key={name} value={name}>
							{t.has(`presets.${name}` as never)
								? t(`presets.${name}` as never)
								: PRESET_SIZES_PT[name].label}
						</option>
					))}
					<option value="custom">{t("custom")}</option>
				</select>
			</div>

			{value.kind === "preset" ? (
				<div className="document-field" style={{ marginBottom: 0 }}>
					<label htmlFor={orientationId}>{t("orientation")}</label>
					<select
						id={orientationId}
						disabled={disabled}
						value={value.orientation}
						onChange={(e) =>
							onChange({
								...value,
								orientation: e.target.value as PageOrientation,
							})
						}
					>
						<option value="portrait">{t("portrait")}</option>
						<option value="landscape">{t("landscape")}</option>
					</select>
				</div>
			) : (
				<>
					<div className="document-field" style={{ marginBottom: 0 }}>
						<label htmlFor={unitId}>{t("unit")}</label>
						<select
							id={unitId}
							disabled={disabled}
							value={value.unit}
							onChange={(e) => {
								const nextUnit = e.target.value as CustomSizeUnit;
								onChange({
									...value,
									unit: nextUnit,
								});
							}}
						>
							<option value="mm">mm</option>
							<option value="in">in</option>
							<option value="pt">pt</option>
						</select>
					</div>
					<div className="document-field" style={{ marginBottom: 0 }}>
						<label htmlFor={widthId}>{t("width")}</label>
						<input
							id={widthId}
							type="number"
							min={1}
							step="any"
							disabled={disabled}
							value={Number.isFinite(customW) ? customW : ""}
							onChange={(e) => {
								const n = Number(e.target.value);
								onChange({
									kind: "custom",
									unit: value.unit,
									widthPt: toPoints(n, value.unit),
									heightPt: value.heightPt,
								});
							}}
							style={{ width: "5.5rem" }}
						/>
					</div>
					<div className="document-field" style={{ marginBottom: 0 }}>
						<label htmlFor={heightId}>{t("height")}</label>
						<input
							id={heightId}
							type="number"
							min={1}
							step="any"
							disabled={disabled}
							value={Number.isFinite(customH) ? customH : ""}
							onChange={(e) => {
								const n = Number(e.target.value);
								onChange({
									kind: "custom",
									unit: value.unit,
									widthPt: value.widthPt,
									heightPt: toPoints(n, value.unit),
								});
							}}
							style={{ width: "5.5rem" }}
						/>
					</div>
				</>
			)}
		</div>
	);
}
