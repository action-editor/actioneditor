import { platformAccent } from "@/packages/actioneditor-editor/editor/platform-brand-colors";

/**
 * The developer's credit under the sign-up choices: the name, then a LinkedIn
 * icon and Book a Call, both opening in a new tab, and an email icon. Shown wherever the free
 * account's list (GUEST_BENEFITS) is. Colours are inherited from where it
 * sits, except the icon, which is LinkedIn's blue. The words are translated
 * (statusText.developedBy); the name is not. Under it: that the code is open
 * source, with a link to star it on GitHub, and the licenses.
 */

import { useTranslations } from "use-intl";
import { OpenSourceLink } from "@/components/open-source-link";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { PROJECT_HOME } from "@/lib/site/project-home";

export const DEVELOPER_LINKEDIN_URL = "https://www.linkedin.com/in/johntcook/";
export const DEVELOPER_CALL_URL = "https://johncook.org/call";
export const DEVELOPER_EMAIL = "support@actioneditor.com";

export const DEVELOPER_NAME = "John Cook";

export function DevelopedBy({ className = "" }: { className?: string }) {
	const t = useTranslations("statusText.developedBy");
	return (
		<div data-developed-by="" className={`flex flex-col items-center gap-2 ${className}`}>
			<p className="text-1 opacity-80">
				{t.rich("line", {
					name: DEVELOPER_NAME,
					strong: (chunks) => <span className="font-medium">{chunks}</span>,
				})}
			</p>
			<DeveloperLinks bookCall={t("bookCall")} emailTitle={t("emailTitle", { email: DEVELOPER_EMAIL })} />
			<OpenSourceLink />
			{/* The licenses of our code and of every library, model and font it uses. The Claude artifact
			    has no /licenses page: it carries the same text (licenses/ in the artifact) and links to the
			    project site's page. */}
			<a
				href={isClaudeArtifact() ? `${PROJECT_HOME}/licenses` : "/licenses"}
				target="_blank"
				rel="noopener noreferrer"
				className="text-1 underline opacity-70 hover:opacity-100"
			>
				{t("licenses")}
			</a>
		</div>
	);
}

/**
 * LinkedIn, Book a Call and email, in a row, with the words given: the
 * translated ones in the app, English on pages without translations (/setup).
 */
export function DeveloperLinks({ bookCall, emailTitle }: { bookCall: string; emailTitle: string }) {
	return (
		<div className="flex items-center gap-2">
			<a href={DEVELOPER_LINKEDIN_URL} target="_blank" rel="noopener noreferrer" className="hover:opacity-80">
				<svg viewBox="0 0 24 24" width="24" height="24" fill={platformAccent("linkedin")} role="img">
					<title>LinkedIn</title>
					<path d="M20.447 20.452h-3.554v-5.569c0-1.328-.027-3.037-1.852-3.037-1.853 0-2.136 1.445-2.136 2.939v5.667H9.351V9h3.414v1.561h.046c.477-.9 1.637-1.85 3.37-1.85 3.601 0 4.267 2.37 4.267 5.455v6.286zM5.337 7.433a2.062 2.062 0 0 1-2.063-2.065 2.064 2.064 0 1 1 2.063 2.065zm1.782 13.019H3.555V9h3.564v11.452zM22.225 0H1.771C.792 0 0 .774 0 1.729v20.542C0 23.227.792 24 1.771 24h20.451C23.2 24 24 23.227 24 22.271V1.729C24 .774 23.2 0 22.222 0h.003z" />
				</svg>
			</a>
			<a
				href={DEVELOPER_CALL_URL}
				target="_blank"
				rel="noopener noreferrer"
				className="rounded-md border border-current/30 px-3 py-1.5 text-1 font-medium hover:opacity-80"
			>
				{bookCall}
			</a>
			<a href={`mailto:${DEVELOPER_EMAIL}`} className="hover:opacity-80">
				<svg
					viewBox="0 0 24 24"
					width="24"
					height="24"
					fill="none"
					stroke="currentColor"
					strokeWidth="2"
					strokeLinecap="round"
					strokeLinejoin="round"
					role="img"
				>
					<title>{emailTitle}</title>
					<rect x="2" y="4" width="20" height="16" rx="2" />
					<path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7" />
				</svg>
			</a>
		</div>
	);
}
