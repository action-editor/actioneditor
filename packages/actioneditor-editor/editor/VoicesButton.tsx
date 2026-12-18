"use client";

import { Mic } from "lucide-react";
import { useVoicesStore } from "../stores/voices-store";

export function VoicesButton({
	label = "Voices",
	className,
}: {
	label?: string;
	className?: string;
}) {
	const open = useVoicesStore((s) => s.open);
	return (
		<button
			type="button"
			onClick={() => open()}
			className={
				className ??
				"w-full flex items-center justify-center gap-1.5 px-2 py-1.5 rounded-lg border border-border bg-background hover:bg-background-elevated text-11px font-medium text-text-primary"
			}
		>
			<Mic size={12} className="text-primary shrink-0" />
			{label}
		</button>
	);
}

export default VoicesButton;
