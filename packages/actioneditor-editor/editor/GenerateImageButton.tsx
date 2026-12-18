"use client";

import { useTranslations } from "use-intl";
import { ImagePlus } from "lucide-react";
import {
	type GenerateImageUse,
	useGenerateImageStore,
} from "../stores/generate-image-store";

export function GenerateImageButton({
	label,
	useAction,
	className,
}: {
	label?: string;
	useAction?: GenerateImageUse;
	className?: string;
}) {
	const t = useTranslations("inspector.generateButtons");
	const open = useGenerateImageStore((s) => s.open);
	return (
		<button
			type="button"
			onClick={() => open({ useAction })}
			className={
				className ??
				"w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg border border-border bg-background hover:bg-background-elevated text-11px font-medium text-text-primary"
			}
		>
			<ImagePlus size={12} className="text-primary shrink-0" />
			{label ?? t("generateImage")}
		</button>
	);
}
