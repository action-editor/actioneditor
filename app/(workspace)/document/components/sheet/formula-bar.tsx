"use client";

import { useTranslations } from "use-intl";

type Props = {
	a1: string;
	value: string;
	onChange: (value: string) => void;
	onCommit: () => void;
	disabled?: boolean;
};

export function FormulaBar({ a1, value, onChange, onCommit, disabled }: Props) {
	const t = useTranslations("editorMisc.formulaBar");
	return (
		<div className="sheet-formula-bar" role="group" aria-label={t("label")}>
			<span className="sheet-formula-a1" title={t("activeCell")}>
				{a1}
			</span>
			<span className="sheet-formula-fx">fx</span>
			<input
				aria-label={t("input")}
				className="sheet-formula-input"
				value={value}
				disabled={disabled}
				onChange={(e) => onChange(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter") {
						e.preventDefault();
						onCommit();
					}
				}}
				onBlur={() => onCommit()}
			/>
		</div>
	);
}
