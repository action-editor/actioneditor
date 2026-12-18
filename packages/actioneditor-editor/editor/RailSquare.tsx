"use client";

/**
 * A square in the editor rail's Training and Community sections:
 * a course or a board, with its
 * tooltip, the bar that marks the open one, and the chevron that says its
 * panel is folded away.
 */

import { ChevronRight } from "lucide-react";
import type React from "react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@actioneditor/ui";
import { COURSE_COLORS } from "@/lib/training/types";

const GRADIENTS: Record<(typeof COURSE_COLORS)[number], string> = {
	violet: "from-violet-9 to-indigo-9",
	emerald: "from-emerald-9 to-teal-9",
	orange: "from-orange-9 to-amber-9",
	rose: "from-rose-9 to-pink-9",
	cyan: "from-cyan-9 to-accent-9",
	fuchsia: "from-fuchsia-9 to-purple-9",
	lime: "from-lime-9 to-green-9",
	sky: "from-sky-9 to-accent-9",
};

export function gradient(color: string | null, index: number): string {
	const key = (COURSE_COLORS as readonly string[]).includes(color ?? "")
		? (color as (typeof COURSE_COLORS)[number])
		: COURSE_COLORS[index % COURSE_COLORS.length];
	return GRADIENTS[key];
}

export const TIP = "z-(--layer-sidebar) whitespace-nowrap border-0 bg-gray-12 px-2 py-1 text-10px font-medium text-gray-1 shadow-lg";

export function RailSquare({
	label,
	active,
	collapsed,
	anchor,
	onClick,
	children,
}: {
	label: string;
	active: boolean;
	collapsed: boolean;
	anchor: string;
	onClick: () => void;
	children: React.ReactNode;
}) {
	return (
		<Tooltip>
			<TooltipTrigger asChild>
				<button
					type="button"
					data-tour={anchor}
					aria-label={label}
					aria-pressed={active}
					onClick={onClick}
					className={`group relative w-9 h-9 rounded-lg flex items-center justify-center transition-all duration-200 shrink-0 ${
						active ? "ring-2 ring-primary/60 scale-105 shadow-md" : "hover:scale-105 hover:shadow-sm"
					}`}
				>
					{children}
					{active ? <div className="absolute -left-0.5 top-1/2 -translate-y-1/2 w-1 h-4 bg-primary rounded-r-full" /> : null}
					{collapsed ? (
						<div className="absolute -right-1 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full bg-primary text-primary-foreground flex items-center justify-center shadow-md ring-2 ring-background-secondary">
							<ChevronRight size={11} strokeWidth={3} />
						</div>
					) : null}
				</button>
			</TooltipTrigger>
			<TooltipContent side="right" sideOffset={8} className={TIP}>
				{label}
			</TooltipContent>
		</Tooltip>
	);
}
