"use client";

import { useTranslations } from "use-intl";
import { useRef } from "react";

type Props = {
	disabled?: boolean;
	onAddText: () => void;
	onAddImage: (file: File) => void;
	onAddCheckbox: () => void;
	onAddTextField: () => void;
	onAddHLine: () => void;
	onAddRect: () => void;
	onAddEllipse: () => void;
	onAddLine: () => void;
	onAddPath: () => void;
	onDuplicate: () => void;
};

export function InsertToolbar({
	disabled,
	onAddText,
	onAddImage,
	onAddCheckbox,
	onAddTextField,
	onAddHLine,
	onAddRect,
	onAddEllipse,
	onAddLine,
	onAddPath,
	onDuplicate,
}: Props) {
	const t = useTranslations("documentEditor.insertToolbar");
	const imageRef = useRef<HTMLInputElement | null>(null);
	return (
		<div className="document-insert-bar" role="toolbar" aria-label={t("label")}>
			<button type="button" className="document-btn" disabled={disabled} onClick={onAddText}>
				{t("text")}
			</button>
			<button
				type="button"
				className="document-btn"
				disabled={disabled}
				onClick={() => imageRef.current?.click()}
			>
				{t("image")}
			</button>
			<input
				ref={imageRef}
				type="file"
				accept="image/*"
				hidden
				onChange={(e) => {
					const file = e.target.files?.[0];
					e.target.value = "";
					if (file) onAddImage(file);
				}}
			/>
			<button type="button" className="document-btn" disabled={disabled} onClick={onAddCheckbox}>
				{t("checkbox")}
			</button>
			<button type="button" className="document-btn" disabled={disabled} onClick={onAddTextField}>
				{t("field")}
			</button>
			<button type="button" className="document-btn" disabled={disabled} onClick={onAddHLine}>
				{t("hline")}
			</button>
			<button type="button" className="document-btn" disabled={disabled} onClick={onAddRect}>
				{t("rect")}
			</button>
			<button type="button" className="document-btn" disabled={disabled} onClick={onAddEllipse}>
				{t("ellipse")}
			</button>
			<button type="button" className="document-btn" disabled={disabled} onClick={onAddLine}>
				{t("line")}
			</button>
			<button type="button" className="document-btn" disabled={disabled} onClick={onAddPath}>
				{t("path")}
			</button>
			<button type="button" className="document-btn" disabled={disabled} onClick={onDuplicate}>
				{t("duplicate")}
			</button>
		</div>
	);
}
