import { createFileRoute, Link, useRouter } from "@tanstack/react-router";
import { createServerFn } from "@tanstack/react-start";
import { cookies } from "@/src/web/request";
import { useState } from "react";
import { useTranslations } from "use-intl";
import { loadSetupView } from "@/app/(workspace)/workspace/settings/setup/load";
import { SetupClient } from "@/app/(workspace)/workspace/settings/setup/setup-client";
import { SiteSettingsClient } from "@/app/(workspace)/workspace/settings/site/site-client";
import { LanguageSelect } from "@/components/language-select";
import { MachinesSection } from "@/src/screens/admin-machines";
import { QuestionsSection } from "@/src/screens/admin-questions";
import { TrainingSection } from "@/src/screens/admin-training";
import { PagesSection } from "@/src/screens/admin-pages";
import { DesignSection } from "@/src/screens/admin-design";
import { LinksSection } from "@/src/screens/admin-links";
import { AccessSection } from "@/src/screens/admin-access";
import { SiteAiSection } from "@/src/screens/admin-site-ai";
import { PlanEmailsSection } from "@/src/screens/admin-plan-emails";
import { PaidWorkflowsSection } from "@/src/screens/admin-paid-workflows";
import { SearchStoreSection } from "@/src/screens/admin-search-store";
import { lockAdminTokenVault, useAdminTokenVault } from "@/src/screens/admin-token-vault";
import { AffiliatesSection } from "@/src/screens/admin-affiliates";
import { TutorialPanel, TutorialsSection } from "@/src/screens/admin-tutorials";
import { CommunitySection } from "@/src/screens/admin-community";
import { WebhooksSection } from "@/src/screens/admin-webhooks";
import { ADMIN_COOKIE, adminCookieValid, adminEmailsConfigured, ownerIdFromSession } from "@/lib/admin/session";
import { readPersonSession } from "@/lib/auth/person-session";
import { SESSION_COOKIE } from "@/lib/ghl/sso";
import { type TutorialId, tutorialById } from "@/lib/setup/tutorials";
import {
	CARD,
	DatabaseSection,
	FilesSection,
	FOCUS,
	KeysSection,
	LINK,
	MUTED,
	PRIMARY,
	SECONDARY,
	type SetupAuth,
	ThemeButton,
	TokenSection,
} from "@/src/screens/install-setup";

/**
 * /admin: where whoever runs this install manages it (lib/admin/session.ts).
 * Sign in with the setup token (the SETUP_TOKEN secret; a new install makes
 * one here first), or the master password of a browser it was saved in; once `ADMIN_EMAILS` is set, also with an account on that
 * list. Tabs:
 * - Keys: every secret, what it is for, where to get it, added or missing.
 * - Database: setup and updates (/api/setup/database).
 * - Editor files: the editor's heavy files in Cloud storage (/api/setup/assets), then the model
 *   files the browser loads (talking portraits, nudity check: /api/setup/models).
 * - Site: who may use the site, its backends, plugin review (/api/site/settings).
 * - Pages: the homepage in each language, as blocks (/api/pages/admin).
 * - Design: the site's colours (/api/site/settings `design`).
 * - Links: the WordPress plugin, Claude Artifact, desktop apps and Hugging Face Spaces, shown as
 *   icons in the editor's account panel (/api/site/settings `links`, lib/site/links.ts).
 * - Questions: "Ask our team" threads; mark one answered to suggest a help fact the AI Director
 *   answers with once approved (/api/highlevel-chat/questions).
 * - Machines: stuck or failing machines and their failed jobs, cleared once fixed (/api/setup/machines).
 * - Webhooks: setting up the HighLevel workflow triggers and actions, every entry for the
 *   marketplace app's developer portal, refused calls (/api/setup/webhooks).
 * - Paid workflow runs: those actions on this site's own machines and AI, for a price HighLevel charges:
 *   prices, meter, connections, the switch and every charge (/api/highlevel-workflows/paid-admin).
 * - Payments & email: providers, their settings and tests (lib/settings/setup.ts).
 * - Site AI: the site's own Claude key, what it may be used for and its monthly limit (/api/site/ai).
 * - Plan emails: the daily email about people's plan pages, to paste into the newsletter's service, and
 *   whether numbers are read for it (/api/site/plan-emails).
 * - Tutorials: walkthroughs that open beside these tabs, the first one setting up an install on
 *   AI Studio, and Action Editor's live chat (src/screens/admin-tutorials.tsx). Also on the sign-in
 *   page: whoever is setting up a site has no token yet.
 * Site, Pages, Design, Links, Questions, Paid workflow runs and Payments & email need the signed-in owner account as well.
 *
 * /setup leads here (docs/self-host-ai-studio.md). Text in the app's languages
 * (installSetup.json, `admin`); the Site and Payments & email panels are the
 * owner's English pages.
 */

const TABS = ["keys", "database", "files", "site", "pages", "design", "links", "training", "community", "access", "ai", "emails", "search", "affiliates", "questions", "machines", "webhooks", "paidRuns", "payments", "tutorials"] as const;
type Tab = (typeof TABS)[number];

/** The open tab, and the tutorial open beside it with its step. */
type AdminSearch = { tab?: Tab; tutorial?: TutorialId; step?: string };

const getAdmin = createServerFn({ method: "GET" }).handler(async () => {
	const jar = await cookies();
	const owner = await ownerIdFromSession(readPersonSession(jar.get(SESSION_COOKIE)?.value) ?? null);
	const signedIn = adminCookieValid(jar.get(ADMIN_COOKIE)?.value, owner);
	return {
		signedIn,
		owner: Boolean(owner),
		needsOwner: adminEmailsConfigured() && !owner,
		// Nothing about the install's providers is read for anyone but a signed-in owner.
		view: signedIn && owner ? await loadSetupView() : null,
	};
});

export const Route = createFileRoute("/admin")({
	validateSearch: (search: Record<string, unknown>): AdminSearch => {
		const tab = typeof search.tab === "string" && (TABS as readonly string[]).includes(search.tab) ? (search.tab as Tab) : undefined;
		const tutorial = tutorialById(search.tutorial);
		const step = tutorial?.steps.find((s) => s.id === search.step);
		return { ...(tab ? { tab } : {}), ...(tutorial ? { tutorial: tutorial.id } : {}), ...(step ? { step: step.id } : {}) };
	},
	head: () => ({
		meta: [{ title: "Admin · Action Editor" }, { name: "robots", content: "noindex, nofollow" }],
	}),
	loader: () => getAdmin(),
	component: AdminPage,
});

const ADMIN_AUTH: SetupAuth = { token: "", admin: true };

function AdminPage() {
	const t = useTranslations("installSetup.admin");
	const data = Route.useLoaderData();
	const { tutorial, step } = Route.useSearch();
	const router = useRouter();
	const site = { signedIn: data.signedIn, owner: data.owner };

	async function signOut() {
		await fetch("/api/admin/session", { method: "DELETE", credentials: "same-origin" });
		await lockAdminTokenVault();
		await router.invalidate();
	}

	return (
		<main className={`mx-auto min-h-screen px-6 py-10 text-gray-12 ${tutorial ? "max-w-6xl" : "max-w-3xl"}`}>
			<header className="flex flex-wrap items-center justify-between gap-3">
				<div className="flex items-center gap-4">
					<img src="/action-editor-logo.png" alt="Action Editor" width={1006} height={184} className="h-7 w-auto dark:hidden" />
					<img src="/action-editor-logo-dark.png" alt="Action Editor" width={1006} height={184} className="hidden h-7 w-auto dark:block" />
					<a href="/app" className={`text-2 ${LINK}`}>
						{t("backToApp")}
					</a>
				</div>
				<div className="flex items-center gap-2">
					<LanguageSelect hideLabel className={`h-8 rounded-md border border-gray-a5 bg-gray-1 px-2 text-2 text-gray-12 ${FOCUS}`} />
					<ThemeButton />
					{data.signedIn && (
						<button type="button" className={SECONDARY} onClick={signOut}>
							{t("signOut")}
						</button>
					)}
				</div>
			</header>
			<h1 className="mt-8 text-6 font-bold">{t("title")}</h1>
			<p className="mt-2 text-3 text-gray-11">{t("intro")}</p>
			<div className={tutorial ? "mt-6 grid items-start gap-6 lg:grid-cols-[minmax(0,1fr)_26rem]" : undefined}>
				{tutorial && (
					<div className="min-w-0 lg:order-2 lg:h-full">
						<TutorialPanel tutorialId={tutorial} stepId={step} site={site} />
					</div>
				)}
				<div className="min-w-0">
					{data.signedIn ? (
						<AdminTabs owner={data.owner} view={data.view} />
					) : (
						<>
							<SignIn needsOwner={data.needsOwner} />
							{!tutorial && <TutorialsSection site={site} />}
						</>
					)}
				</div>
			</div>
		</main>
	);
}

/**
 * The setup token, checked by the token step, then exchanged for the admin cookie. A token saved in
 * this browser signs in with the master password instead (src/screens/admin-token-vault.tsx).
 */
function SignIn({ needsOwner }: { needsOwner: boolean }) {
	const t = useTranslations("installSetup.admin");
	const router = useRouter();
	const vault = useAdminTokenVault();
	const [token, setToken] = useState("");
	const [remember, setRemember] = useState(false);
	const [error, setError] = useState("");
	const [notSaved, setNotSaved] = useState(false);
	const [busy, setBusy] = useState(false);

	async function run(work: () => Promise<void>) {
		if (busy) return;
		setError("");
		setBusy(true);
		try {
			await work();
		} catch {
			setError(t("saved.failed"));
		} finally {
			setBusy(false);
		}
	}

	const signIn = (confirmed: string) =>
		run(async () => {
			if (!(await exchange(confirmed))) return;
			// Only a token the site just accepted is saved. Closing the password dialog signs in without saving.
			if (remember) {
				try {
					if (await vault.open()) await vault.save(confirmed);
				} catch {
					setNotSaved(true);
					return;
				}
			}
			await router.invalidate();
		});

	const signInSaved = () =>
		run(async () => {
			if (!(await vault.open())) return;
			const saved = await vault.read();
			if (!saved) setError(t("saved.failed"));
			else if (await exchange(saved, true)) await router.invalidate();
		});

	const forget = () =>
		run(async () => {
			if (await vault.open()) await vault.save("");
		});

	/** True once the admin cookie is set; otherwise the reason is on the page. */
	async function exchange(confirmed: string, fromVault = false): Promise<boolean> {
		const resp = await fetch("/api/admin/session", {
			method: "POST",
			credentials: "same-origin",
			headers: { "x-setup-token": confirmed },
		}).catch((err: unknown) => {
			setError(err instanceof Error ? err.message : String(err));
			return null;
		});
		if (!resp) return false;
		if (resp.ok) return true;
		const body = (await resp.json().catch(() => ({}))) as { code?: string; error?: string };
		if (body.code === "needs_owner") setError(t("needsOwner"));
		else if (fromVault && body.code === "wrong_setup_token") setError(t("saved.refused"));
		else setError(body.error ?? `HTTP ${resp.status}`);
		return false;
	}

	return (
		<section className="mt-6" aria-labelledby="admin-sign-in">
			<h2 id="admin-sign-in" className="text-4 font-semibold">
				{t("signInTitle")}
			</h2>
			<p className={`mt-1 ${MUTED}`}>{t("signInHint")}</p>
			{needsOwner && (
				<p className={`mt-3 text-2 ${CARD} py-3`}>
					{t("needsOwner")}{" "}
					<a href="/login?next=%2Fadmin" className={LINK}>
						{t("signInApp")}
					</a>
				</p>
			)}
			{vault.saved && (
				<div className={`mt-4 ${CARD}`} data-admin-saved-token>
					<p className="text-2 text-gray-12">{t("saved.hint")}</p>
					<div className="mt-3 flex flex-wrap gap-2">
						<button type="button" className={PRIMARY} disabled={busy} onClick={() => void signInSaved()}>
							{t("saved.button")}
						</button>
						<button type="button" className={SECONDARY} disabled={busy} onClick={() => void forget()}>
							{t("saved.forget")}
						</button>
					</div>
				</div>
			)}
			<TokenSection token={token} setToken={setToken} onConfirmed={signIn} />
			<label className="mt-3 flex items-start gap-2 text-2 text-gray-12">
				<input type="checkbox" className={`mt-0.5 ${FOCUS}`} checked={remember} disabled={busy} onChange={(e) => setRemember(e.target.checked)} />
				<span>{t("saved.remember")}</span>
			</label>
			<button type="button" className={`mt-3 ${vault.saved ? SECONDARY : PRIMARY}`} disabled={!token || busy} onClick={() => void signIn(token)}>
				{t("signInButton")}
			</button>
			{error && (
				<p role="alert" className="mt-3 text-2 text-red-11">
					{error}
				</p>
			)}
			{notSaved && (
				<div role="alert" className="mt-3 text-2 text-amber-11">
					<p>{t("saved.notSaved")}</p>
					<button type="button" className={`mt-2 ${SECONDARY}`} onClick={() => void router.invalidate()}>
						{t("saved.continue")}
					</button>
				</div>
			)}
			{vault.dialogs}
		</section>
	);
}

function AdminTabs({ owner, view }: { owner: boolean; view: Awaited<ReturnType<typeof getAdmin>>["view"] }) {
	const t = useTranslations("installSetup.admin");
	const { tab = "keys", tutorial, step } = Route.useSearch();
	// An open tutorial stays open while its reader looks around the other tabs.
	const open = tutorial && step ? { tutorial, step } : tutorial ? { tutorial } : {};

	return (
		<div className="mt-6">
			<nav aria-label={t("tabsLabel")} className="flex flex-wrap gap-1 border-b border-gray-a5">
				{TABS.map((id) => (
					<Link
						key={id}
						to="/admin"
						search={id === "keys" ? open : { tab: id, ...open }}
						aria-current={tab === id ? "page" : undefined}
						className={`-mb-px rounded-t-md border px-3 py-1.5 text-2 ${FOCUS} ${
							tab === id ? "border-gray-a5 border-b-gray-1 bg-gray-1 font-medium text-gray-12" : "border-transparent text-gray-11 hover:text-gray-12"
						}`}
					>
						{t(`tabs.${id}`)}
					</Link>
				))}
			</nav>
			<div className="pb-12">
				{tab === "keys" && <KeysSection auth={ADMIN_AUTH} />}
				{tab === "database" && <DatabaseSection auth={ADMIN_AUTH} />}
				{tab === "files" && (
					<>
						<FilesSection auth={ADMIN_AUTH} />
						<FilesSection auth={ADMIN_AUTH} kind="models" />
					</>
				)}
				{tab === "site" && (owner ? <SiteSettingsClient /> : <OwnerNeeded />)}
				{tab === "pages" && (owner ? <PagesSection /> : <OwnerNeeded />)}
				{tab === "design" && (owner ? <DesignSection /> : <OwnerNeeded />)}
				{tab === "links" && (owner ? <LinksSection /> : <OwnerNeeded />)}
				{tab === "training" && (owner ? <TrainingSection /> : <OwnerNeeded />)}
				{tab === "community" && (owner ? <CommunitySection /> : <OwnerNeeded />)}
				{tab === "access" && (owner ? <AccessSection /> : <OwnerNeeded />)}
				{tab === "ai" && (owner ? <SiteAiSection /> : <OwnerNeeded />)}
				{tab === "emails" && (owner ? <PlanEmailsSection /> : <OwnerNeeded />)}
				{tab === "search" && (owner ? <SearchStoreSection /> : <OwnerNeeded />)}
				{tab === "affiliates" && (owner ? <AffiliatesSection /> : <OwnerNeeded />)}
				{tab === "questions" && (owner ? <QuestionsSection /> : <OwnerNeeded />)}
				{tab === "machines" && <MachinesSection />}
				{tab === "webhooks" && <WebhooksSection />}
				{tab === "paidRuns" && (owner ? <PaidWorkflowsSection /> : <OwnerNeeded />)}
				{tab === "tutorials" && <TutorialsSection site={{ signedIn: true, owner }} />}
				{tab === "payments" && (owner && view ? <SetupClient initial={view} /> : <OwnerNeeded />)}
			</div>
		</div>
	);
}

function OwnerNeeded() {
	const t = useTranslations("installSetup.admin");
	return (
		<p className={`mt-6 text-2 ${CARD}`}>
			{t.rich("ownerNeeded", { code: (c) => <code className="rounded bg-gray-a3 px-1 font-mono">{c}</code> })}{" "}
			<a href="/login?next=%2Fadmin" className={LINK}>
				{t("signInApp")}
			</a>
		</p>
	);
}
