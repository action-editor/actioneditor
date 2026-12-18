/**
 * The Inspector's collapsible section.
 *
 * Shared rather than local to the panel because the project-level asset
 * sections sit in the same scroll column as the per-clip ones, and a section
 * that collapses differently reads as a different kind of thing. `sectionId` is
 * what Inspector search scrolls to, so anything registered in the search
 * registry has to set it.
 */

import { ChevronDown } from "lucide-react";
import React from "react";
import {
	OPEN_INSPECTOR_SECTION_EVENT,
	takePendingInspectorSection,
} from "./open-section";

export const Section: React.FC<{
	title: string;
	defaultOpen?: boolean;
	sectionId?: string;
	/** Shown on the right of the header, e.g. a count or a warning badge. */
	badge?: React.ReactNode;
	children: React.ReactNode;
}> = ({ title, defaultOpen = false, sectionId, badge, children }) => {
	const [isOpen, setIsOpen] = React.useState(defaultOpen);
	const ref = React.useRef<HTMLDivElement | null>(null);

	/**
	 * Being pointed at from outside the panel — a timeline button, say — has to
	 * both expand the section and bring it into view, since a collapsed section
	 * scrolled to is indistinguishable from nothing having happened.
	 */
	React.useEffect(() => {
		if (!sectionId) return;
		// Mounted after the request went out (its panel was only now shown).
		if (takePendingInspectorSection(sectionId)) {
			setIsOpen(true);
			requestAnimationFrame(() =>
				ref.current?.scrollIntoView({ behavior: "smooth", block: "start" }),
			);
		}
		const handler = (event: Event) => {
			const detail = (event as CustomEvent).detail as
				| { sectionId?: string }
				| undefined;
			if (detail?.sectionId !== sectionId) return;
			takePendingInspectorSection(sectionId);
			setIsOpen(true);
			ref.current?.scrollIntoView({ behavior: "smooth", block: "start" });
		};
		window.addEventListener(OPEN_INSPECTOR_SECTION_EVENT, handler);
		return () =>
			window.removeEventListener(OPEN_INSPECTOR_SECTION_EVENT, handler);
	}, [sectionId]);

	return (
		<div ref={ref} className="mb-6 transition-all" data-section-id={sectionId}>
			<button
				type="button"
				onClick={() => setIsOpen(!isOpen)}
				className="flex items-center gap-2 text-text-secondary hover:text-text-primary transition-colors mb-3 w-full group"
			>
				<ChevronDown
					size={12}
					className={`transition-transform duration-200 ${
						isOpen ? "" : "-rotate-90"
					} text-text-muted group-hover:text-text-primary`}
				/>
				<span className="text-1 font-medium">{title}</span>
				{badge && <span className="ml-auto">{badge}</span>}
			</button>
			{isOpen && (
				<div className="animate-in slide-in-from-top-2 duration-200">
					{children}
				</div>
			)}
		</div>
	);
};

export default Section;
