/** Browser bundle entry for onboarding.spec.ts: the first-visit question, the Welcome tour that waits for it, the goals in Settings, Research, the plan pages, and the checkout and sign-in they lead to. */
import { TooltipProvider } from "@actioneditor/ui";
import React from "react";
import { createRoot } from "react-dom/client";
import { IntlProvider } from "use-intl";
import GuestWelcome from "../../components/guest-editor/guest-welcome";
import messages from "../../lib/i18n/messages/en";
import { GoalsSetting } from "../../packages/actioneditor-editor/editor/GoalsPicker";
import { SocialAccountsPanel } from "../../packages/actioneditor-editor/editor/SocialAccountsPanel";
import { PlanClient } from "../../app/(shared)/plan/[planId]/plan-client";
import { AppLoginForm } from "../../components/app-login-form";
import { CheckoutPage } from "../../components/checkout-page";
import { loadPlan } from "../../lib/business/client";
import type { PlanState } from "../../lib/business/plan";
import { ContentPlanTab } from "../../packages/actioneditor-editor/editor/ContentPlanTab";
import { EmailPlansTab } from "../../packages/actioneditor-editor/editor/EmailPlansTab";
import { IndustryTab } from "../../packages/actioneditor-editor/editor/IndustryTab";
import { IdeaVideoWindow } from "../../packages/actioneditor-editor/editor/idea-video/IdeaVideoWindow";
import { useIdeaVideoStore } from "../../packages/actioneditor-editor/editor/idea-video/idea-video-store";
import { PlanLinkBox, usePipelinePlan } from "../../packages/actioneditor-editor/editor/PlanLinkBox";
import { PlanEmailsSection } from "../../src/screens/admin-plan-emails";
import { SiteAiSection } from "../../src/screens/admin-site-ai";
import { OnboardingDialog } from "../../packages/actioneditor-editor/editor/OnboardingDialog";
import { useNotificationStore } from "../../packages/actioneditor-editor/stores/notification-store";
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

const follow = async (a: { handle: string }) => void fetch(`/api/followed/${a.handle}`, { method: "POST" });

/** Research's Content Ideas, with its state read as the Research panel does. */
function PlanPage(): React.ReactElement | null {
	const [state, setState] = React.useState<PlanState | null>(null);
	const [request, setRequest] = React.useState("");
	React.useEffect(() => void loadPlan().then(setState), []);
	return state && React.createElement(React.Fragment, null, React.createElement(ContentPlanTab, { state, onState: setState, onFollow: follow, onStart: setRequest, onIndustry: () => setRequest("industry") }), React.createElement("output", null, request));
}

/** Asked again, its server gives what the test answers at /plan-page. */
function PlanAt({ found: first, ...props }: React.ComponentProps<typeof PlanClient>): React.ReactElement {
	const [found, setFound] = React.useState(first);
	const onNews = React.useCallback(() => void fetch("/plan-page").then(async (res) => setFound(await res.json())), []);
	return React.createElement(PlanClient, { ...props, found, onNews });
}

/** The page at /plan/<name>, with what its server gave this visitor. */
function mountPlan(theme: "light" | "dark", props: React.ComponentProps<typeof PlanClient>): void {
	document.documentElement.lang = "en";
	document.documentElement.classList.add(theme);
	document.documentElement.style.colorScheme = theme;
	const host = document.createElement("div");
	document.body.appendChild(host);
	createRoot(host).render(React.createElement(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>, React.createElement(PlanAt, props)));
}

/** Paid for, its server gives what the test answers at /buy-page. */
function BuyAt({ data: first }: { data: React.ComponentProps<typeof CheckoutPage>["data"] }): React.ReactElement {
	const [data, setData] = React.useState(first);
	return React.createElement(CheckoutPage, { data, onPaid: () => void fetch("/buy-page").then(async (res) => setData(await res.json())) });
}

/** The page at `path`: a product's checkout with what its server gave, or without that the sign-in form that leads there. */
function mountBuy(theme: "light" | "dark", path: string, data: React.ComponentProps<typeof CheckoutPage>["data"] | null): void {
	document.documentElement.lang = "en";
	document.documentElement.classList.add(theme);
	document.documentElement.style.colorScheme = theme;
	document.body.replaceChildren();
	if (data) history.replaceState(null, "", path);
	const host = document.createElement(data ? "div" : "main");
	document.body.appendChild(host);
	const page = data ? React.createElement(BuyAt, { data }) : React.createElement(AppLoginForm, { next: path, site: null, initialUpdates: false, showGoogle: true });
	createRoot(host).render(React.createElement(IntlProvider, { locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>, page));
}

/** A pipeline's Plan link, as its drawer shows it. */
function PlanLinkOf({ pipelineId }: { pipelineId: string }): React.ReactElement {
	const [steer, setSteer] = React.useState("");
	return React.createElement(
		"div",
		{ className: "openreel-editor bg-background text-text-primary p-4" },
		React.createElement(PlanLinkBox, { pipelineId, name: "Jane Homes", mayEdit: true, loaded: usePipelinePlan(pipelineId), steers: steer !== "", onMade: setSteer }),
		React.createElement("output", null, steer),
	);
}

/** The window that makes a video of a plan's idea. */
function IdeaVideoOf(): React.ReactElement {
	const open = useIdeaVideoStore((s) => s.open);
	React.useEffect(() => open({ plan: "garden", pipelineId: "00000000-0000-4000-8000-00000000000a", opening: "Two vegetables, both called kale" }), [open]);
	return React.createElement(IdeaVideoWindow);
}

const PAGES = {
	"idea-video": () => React.createElement(IdeaVideoOf),
	industry: () => React.createElement(IndustryTab, { onFollow: follow }),
	plan: () => React.createElement(PlanPage),
	updates: () => React.createElement(EmailPlansTab),
	"plan-link": () => React.createElement(PlanLinkOf, { pipelineId: "00000000-0000-4000-8000-00000000000a" }),
	"site-ai": () => React.createElement(SiteAiSection),
	"plan-emails": () => React.createElement(PlanEmailsSection),
};
const ADMIN: ReadonlyArray<keyof typeof PAGES> = ["site-ai", "plan-emails"];

/** Research's My industry, Content Ideas or Email updates, a pipeline's Plan link, or a tab of /admin. */
function mountPage(theme: "light" | "dark", page: keyof typeof PAGES): void {
	document.documentElement.lang = "en";
	document.documentElement.classList.add(theme);
	document.documentElement.style.colorScheme = theme;
	const host = document.createElement("main");
	// /admin has the site's colours, the others the editor's.
	host.className = ADMIN.includes(page) ? "bg-background text-text-primary" : "openreel-editor bg-background text-text-primary";
	document.body.appendChild(host);
	createRoot(host).render(
		React.createElement(
			IntlProvider,
			{ locale: "en", messages, timeZone: "UTC" } as React.ComponentProps<typeof IntlProvider>,
			React.createElement(TooltipProvider, null, PAGES[page]()),
		),
	);
}

declare global {
	interface Window {
		__onboarding: { mount: typeof mount; mountWelcome: typeof mountWelcome; mountAccounts: typeof mountAccounts; mountPage: typeof mountPage; mountPlan: typeof mountPlan; mountBuy: typeof mountBuy; messages: () => string[] };
	}
}
window.__onboarding = { mount, mountWelcome, mountAccounts, mountPage, mountPlan, mountBuy, messages: () => useNotificationStore.getState().notifications.map((n) => n.title) };
