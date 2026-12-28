import { redirect } from "@tanstack/react-router";
import { createServerFn, createServerOnlyFn } from "@tanstack/react-start";
import { getRequestHeader } from "@tanstack/react-start/server";
import { useTranslations } from "use-intl";
import { ActionEditorBackdrop } from "@/components/action-editor-backdrop";
import { AppLoginForm } from "@/components/app-login-form";
import { readFirstPartyInternalUserId } from "@/lib/auth/first-party-session";
import { updatesBoxStartsTicked, visitorCountry } from "@/lib/marketing/copy";
import { freeEditorAccessEnabled, internalUserHasEditorAccess } from "@/lib/plan/entitlements";
import { guestEditorEnabled, isActionEditorSurface } from "@/sites";
import { safeNextPath } from "@/lib/site/account-pages";
import { searchText } from "@/src/search";
import { googleSignInEnabled } from "@/lib/auth/google-enabled";
import "@/app/theme/marketing.css";

/**
 * The sign-in page, in the look of the site it was opened on:
 * actioneditor.com (the sign-up card over the live editor) or the old Content Rewards one.
 *
 * Two routes show it: /login and, on actioneditor.com with the guest editor
 * switched off, the root (src/routes/index.tsx).
 */

/** Error codes in `?error=` that have their own copy under login.page.errors. */
const ERROR_CODES = new Set([
	"signing_key_missing",
	"missing_params",
	"invalid_or_expired_state",
	"auth_failed",
	"confirm_email",
	"no_email",
	"unverified_email",
	"signups_closed",
]);

export type LoginSearch = { next?: string; error?: string; site?: string; updates?: string };

export type LoginPageData = {
	/** Which site's sign-in this is. */
	surface: "action-editor" | "cra";
	/** Where a signed-in account goes, checked to be a path on this site. */
	next: string;
	/** `?error=` as it came: a code with its own copy, or text to show as it is. */
	error: string | null;
	initialUpdates: boolean;
	showGoogle: boolean;
	freeSignup: boolean;
	guestEditor: boolean;
};

/** The search parameters the page reads, each as the text in the address. */
export function loginSearch(search: Record<string, unknown>): LoginSearch {
	return {
		next: searchText(search.next),
		error: searchText(search.error),
		site: searchText(search.site),
		updates: searchText(search.updates),
	};
}

/** What the page needs from the request. Sends an account that is already signed in onwards by throwing. */
export const loadLoginPage = createServerOnlyFn(async (sp: LoginSearch): Promise<LoginPageData> => {
	const next = safeNextPath(sp.next);
	const showGoogle = await googleSignInEnabled();
	const host = getRequestHeader("host") ?? "";
	// Ticked to start with in the United States only; elsewhere the person ticks it themselves.
	const initialUpdates = updatesBoxStartsTicked(sp.updates, visitorCountry((name) => getRequestHeader(name)));
	const actionEditor = isActionEditorSurface(host, sp.site);
	if (!sp.error) {
		const sessionUserId = await readFirstPartyInternalUserId();
		if (sessionUserId) {
			if (await internalUserHasEditorAccess(sessionUserId)) throw redirect({ href: next });
		}
	}
	return {
		surface: actionEditor ? "action-editor" : "cra",
		next,
		error: sp.error || null,
		initialUpdates,
		showGoogle,
		freeSignup: freeEditorAccessEnabled(),
		guestEditor: guestEditorEnabled(),
	};
});

export const getLoginPage = createServerFn({ method: "GET" })
	.validator((data: LoginSearch) => data)
	.handler(({ data }) => loadLoginPage(data));

export function LoginPage({ data }: { data: LoginPageData }) {
	const t = useTranslations("login.page");
	const { surface, next, initialUpdates, showGoogle, freeSignup, guestEditor } = data;
	const error = data.error ? (ERROR_CODES.has(data.error) ? t(`errors.${data.error}` as never) : data.error) : null;

	if (surface === "action-editor") {
		return (
			<div className="dark cra-container relative min-h-screen bg-gray-1 antialiased selection:bg-[var(--site-accent-9,var(--indigo-9))] selection:text-[var(--site-accent-contrast,#fff)]">
				<ActionEditorBackdrop />
				<div data-signup-card className="relative z-10 flex min-h-screen items-center justify-center px-4 py-16">
					<div className="w-full max-w-md rounded-2xl bg-gray-1/95 px-6 py-10 text-center shadow-2xl ring-1 ring-black/10 backdrop-blur">
						{/* biome-ignore lint/performance/noImgElement: the logo file itself, loaded with the page */}
						<img
							src="/action-editor-logo-dark.png"
							alt="Action Editor"
							width={1006}
							height={184}
							loading="eager"
							decoding="async"
							className="mb-8 h-auto w-full"
						/>
						{error ? (
							<p className="mb-6 text-2 text-red-11 bg-red-2 border border-red-6 rounded-xl px-4 py-3">{error}</p>
						) : null}
						{freeSignup ? <p className="mb-6 text-gray-11">{t("tagline")}</p> : null}
						<AppLoginForm
							next={next}
							site="action-editor"
							initialUpdates={initialUpdates}
							showGoogle={showGoogle}
						/>
						{guestEditor ? (
							<p className="mt-3 text-2 text-gray-11">
								<a href="/guest" className="font-semibold text-gray-11 hover:text-[var(--site-accent-11,var(--indigo-11))]">
									{t("continueWithoutAccount")}
								</a>
							</p>
						) : null}
					</div>
				</div>
			</div>
		);
	}

	return (
		<div className="cra-container min-h-screen antialiased selection:bg-[var(--site-accent-9,var(--indigo-9))] selection:text-[var(--site-accent-contrast,#fff)] bg-gray-1">
			<div className="max-w-md mx-auto px-4 py-24 text-center">
				<div className="w-10 h-10 bg-[var(--site-accent-9,var(--indigo-9))] rounded-lg flex items-center justify-center text-[var(--site-accent-contrast,#fff)] font-bold text-4 shadow-sm mx-auto mb-6">
					CR
				</div>
				<h1 className="text-7 font-extrabold text-gray-12 tracking-tight mb-3">
					{freeSignup ? t("signUpFree") : t("signIn")}
				</h1>
				<p className="text-gray-11 mb-8">{freeSignup ? t("freeIntro") : t("memberIntro")}</p>
				{error ? (
					<p className="mb-6 text-2 text-red-11 bg-red-2 border border-red-6 rounded-xl px-4 py-3">{error}</p>
				) : null}
				<AppLoginForm next={next} site={null} initialUpdates={initialUpdates} showGoogle={showGoogle} />
			</div>
		</div>
	);
}
