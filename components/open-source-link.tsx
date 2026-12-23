import { useTranslations } from "use-intl";
import { PROJECT_REPOSITORY } from "@/lib/site/project-home";

/**
 * "Open source · Star on GitHub": a link to the project's repository
 * (lib/site/project-home.ts), opening in a new tab. Shown under the
 * developer's credit (components/developed-by.tsx: the landing page, the
 * editor's account panel, the sign-up prompt) and beside the developer docs'
 * page list. The desktop app's Help menu has the same link
 * (desktop/src/main.ts). Colours are inherited from where it sits; the words
 * are translated (statusText.developedBy.openSource).
 */
export function OpenSourceLink({ className = "" }: { className?: string }) {
	const t = useTranslations("statusText.developedBy");
	return (
		<a
			href={PROJECT_REPOSITORY}
			target="_blank"
			rel="noopener noreferrer"
			data-open-source-link=""
			className={`inline-flex items-center gap-1.5 text-1 font-medium underline underline-offset-2 hover:opacity-80 ${className}`}
		>
			{/* A star, for what the link asks for. Decoration: the words say it. */}
			<svg
				viewBox="0 0 24 24"
				width="14"
				height="14"
				fill="none"
				stroke="currentColor"
				strokeWidth="2"
				strokeLinecap="round"
				strokeLinejoin="round"
				aria-hidden="true"
				className="shrink-0"
			>
				<path d="M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z" />
			</svg>
			{t("openSource")}
		</a>
	);
}
