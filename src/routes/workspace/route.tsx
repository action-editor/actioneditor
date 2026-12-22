import { AutomationStatusBar, BrowserAiBoot, ExperienceTourProvider, McpRelayMount } from "@/src/browser-only";
import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import ExperienceError from "@/app/(workspace)/workspace/error";
import { SetSessionCookieClient } from "@/app/(workspace)/workspace/set-session-cookie-client";
import { SetUserName } from "@/app/(workspace)/workspace/set-user-name";
import { PlanGraceBanner } from "@/components/plan-grace-banner";
import { sessionCookieNeedsWrite, signSessionCookieGrant } from "@/lib/auth/first-party-session";
import { type ExperienceContext, requireExperienceContext, SessionUnavailableError } from "@/lib/experience/context";
import { SESSION_COOKIE, sessionCookieIsFromBox } from "@/lib/ghl/sso";
import { getPlanGraceNotice } from "@/lib/plan/grace-notice";
import { pageHasRunningExternalJobs } from "@/lib/generators/external-job-http";
import { ExternalJobsWatcher } from "@/app/(workspace)/workspace/external-jobs-watcher";
import { guestEditorEnabled, isActionEditorHost } from "@/sites";
import { safeNextPath } from "@/lib/site/account-pages";
import { signInReturnPath } from "@/lib/experience/app";
import { cookies } from "@/src/web/request";

/**
 * The signed-in app: every page under /app/… (routes /workspace/…).
 *
 * This is what the pages share: who is signed in, the session cookie, the
 * relay that claims in-app work for this tab, in-browser AI, the plan notice,
 * the Available/Busy bar and the tours. Each page's own server function checks
 * the session again; this one decides where a visitor without one goes.
 */
const getWorkspace = createServerFn({ method: "GET" })
	.validator((data: { returnTo: string }) => ({ returnTo: safeNextPath(data?.returnTo) }))
	.handler(async ({ data }) => {
	const host = getRequestHeader("host") ?? "";

	// Nobody signed in: the guest editor on actioneditor.com (while it is on),
	// the login page everywhere else. Other errors reach the error page.
	let ctx: ExperienceContext;
	try {
		ctx = await requireExperienceContext();
	} catch (err) {
		if (err instanceof SessionUnavailableError) {
			throw redirect({
				href: isActionEditorHost(host) && guestEditorEnabled() ? "/guest" : `/login?next=${encodeURIComponent(data.returnTo)}`,
			});
		}
		throw err;
	}

	// Write the session cookie only when this request lacked a good one. The browser trades this grant for the cookie:
	// the grant is signed for the account verified here, never a bare user id.
	const needsCookie =
		sessionCookieNeedsWrite((await cookies()).get(SESSION_COOKIE)?.value, ctx.internalUserId);
	// A worker box's cookie is never renewed here (sessionCookieNeedsWrite says
	// no, and the action refuses a grant with the mark): the mark is still signed
	// into the grant, so a box can never trade its session for a person's.
	const fromBox = sessionCookieIsFromBox((await cookies()).get(SESSION_COOKIE)?.value);

	const [graceNotice, externalJobsRunning] = await Promise.all([
		getPlanGraceNotice(ctx.internalUserId),
		pageHasRunningExternalJobs(ctx.internalUserId),
	]);

	return {
		internalUserId: ctx.internalUserId,
		displayName: ctx.displayName,
		email: ctx.email,
		sessionGrant: needsCookie ? signSessionCookieGrant(ctx.internalUserId, Date.now(), { fromBox }) : null,
		graceNotice,
		externalJobsRunning,
	};
});

export const Route = createFileRoute("/workspace")({
	// Before any page under it loads its own data: a visitor with no session
	// is sent to sign in here, and the pages' own loaders (which run side by
	// side with each other) never start for them.
	// The page asked for rides along, so sign-in comes back to it.
	beforeLoad: async ({ location }) => ({
		workspace: await getWorkspace({ data: { returnTo: signInReturnPath(location.pathname, location.searchStr) } }),
	}),
	component: WorkspaceLayout,
	errorComponent: ({ error, reset }) => <ExperienceError error={error} retry={reset} />,
});

function WorkspaceLayout() {
	const { internalUserId, displayName, email, sessionGrant, graceNotice, externalJobsRunning } = Route.useRouteContext().workspace;
	return (
		<div className="flex flex-col">
			<SetSessionCookieClient grant={sessionGrant} />
			<SetUserName displayName={displayName} email={email} />
			{/* The relay runs for every signed-in account, API key or not: in-app
			    work (vision index, Director asks, a free plan's tab-only jobs) is
			    queued for this tab whether or not MCP is in use, and the relay is
			    what claims it. */}
			<McpRelayMount internalUserId={internalUserId} enabled />
			{/* In-browser AI: one ledger of loaded models, memory budget and
			    pressure for this tab. See lib/browser-ai. */}
			<BrowserAiBoot />
			{/* Jobs on the person's own AI accounts (HeyGen, Higgsfield): asked about only while one runs. */}
			<ExternalJobsWatcher initiallyRunning={externalJobsRunning} />
			{graceNotice && <PlanGraceBanner {...graceNotice} />}
			<Outlet />
			{/* Global Available/Busy toggle + live progress for relay takeovers,
			    for every account. */}
			<AutomationStatusBar userId={internalUserId} />
			<ExperienceTourProvider />
		</div>
	);
}
