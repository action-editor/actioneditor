"use client";

import { useState } from "react";
import { UpgradeModal } from "@/components/upgrade-modal";

export interface UpgradePickerProps {
	currentProductId?: string | null;
	triggerLabel?: string;
	className?: string;
	title?: string;
	triggerClassName?: string;
}

/**
 * Button that opens the four-SKU upgrade modal.
 * Kept as `UpgradePicker` so existing pages can swap in without a rename.
 */
export function UpgradePicker({
	currentProductId = null,
	triggerLabel = "Upgrade",
	className,
	title,
	triggerClassName,
}: UpgradePickerProps) {
	const [open, setOpen] = useState(false);

	return (
		<div className={className}>
			<button
				type="button"
				onClick={() => setOpen(true)}
				className={
					triggerClassName ??
					"text-3 px-4 py-2 rounded-md bg-gray-12 text-gray-1 hover:opacity-90"
				}
			>
				{triggerLabel}
			</button>
			<UpgradeModal
				open={open}
				onOpenChange={setOpen}
				currentProductId={currentProductId}
				title={title}
			/>
		</div>
	);
}
