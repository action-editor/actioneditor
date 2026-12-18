"use client";

import type { LucideIcon } from "lucide-react";
import { Tooltip, TooltipContent, TooltipTrigger } from "@actioneditor/ui";

export type ToolbarNavItem = {
	label: string;
	title: string;
	tour: string;
	icon: LucideIcon;
	onClick: () => void;
};

export function ToolbarNav({
	items,
	compact,
}: {
	items: readonly ToolbarNavItem[];
	compact: boolean;
}) {
	return (
		<div className="flex items-center gap-0.5 shrink-0">
			{items.map((item) => {
				const Icon = item.icon;
				if (compact) {
					return (
						<Tooltip key={item.tour}>
							<TooltipTrigger asChild>
								<button
									type="button"
									data-tour={item.tour}
									onClick={item.onClick}
									title={item.title}
									className="p-2 rounded-lg hover:bg-background-elevated text-text-secondary hover:text-text-primary transition-colors shrink-0"
								>
									<Icon size={16} />
								</button>
							</TooltipTrigger>
							<TooltipContent>
								<p>{item.title}</p>
							</TooltipContent>
						</Tooltip>
					);
				}
				return (
					<button
						key={item.tour}
						type="button"
						data-tour={item.tour}
						onClick={item.onClick}
						title={item.title}
						className="flex items-center gap-2 px-3 py-2 rounded-lg hover:bg-background-secondary transition-colors shrink-0"
					>
						<Icon className="w-4 h-4 text-primary shrink-0" />
						<span className="text-2 font-medium text-text-primary whitespace-nowrap">
							{item.label}
						</span>
					</button>
				);
			})}
		</div>
	);
}
