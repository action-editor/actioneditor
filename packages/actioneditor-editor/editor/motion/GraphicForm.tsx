/**
 * The fields a Motion graphics tile opens, inline under its row: one set per
 * kind, from the kind's slots. Typing survives a missing picture, since the
 * Media Library can be clicked with the form open. A target field can be picked
 * on the preview (TargetPickOverlay), chosen by name or typed.
 */

import { Crosshair, Loader2 } from "lucide-react";
import type React from "react";
import { useEffect, useId, useMemo, useState } from "react";
import { useGraphicsSelectionStore } from "./graphics-selection-store";
import {
	type ClickValues,
	formatTargetBox,
	formFieldsFor,
	type GraphicFormField,
	needsLibraryMedia,
	type PanelKind,
	parseTargetBox,
	valuesForClick,
} from "./panel-model";
import { useGraphicText } from "./use-graphic-text";

const INPUT_CLS =
	"w-full text-11px px-2 py-1 rounded-lg border border-border bg-background text-text-primary placeholder:text-text-muted";

export const GraphicForm: React.FC<{
	kind: PanelKind;
	highlightedMediaUrl: string | null;
	highlightedMediaName: string | null;
	busy: boolean;
	/** Insert with these values. A returned message is shown here and the form stays open. */
	onSubmit: (values: Extract<ClickValues, { ok: true }>["values"]) => Promise<string | null>;
	onCancel: () => void;
}> = ({ kind, highlightedMediaUrl, highlightedMediaName, busy, onSubmit, onCancel }) => {
	const baseId = useId();
	const text = useGraphicText();
	const { t } = text;
	const fields = useMemo(() => formFieldsFor(kind), [kind]);
	const targetKey = fields.find((f) => f.control === "target")?.key ?? null;
	const [answers, setAnswers] = useState<Record<string, string>>({});
	const [error, setError] = useState<{ message: string; field?: string } | null>(null);
	const targetPick = useGraphicsSelectionStore((s) => s.targetPick);
	const startTargetPick = useGraphicsSelectionStore((s) => s.startTargetPick);
	const cancelTargetPick = useGraphicsSelectionStore((s) => s.cancelTargetPick);
	const setTargetOutline = useGraphicsSelectionStore((s) => s.setTargetOutline);
	const wantsMedia = needsLibraryMedia(kind);
	const targetValue = targetKey ? (answers[targetKey] ?? "") : "";

	const setAnswer = (key: string, value: string) => {
		setAnswers((prev) => ({ ...prev, [key]: value }));
		setError(null);
	};

	useEffect(() => {
		setTargetOutline(parseTargetBox(targetValue));
	}, [targetValue, setTargetOutline]);

	// Closing the form ends a pick and takes its outline off the preview.
	useEffect(
		() => () => {
			cancelTargetPick();
			setTargetOutline(null);
		},
		[cancelTargetPick, setTargetOutline],
	);

	const submit = async (e: React.FormEvent) => {
		e.preventDefault();
		if (busy) return;
		const filled = valuesForClick(kind, { highlightedMediaUrl, answers });
		if (!filled.ok) {
			setError({ message: text.clickError(kind, filled, fields), field: filled.field });
			if (filled.field) {
				e.currentTarget.querySelector<HTMLElement>(`[data-graphic-field="${filled.field}"]`)?.focus();
			}
			return;
		}
		const failure = await onSubmit(filled.values);
		if (failure) setError({ message: failure });
	};

	const control = (field: GraphicFormField, id: string, autoFocus: boolean) => {
		const common = {
			id,
			name: field.key,
			"data-graphic-field": field.key,
			value: answers[field.key] ?? "",
			placeholder: text.placeholder(kind, field),
			autoFocus,
			"aria-invalid": error?.field === field.key,
			className: INPUT_CLS,
		};
		if (field.control === "area") {
			return (
				<textarea
					{...common}
					rows={3}
					maxLength={field.multi ? undefined : field.maxLength}
					onChange={(e) => setAnswer(field.key, e.target.value)}
				/>
			);
		}
		const input = (
			<input
				{...common}
				type="text"
				maxLength={field.maxLength}
				onChange={(e) => setAnswer(field.key, e.target.value)}
			/>
		);
		if (field.control !== "target") return input;
		const pickingHere = targetPick !== null;
		return (
			<div className="space-y-1">
				{input}
				<div className="flex flex-wrap gap-1">
					<button
						type="button"
						data-graphic-target-pick
						aria-pressed={pickingHere}
						onClick={() => {
							if (pickingHere) {
								cancelTargetPick();
								return;
							}
							setError(null);
							startTargetPick((box) => {
								cancelTargetPick();
								setAnswer(field.key, formatTargetBox(box));
							});
						}}
						className={`inline-flex items-center gap-1 px-2 py-0.5 rounded border text-10px ${
							pickingHere ? "border-primary text-primary" : "border-border text-text-secondary hover:text-text-primary"
						}`}
					>
						<Crosshair size={10} />
						{pickingHere ? t("form.cancelPick") : t("form.pickOnPreview")}
					</button>
					{field.choices.map((choice) => (
						<button
							type="button"
							key={choice}
							data-graphic-target-choice={choice}
							aria-pressed={(answers[field.key] ?? "").trim().toLowerCase() === choice}
							onClick={() => setAnswer(field.key, choice)}
							className="px-2 py-0.5 rounded border border-border text-10px text-text-secondary hover:text-text-primary aria-pressed:border-primary aria-pressed:text-primary"
						>
							{text.choice(choice)}
						</button>
					))}
				</div>
			</div>
		);
	};

	return (
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions: form-level keydown so Escape from any field inside cancels the form; the fields and buttons are the controls
		<form
			data-graphic-form={kind.slug}
			onSubmit={(e) => void submit(e)}
			onKeyDown={(e) => {
				if (e.key !== "Escape") return;
				e.stopPropagation();
				onCancel();
			}}
			className="col-span-2 rounded-lg border border-primary/40 bg-background-secondary p-2 space-y-2"
		>
			<div className="text-10px font-medium text-text-primary">{text.name(kind)}</div>
			{wantsMedia && (
				<p data-graphic-form-media className={`text-10px ${highlightedMediaUrl ? "text-text-secondary" : "text-text-muted"}`}>
					{highlightedMediaUrl
						? t("form.picture", { name: highlightedMediaName ?? t("form.highlightedItem") })
						: t("form.pickMedia")}
				</p>
			)}
			{fields.map((field, index) => {
				const id = `${baseId}-${field.key}`;
				return (
					<div key={field.key} className="space-y-0.5">
						<label htmlFor={id} className="block text-10px text-text-secondary">
							{text.fieldLabel(field)}
							{!field.required && <span className="text-text-muted"> {t("form.optional")}</span>}
						</label>
						{control(field, id, index === 0)}
					</div>
				);
			})}
			{error && (
				<p role="alert" data-graphic-form-error className="text-10px text-red-11">
					{error.message}
				</p>
			)}
			<div className="flex justify-end gap-1">
				<button
					type="button"
					data-graphic-form-cancel
					onClick={onCancel}
					className="px-2 py-1 rounded text-10px text-text-secondary hover:text-text-primary"
				>
					{t("form.cancel")}
				</button>
				<button
					type="submit"
					data-graphic-form-submit
					disabled={busy}
					className="inline-flex items-center gap-1 px-3 py-1 rounded bg-primary text-10px font-medium text-primary-foreground disabled:opacity-60"
				>
					{busy && <Loader2 size={10} className="animate-spin" />}
					{t("form.addAtPlayhead")}
				</button>
			</div>
		</form>
	);
};

export default GraphicForm;
