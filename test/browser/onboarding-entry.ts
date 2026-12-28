/** Browser bundle entry for onboarding.spec.ts: the first-visit question, the Welcome tour that waits for it, and the goals in Settings. */
import { TooltipProvider } from "@actioneditor/ui";
import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import GuestWelcome from "../../components/guest-editor/guest-welcome";
import messages from "../../lib/i18n/messages/en";
import { GoalsSetting } from "../../packages/actioneditor-editor/editor/GoalsPicker";
import { SocialAccountsPanel } from "../../packages/actioneditor-editor/editor/SocialAccountsPanel";
import { IndustryTab } from "../../packages/actioneditor-editor/editor/IndustryTab";
import { SiteAiSection } from "../../src/screens/admin-site-ai";
import { OnboardingDialog } from "../../packages/actioneditor-editor/editor/OnboardingDialog";
import { GenericTour } from "../../packages/actioneditor-editor/tour";
import { welcomeTour } from "../../packages/actioneditor-editor/tour/tour-hub-steps/welcome-steps";

function mount(theme: "light" | "dark", settings: boolean, askApify: boolean): void {
	const html = document.documentElement;
	html.lang = "en";
	html.classList.add(theme);
	html.style.colorScheme = theme;
	// The address the Welcome tour is for.
	history.replaceState(null, "", "/app/media/editor/template-1");
	const host = document.createElement("main");
	document.body.appendChild(host);
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(
				TooltipProvider,
				null,
				React.createElement(
					"div",
					{ className: "openreel-editor bg-background text-text-primary p-4" },
					settings
						? React.createElement(GoalsSetting)
						: [
								React.createElement(GenericTour, { key: "tour", useTour: welcomeTour.useTour, theme: welcomeTour.config.theme }),
								React.createElement(OnboardingDialog, { key: "ask", askApify }),
							],
				),
			),
		),
	);
}

/** The sign-up window over a stand-in for the front door's landing page. */
function mountWelcome(theme: "light" | "dark"): void {
	document.documentElement.lang = "en";
	document.documentElement.classList.add(theme);
	document.getElementById("welcome-host")?.remove();
	const host = document.createElement("main");
	host.id = "welcome-host";
	host.setAttribute("data-guest-landing-box", "");
	document.body.appendChild(host);
	createRoot(host).render(
		React.createElement(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>, React.createElement(GuestWelcome)),
	);
}

/** Social Accounts, where typed-in accounts are listed and added too. */
function mountAccounts(theme: "light" | "dark"): void {
	document.documentElement.lang = "en";
	document.documentElement.classList.add(theme);
	document.documentElement.style.colorScheme = theme;
	const host = document.createElement("main");
	document.body.appendChild(host);
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(TooltipProvider, null, React.createElement(SocialAccountsPanel, { isOpen: true, onClose: () => {} })),
		),
	);
}

/** Research's My industry, or /admin's Site AI. */
function mountPage(theme: "light" | "dark", page: "industry" | "site-ai"): void {
	document.documentElement.lang = "en";
	document.documentElement.classList.add(theme);
	document.documentElement.style.colorScheme = theme;
	const host = document.createElement("main");
	host.className = "bg-background text-text-primary";
	document.body.appendChild(host);
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			page === "industry" ? React.createElement(IndustryTab, { onFollow: async (a) => void fetch(`/api/followed/${a.handle}`, { method: "POST" }) }) : React.createElement(SiteAiSection),
		),
	);
}

declare global {
	interface Window {
		__onboarding: { mount: typeof mount; mountWelcome: typeof mountWelcome; mountAccounts: typeof mountAccounts; mountPage: typeof mountPage };
	}
}
window.__onboarding = { mount, mountWelcome, mountAccounts, mountPage };
