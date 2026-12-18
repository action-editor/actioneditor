"use client";

import { useTranslations } from "use-intl";
import { Clapperboard } from "lucide-react";
import { useGenerateVideoStore } from "../stores/generate-video-store";

export function GenerateVideoButton({
	label,
	className,
}: {
	label?: string;
	className?: string;
}) {
	const t = useTranslations("inspector.generateButtons");
	const open = useGenerateVideoStore((s) => s.open);
	return (
		<button
			type="button"
			onClick={() => open()}
			className={
				className ??
				"w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg border border-border bg-background hover:bg-background-elevated text-11px font-medium text-text-primary"
			}
		>
			<Clapperboard size={12} className="text-primary shrink-0" />
			{label ?? t("generateVideo")}
		</button>
	);
}

export default GenerateVideoButton;
