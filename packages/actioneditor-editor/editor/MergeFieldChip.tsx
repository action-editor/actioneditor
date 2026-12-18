"use client";

import React from "react";
import { Braces } from "lucide-react";

/**
 * The pill that marks a clip as a merge field.
 *
 * A bound clip still shows its fallback content, so without this there is no way
 * to tell "this title always says Hello" from "this title says Hello unless a
 * row overrides it" without opening the inspector. It renders the same on the
 * timeline block and at the top of the inspector merge section so the two read
 * as the same object.
 */
export const MergeFieldChip: React.FC<{
	mergeKey: string;
	/** Timeline blocks are cramped; the inspector has room for the icon. */
	size?: "xs" | "sm";
	/** Selects the clip and focuses the inspector merge section. */
	onClick?: (e: React.MouseEvent) => void;
	className?: string;
}> = ({ mergeKey, size = "xs", onClick, className }) => {
	if (!mergeKey) return null;
	const isXs = size === "xs";
	const Tag = onClick ? "button" : "span";
	return (
		<Tag
			{...(onClick
				? {
						type: "button" as const,
						onClick: (e: React.MouseEvent) => {
							// The timeline block underneath handles drags and selection.
							e.stopPropagation();
							onClick(e);
						},
					}
				: {})}
			title={`Merge field ${mergeKey}`}
			className={[
				"inline-flex items-center gap-0.5 rounded font-mono font-medium",
				"bg-amber-9/20 text-amber-11 border border-amber-8/40",
				"max-w-full overflow-hidden",
				isXs ? "px-1 py-0 text-8px leading-[1.625]" : "px-1.5 py-0.5 text-9px",
				onClick ? "hover:bg-amber-9/30 transition-colors cursor-pointer" : "",
				className ?? "",
			].join(" ")}
		>
			{!isXs && <Braces size={9} className="shrink-0" />}
			<span className="truncate">{mergeKey}</span>
		</Tag>
	);
};

export default MergeFieldChip;
