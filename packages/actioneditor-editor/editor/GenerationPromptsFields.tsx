"use client";

import React, { useRef } from "react";
import { Plus, X } from "lucide-react";
import { useTranslations } from "use-intl";

function newPromptId(): string {
	return crypto.randomUUID();
}

export function GenerationPromptsFields({
	value,
	onChange,
}: {
	value: string[];
	onChange: (next: string[]) => void;
}) {
	const t = useTranslations("editorPanelsA.generationPromptsFields");
	const ids = useRef<string[]>([]);
	const rows = value.length > 0 ? value : [""];
	while (ids.current.length < rows.length) ids.current.push(newPromptId());
	if (ids.current.length > rows.length) ids.current.length = rows.length;

	const setRow = (index: number, text: string) => {
		const next = [...rows];
		next[index] = text;
		onChange(next);
	};

	const removeRow = (index: number) => {
		ids.current.splice(index, 1);
		const next = rows.filter((_, i) => i !== index);
		onChange(next.length > 0 ? next : [""]);
	};

	return (
		<div>
			<p className="text-11px text-text-secondary mb-1">{t("title")}</p>
			<div className="space-y-1.5">
				{rows.map((prompt, i) => (
					<div key={ids.current[i]} className="flex items-start gap-1">
						<textarea
							value={prompt}
							onChange={(e) => setRow(i, e.target.value)}
							rows={2}
							placeholder={t("placeholder")}
							className="flex-1 min-w-0 text-1 px-2 py-1.5 rounded-lg border border-border bg-background-secondary"
						/>
						<button
							type="button"
							title={t("deletePrompt")}
							onClick={() => removeRow(i)}
							disabled={rows.length === 1 && !rows[0].trim()}
							className="p-1.5 mt-0.5 rounded text-text-muted hover:text-red-11 disabled:opacity-30 disabled:hover:text-text-muted"
						>
							<X size={12} />
						</button>
					</div>
				))}
			</div>
			<button
				type="button"
				onClick={() => {
					ids.current.push(newPromptId());
					onChange([...rows, ""]);
				}}
				className="mt-1.5 inline-flex items-center gap-1 text-10px text-primary"
			>
				<Plus size={10} />
				{t("addPrompt")}
			</button>
		</div>
	);
}

export function promptsForSave(value: string[]): string[] {
	return value.map((s) => s.trim()).filter(Boolean);
}
