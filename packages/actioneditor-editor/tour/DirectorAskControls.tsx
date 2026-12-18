"use client";

import React, { useState } from "react";
import { useTranslations } from "use-intl";
import { useFontCategories } from "@/lib/fonts/use-font-categories";
import type { BrandGuide } from "@/lib/pipeline/brand-guide";
import type { DirectorClipFile } from "@/lib/ai-director/clip-sources";
import { directorMediaKind } from "@/lib/ai-director/clip-sources";
import {
	COLOR_SWATCHES,
	LENGTH_CHOICES,
	brandFromColors,
	brandFromFonts,
	brandFromLogo,
	type DirectorAskKind,
} from "@/lib/ai-director/choice-prompts";
import { canPreviewSourceFile } from "../editor/source-file-preview";

type AskT = ReturnType<typeof useTranslations<"tourHub.ask">>;

const KINDS = new Set(["video", "audio", "image"]);

/** FONT_CATEGORIES group names, for their translated label. */
const FONT_CATEGORY_KEY: Record<string, string> = {
	Popular: "popular",
	"Display & Headlines": "display",
	"Elegant & Serif": "elegant",
	"Modern & Clean": "modern",
	"Handwritten & Script": "handwritten",
	"Fun & Creative": "fun",
	Monospace: "monospace",
	System: "system",
};

/**
 * A choice shows the person's language but answers in English: `text` is the
 * message the Director reads, `label` only what the button says.
 */
interface AskChoice {
	label: string;
	text: string;
}

export interface DirectorAskAnswer {
	text: string;
	/** What the user's bubble shows, in their language. `text` (English) goes to the Director. */
	label?: string;
	file?: DirectorClipFile;
	look?: BrandGuide;
}

export function DirectorAskControls({
	kind,
	files,
	disabled,
	onAnswer,
	onPreview,
}: {
	kind: DirectorAskKind;
	files: DirectorClipFile[];
	disabled?: boolean;
	onAnswer: (answer: DirectorAskAnswer) => void;
	onPreview: (file: DirectorClipFile) => void;
}) {
	const t = useTranslations("tourHub.ask");
	if (kind === "file") return (
		<FileRows
			files={files}
			disabled={disabled}
			onAnswer={onAnswer}
			onPreview={onPreview}
			empty={t("usePaperclip")}
		/>
	);
	if (kind === "logo") {
		const images = files.filter((file) => directorMediaKind(file) === "image");
		return (
			<div className="mt-2 flex w-full flex-col gap-1.5">
				<button
					type="button"
					disabled={disabled}
					onClick={() => onAnswer({ text: "Skip the logo", label: t("skipLogo") })}
					className="w-full rounded-lg border border-border bg-background-tertiary px-3 py-1.5 text-left text-1 font-medium text-text-primary hover:border-primary/50 disabled:opacity-40"
				>
					{t("skipLogo")}
				</button>
				<FileRows
					files={images}
					disabled={disabled}
					onPreview={onPreview}
					empty={t("noImages")}
					onAnswer={(answer) =>
						onAnswer({
							text: answer.file ? `Use ${answer.file.name} as the logo` : answer.text,
							label: answer.file ? t("useAsLogo", { name: answer.file.name }) : answer.label,
							file: answer.file,
							look: answer.file ? brandFromLogo(answer.file) : undefined,
						})
					}
				/>
			</div>
		);
	}
	if (kind === "colors") return <ColorPicker disabled={disabled} onAnswer={onAnswer} />;
	if (kind === "fonts") return <FontDropdowns disabled={disabled} onAnswer={onAnswer} />;
	if (kind === "voice") {
		return (
			<ChoiceColumn
				disabled={disabled}
				options={[
					{ label: t("voice.read"), text: "Read the slides" },
					{ label: t("voice.explain"), text: "Explain more than the slides" },
					{ label: t("voice.none"), text: "No voice" },
				]}
				onAnswer={onAnswer}
			/>
		);
	}
	if (kind === "karaoke") {
		return (
			<ChoiceColumn
				disabled={disabled}
				options={[
					{ label: t("karaoke.on"), text: "Highlight each spoken word" },
					{ label: t("karaoke.off"), text: "No word highlighting" },
				]}
				onAnswer={onAnswer}
			/>
		);
	}
	if (kind === "length") {
		return (
			<ChoiceColumn
				disabled={disabled}
				options={LENGTH_CHOICES.map((text) => ({ label: t("seconds", { count: Number.parseInt(text, 10) }), text }))}
				onAnswer={onAnswer}
			/>
		);
	}
	return (
		<ChoiceColumn
			disabled={disabled}
			options={[
				{ label: t("ratio.vertical"), text: "Vertical 9:16" },
				{ label: t("ratio.widescreen"), text: "Widescreen 16:9" },
				{ label: t("ratio.square"), text: "Square 1:1" },
				{ label: t("ratio.portrait"), text: "Portrait 4:5" },
				{ label: t("ratio.both"), text: "Both 9:16 and 16:9" },
			]}
			onAnswer={onAnswer}
		/>
	);
}

function ChoiceColumn({
	options,
	disabled,
	onAnswer,
}: {
	options: AskChoice[];
	disabled?: boolean;
	onAnswer: (answer: DirectorAskAnswer) => void;
}) {
	return (
		<div className="mt-2 flex w-full flex-col gap-1.5">
			{options.map(({ label, text }) => (
				<button
					key={text}
					type="button"
					disabled={disabled}
					onClick={() => onAnswer({ text, label })}
					className="w-full rounded-lg border border-border bg-background-tertiary px-3 py-1.5 text-left text-1 font-medium text-text-primary hover:border-primary/50 disabled:opacity-40"
				>
					{label}
				</button>
			))}
		</div>
	);
}

function FileRows({
	files,
	disabled,
	empty,
	onAnswer,
	onPreview,
}: {
	files: DirectorClipFile[];
	disabled?: boolean;
	empty: string;
	onAnswer: (answer: DirectorAskAnswer) => void;
	onPreview: (file: DirectorClipFile) => void;
}) {
	const t = useTranslations("tourHub.ask");
	if (files.length === 0) {
		return <p className="mt-2 text-10px text-text-muted">{empty}</p>;
	}
	return (
		<div className="mt-2 flex w-full flex-col gap-1.5">
			{files.map((file) => {
				const kind = directorMediaKind(file);
				const preview = canPreviewSourceFile(file);
				return (
					<div key={`${file.provider}:${file.fileId}`} className="flex w-full gap-1">
						<button
							type="button"
							disabled={disabled}
							onClick={() => onAnswer({ text: `Use ${file.name}`, label: t("useFile", { name: file.name }), file })}
							className="min-w-0 flex-1 rounded-lg border border-border bg-background-tertiary px-3 py-1.5 text-left hover:border-primary/50 disabled:opacity-40"
						>
							<span className="block truncate text-1 font-medium text-text-primary">{file.name}</span>
							<span className="mt-0.5 block text-10px text-text-muted">{KINDS.has(kind) ? t(`kinds.${kind}` as never) : t("kinds.file")}</span>
						</button>
						{preview && (
							<button
								type="button"
								disabled={disabled}
								title={t("previewFile", { name: file.name })}
								onClick={() => onPreview(file)}
								className="shrink-0 rounded-lg border border-border px-2 text-10px font-medium text-text-secondary hover:border-primary/50 hover:text-text-primary disabled:opacity-40"
							>
								{t("preview")}
							</button>
						)}
					</div>
				);
			})}
		</div>
	);
}

function ColorPicker({
	disabled,
	onAnswer,
}: {
	disabled?: boolean;
	onAnswer: (answer: DirectorAskAnswer) => void;
}) {
	const t = useTranslations("tourHub.ask");
	const [background, setBackground] = useState(COLOR_SWATCHES[0]!.background);
	const [text, setText] = useState(COLOR_SWATCHES[0]!.text);
	const [accent, setAccent] = useState(COLOR_SWATCHES[0]!.accent);
	const apply = (next = { background, text, accent }) => {
		const look = brandFromColors(next.background, next.text, next.accent);
		onAnswer({
			text: `Colors: background ${next.background}, text ${next.text}, accent ${next.accent}`,
			look,
		});
	};
	return (
		<div className="mt-2 w-full rounded-lg border border-border bg-background-tertiary p-2">
			<div className="flex flex-wrap gap-1">
				{COLOR_SWATCHES.map((swatch) => (
					<button
						key={swatch.id}
						type="button"
						disabled={disabled}
						title={t.has(`swatches.${swatch.id}` as never) ? t(`swatches.${swatch.id}` as never) : swatch.label}
						onClick={() => {
							setBackground(swatch.background);
							setText(swatch.text);
							setAccent(swatch.accent);
						}}
						className="h-6 w-6 rounded-full border border-gray-a7 disabled:opacity-40"
						style={{ background: swatch.background, boxShadow: `inset 0 0 0 3px ${swatch.accent}` }}
					/>
				))}
			</div>
			<div className="mt-2 flex flex-wrap gap-3">
				<ColorField label={t("background")} value={background} disabled={disabled} onChange={setBackground} />
				<ColorField label={t("text")} value={text} disabled={disabled} onChange={setText} />
				<ColorField label={t("accent")} value={accent} disabled={disabled} onChange={setAccent} />
			</div>
			<button
				type="button"
				disabled={disabled}
				onClick={() => apply()}
				className="mt-2 rounded-lg bg-primary px-3 py-1 text-1 font-medium text-primary-foreground disabled:opacity-40"
			>
				{t("useColors")}
			</button>
		</div>
	);
}

function ColorField({
	label,
	value,
	disabled,
	onChange,
}: {
	label: string;
	value: string;
	disabled?: boolean;
	onChange: (value: string) => void;
}) {
	return (
		<label className="flex items-center gap-1.5 text-10px text-text-secondary">
			{label}
			<input
				type="color"
				value={value}
				disabled={disabled}
				aria-label={label}
				onChange={(event) => onChange(event.target.value)}
				className="h-6 w-8 cursor-pointer rounded border border-border bg-transparent disabled:opacity-40"
			/>
		</label>
	);
}

function FontDropdowns({
	disabled,
	onAnswer,
}: {
	disabled?: boolean;
	onAnswer: (answer: DirectorAskAnswer) => void;
}) {
	const t = useTranslations("tourHub.ask");
	const [heading, setHeading] = useState("Montserrat");
	const [body, setBody] = useState("Open Sans");
	return (
		<div className="mt-2 w-full rounded-lg border border-border bg-background-tertiary p-2">
			<FontSelect t={t} label={t("heading")} value={heading} disabled={disabled} onChange={setHeading} />
			<FontSelect t={t} label={t("body")} value={body} disabled={disabled} onChange={setBody} />
			<button
				type="button"
				disabled={disabled}
				onClick={() =>
					onAnswer({
						text: `Fonts: heading ${heading}, body ${body}`,
						look: brandFromFonts(heading, body),
					})
				}
				className="mt-2 rounded-lg bg-primary px-3 py-1 text-1 font-medium text-primary-foreground disabled:opacity-40"
			>
				{t("useFonts")}
			</button>
		</div>
	);
}

function FontSelect({
	t,
	label,
	value,
	disabled,
	onChange,
}: {
	t: AskT;
	label: string;
	value: string;
	disabled?: boolean;
	onChange: (value: string) => void;
}) {
	const fontCategories = useFontCategories();
	return (
		<label className="mt-1.5 block text-10px text-text-secondary">
			{label}
			<select
				value={value}
				disabled={disabled}
				aria-label={t("fontOf", { label })}
				onChange={(event) => onChange(event.target.value)}
				className="mt-0.5 w-full rounded-md border border-border bg-background px-2 py-1 text-1 text-text-primary disabled:opacity-40"
				style={{ fontFamily: value }}
			>
				{Object.entries(fontCategories).map(([group, fonts]) => (
					<optgroup key={group} label={FONT_CATEGORY_KEY[group] ? t(`fontCategories.${FONT_CATEGORY_KEY[group]}` as never) : group}>
						{fonts.map((font) => (
							<option key={font} value={font} style={{ fontFamily: font }}>
								{font}
							</option>
						))}
					</optgroup>
				))}
			</select>
		</label>
	);
}
