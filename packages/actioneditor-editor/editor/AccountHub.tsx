"use client";

import {
	ArrowUpCircle,
	Cloud,
	CloudLightning,
	CreditCard,
	FileDown,
	LogOut,
	Settings,
	UserRound,
	X,
} from "lucide-react";
import { AppleIcon, ClaudeIcon, LinuxIcon, WindowsIcon, WordPressIcon } from "./brand-icons";
import { AnimatePresence, motion } from "motion/react";
import { useTranslations } from "use-intl";
import React, { useCallback, useEffect, useRef, useState } from "react";
import {
	guestPanelDismissed,
	guestSignInHref,
	markGuestPanelDismissed,
} from "@/lib/editor/session";
import { logGuestEvent } from "@/lib/guest/events";
import { guestWelcomeHere, guestWelcomeSeen } from "@/lib/guest/welcome-state";
import { GUEST_LANDING_CLOSED_EVENT, guestLandingOpen } from "@/lib/guest/landing-state";
import { HELP_PANEL_EVENT, type HelpPanelDetail, requestCloseHelp } from "@/lib/help/panel-queue";
import { isMobileBrowser } from "@/lib/device/mobile";
import { getPlanTier, plansOnSale } from "@/lib/plan/tiers";
import { useUserEmail, useUserName } from "@/lib/account/user-name-client";
import { useProjectStore } from "../stores/project-store";
import { useSettingsStore } from "../stores/settings-store";
import { useUIStore } from "../stores/ui-store";
import { AccountDataDialog } from "./AccountDataDialog";
import { GuestBenefits } from "./GuestBenefits";
import { settingsAddress, settingsDialogMounted } from "./settings/settings-address";
import { ThemeMenuButtons } from "./ThemeMenu";
import { DevelopedBy } from "@/components/developed-by";
import { getExternalHost } from "@/packages/editor-host";
import { desktopBridge } from "@/lib/desktop/bridge";
import { siteLabel } from "@/lib/desktop/site-choice";
import { ARTIFACT_LINK_LABELS, DESKTOP_LINK_IDS, SITE_LINK_IDS, type SiteLinkId } from "@/lib/site/links";
import { isProjectHome, PROJECT_HOME } from "@/lib/site/project-home";
import { useSiteLinks } from "../services/site-links";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";

/**
 * The account button beside the "?" help button in the bottom-right corner,
 * and the panel above it. A guest sees why to sign up, with Sign up free and
 * Log in; an account sees its name, plan, Upgrade and Log out.
 *
 * Both also see a row of icons for the site's download and "other places to
 * run it" links (/admin → Links, lib/site/links.ts), when the owner set any.
 *
 * Mounted from the same providers as TourHub; like it, only the first mounted
 * instance renders.
 */

const mounted: symbol[] = [];
const subscribers = new Set<() => void>();
function notify() {
	for (const cb of subscribers) cb();
}
function claim(id: symbol) {
	if (!mounted.includes(id)) mounted.push(id);
	notify();
}
function release(id: symbol) {
	const i = mounted.indexOf(id);
	if (i >= 0) mounted.splice(i, 1);
	notify();
}

/** Closes the account panel; the help panel sends this when it opens. */
export const ACCOUNT_PANEL_CLOSE_EVENT = "ec-account-panel-close";

/** How long after the editor is ready a first-time guest sees the panel. */
const GUEST_PANEL_DELAY_MS = 1500;

function initials(name: string | null): string {
	if (!name) return "";
	const parts = name.trim().split(/\s+/).slice(0, 2);
	return parts.map((p) => p[0]?.toUpperCase() ?? "").join("");
}

const LINK_ICONS: Readonly<Record<SiteLinkId, React.ComponentType<{ size?: number; className?: string; "aria-hidden"?: boolean }>>> = {
	// Where each one runs: the system's own mark for a download, a cloud for a Hugging Face Space.
	wordpress: WordPressIcon,
	claudeArtifact: ClaudeIcon,
	macArm64: AppleIcon,
	macIntel: AppleIcon,
	windows: WindowsIcon,
	linuxAppImage: LinuxIcon,
	linuxDeb: LinuxIcon,
	hfGpuSpace: CloudLightning,
	hfCpuSpace: Cloud,
};

/**
 * Which way a link's name opens: toward the row's roomier side, so it is not
 * cut off at the panel's edge. Set on the link as data-grow (start | end).
 */
function growAway(e: React.SyntheticEvent<HTMLAnchorElement>): void {
	const link = e.currentTarget;
	const row = link.closest("ul");
	if (!row) return;
	const l = link.getBoundingClientRect();
	const r = row.getBoundingClientRect();
	link.dataset.grow = l.left + l.width / 2 - r.left > r.width / 2 ? "end" : "start";
}

/**
 * The Claude artifact signs no one in: Sign up free and Log in open the
 * website's sign-in in a new tab. No `updates` value, so the site ticks the
 * updates box by the visitor's country (lib/marketing/copy.ts).
 */
function artifactSignInHref(): string {
	return `${PROJECT_HOME}/login?${new URLSearchParams({ next: "/app", site: "action-editor" })}`;
}

/** One icon per link the site owner set; nothing when none is set. */
const SiteLinksRow: React.FC = () => {
	const t = useTranslations("toolbar.accountHub.links");
	const tSite = useTranslations("login.desktopSite");
	const links = useSiteLinks();
	const shown = SITE_LINK_IDS.filter((id) => links[id]);
	const artifact = isClaudeArtifact();
	const linkLabel = (id: SiteLinkId) => {
		const key = artifact ? ARTIFACT_LINK_LABELS[id] : undefined;
		return key ? t(key) : t(id);
	};
	if (shown.length === 0) return null;
	// The app signs in to the site it was built for until the person names another (lib/desktop/site-choice.ts).
	const here = window.location.origin;
	const nameThisSite = !artifact && !desktopBridge() && !isProjectHome(here) && shown.some((id) => DESKTOP_LINK_IDS.includes(id));
	return (
		<nav aria-label={t("getTheApp")} className="border-t border-border pt-3">
			<p className="text-1 font-medium text-text-primary mb-2">{t("getTheApp")}</p>
			<ul className="flex flex-wrap gap-1.5">
				{shown.map((id) => {
					const Icon = LINK_ICONS[id];
					return (
						<li key={id}>
							{/*
							 * The link keeps its icon-only size, so the row never re-wraps:
							 * the name slides out on a label drawn over the neighbouring
							 * icons. (Widening the link itself pushed it to the next line,
							 * out from under the pointer, and it flickered.) A link in the
							 * row's right half opens to the left, away from the panel edge.
							 */}
							<a
								href={links[id]}
								target="_blank"
								rel="noopener noreferrer"
								aria-label={linkLabel(id)}
								data-site-link={id}
								onPointerEnter={growAway}
								onFocus={growAway}
								className="group relative block h-9 w-[38px] rounded-md focus-visible:z-10 hover:z-10"
							>
								<span className="pointer-events-none absolute top-0 left-0 h-9 px-2.5 inline-flex items-center rounded-md border border-border bg-background-secondary text-text-secondary group-data-[grow=end]:left-auto group-data-[grow=end]:right-0 group-data-[grow=end]:flex-row-reverse group-hover:text-text-primary group-hover:bg-background-tertiary group-focus-visible:text-text-primary group-focus-visible:bg-background-tertiary">
									<Icon size={16} aria-hidden className="shrink-0" />
									<span
										aria-hidden
										className="max-w-0 overflow-hidden whitespace-nowrap text-1 opacity-0 transition-all duration-200 motion-reduce:transition-none group-hover:max-w-[14rem] group-hover:opacity-100 group-focus-visible:max-w-[14rem] group-focus-visible:opacity-100 group-data-[grow=start]:group-hover:ml-2 group-data-[grow=start]:group-focus-visible:ml-2 group-data-[grow=end]:group-hover:mr-2 group-data-[grow=end]:group-focus-visible:mr-2"
									>
										{linkLabel(id)}
									</span>
								</span>
							</a>
						</li>
					);
				})}
			</ul>
			{nameThisSite ? (
				<p className="mt-2 text-1 text-text-secondary">{t("appSite", { button: tSite("another"), site: siteLabel(here) })}</p>
			) : null}
		</nav>
	);
};

export const AccountHub: React.FC = () => {
	const t = useTranslations("toolbar.accountHub");
	const tPlans = useTranslations("plans.grid");
	const [isOpen, setIsOpen] = useState(false);
	const [exporting, setExporting] = useState(false);
	const idRef = useRef<symbol | undefined>(undefined);
	if (!idRef.current) idRef.current = Symbol("account-hub");
	const [, forceOwner] = useState(0);
	useEffect(() => {
		const id = idRef.current!;
		const cb = () => forceOwner((n) => n + 1);
		subscribers.add(cb);
		claim(id);
		return () => {
			subscribers.delete(cb);
			release(id);
		};
	}, []);
	const isOwner = !!idRef.current && mounted[0] === idRef.current;

	const guest = useUIStore((s) => s.sessionMode === "guest");
	const surface = useUIStore((s) => s.surface);
	const openSettings = useSettingsStore((s) => s.openSettings);
	const currentProductId = useUIStore((s) => s.currentProductId);
	const entitled = useUIStore((s) => s.entitled);
	const openUpgrade = useUIStore((s) => s.openUpgrade);
	const userName = useUserName();
	const userEmail = useUserEmail();
	const editorInitialized = useProjectStore((s) => (s as { editorInitialized?: boolean }).editorInitialized ?? false);

	const open = useCallback(() => {
		requestCloseHelp();
		setIsOpen(true);
	}, []);
	const close = useCallback(
		(reason: "dismiss" | "other" = "other") => {
			setIsOpen(false);
			if (guest) {
				markGuestPanelDismissed();
				if (reason === "dismiss") logGuestEvent("guest_panel_dismissed");
			}
		},
		[guest],
	);

	// A first-time guest sees the panel once the editor is up. Never again on its own.
	// On the front door the landing box covers the editor until it is closed, so
	// the panel waits for that: it is not shown, or counted as shown, underneath.
	useEffect(() => {
		if (!isOwner || !guest || !editorInitialized || guestPanelDismissed()) return;
		// The site's own sign-up window took the panel's turn: once it and the landing page are closed, the panel counts as closed too.
		if (guestWelcomeHere()) {
			const poll = window.setInterval(() => {
				if (!guestWelcomeSeen() || guestLandingOpen()) return;
				window.clearInterval(poll);
				markGuestPanelDismissed();
			}, 500);
			return () => window.clearInterval(poll);
		}
		let t: number | undefined;
		const show = () => {
			t = window.setTimeout(() => {
				open();
				logGuestEvent("guest_panel_shown");
			}, GUEST_PANEL_DELAY_MS);
		};
		const waiting = guestLandingOpen();
		if (waiting) window.addEventListener(GUEST_LANDING_CLOSED_EVENT, show, { once: true });
		else show();
		return () => {
			if (waiting) window.removeEventListener(GUEST_LANDING_CLOSED_EVENT, show);
			window.clearTimeout(t);
		};
	}, [isOwner, guest, editorInitialized, open]);

	useEffect(() => {
		if (!isOwner) return;
		const onHelp = (e: Event) => {
			if ((e as CustomEvent<HelpPanelDetail>).detail?.open) setIsOpen(false);
		};
		const onClose = () => setIsOpen(false);
		window.addEventListener(HELP_PANEL_EVENT, onHelp);
		window.addEventListener(ACCOUNT_PANEL_CLOSE_EVENT, onClose);
		return () => {
			window.removeEventListener(HELP_PANEL_EVENT, onHelp);
			window.removeEventListener(ACCOUNT_PANEL_CLOSE_EVENT, onClose);
		};
	}, [isOwner]);

	useEffect(() => {
		if (!isOpen) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") close();
		};
		window.addEventListener("keydown", onKey);
		return () => window.removeEventListener("keydown", onKey);
	}, [isOpen, close]);

	// The Claude artifact signs no one in (its work stays in Claude; Export → Account Data moves it).
	// There the guest panel is the pitch: signing up opens the website, and the download links come with the artifact.
	if (!isOwner) return null;

	const plan = currentProductId ? getPlanTier(currentProductId) : null;
	const planName = plan?.name ?? (entitled ? t("paidPlan") : t("free"));
	const logoutHref = surface === "action-editor" ? "/api/auth/logout?next=/guest" : "/api/auth/logout?next=/login";
	const mark = initials(userName);
	// Opened from a WordPress site: the panel says which site and who pays, not "Sign up".
	// Opened from an external host (a WordPress site): its own panel replaces the guest one.
	const externalHost = guest ? getExternalHost() : null;
	const wpSite = externalHost?.label ?? null;
	const HostAccountPanel = externalHost?.AccountPanel ?? null;

	return (
		<div className="openreel-editor">
			<motion.button
				type="button"
				onClick={() => (isOpen ? close() : open())}
				data-account-launcher={guest ? "guest" : "account"}
				className="fixed z-(--layer-hub) w-12 h-12 bg-background-secondary border border-border text-text-primary shadow-lg hover:bg-background-tertiary transition-colors flex items-center justify-center bottom-0 right-12 rounded-none min-[640px]:bottom-6 min-[640px]:right-20 min-[640px]:rounded-full"
				whileHover={{ scale: 1.05 }}
				whileTap={{ scale: 0.95 }}
				aria-label={wpSite !== null ? t("account") : guest ? t("signUpOrLogIn") : t("yourAccount")}
			>
				{guest || !mark ? (
					<span className="relative">
						<UserRound size={20} />
						{guest && (
							<span className="absolute -top-1 -right-1 h-2.5 w-2.5 rounded-full bg-emerald-9 ring-2 ring-background-secondary" />
						)}
					</span>
				) : (
					<span className="text-2 font-semibold">{mark}</span>
				)}
			</motion.button>

			<AnimatePresence>
				{isOpen && (
					<>
						<motion.div
							initial={{ opacity: 0 }}
							animate={{ opacity: 1 }}
							exit={{ opacity: 0 }}
							className="fixed inset-0 z-(--layer-hub)"
							onClick={() => close("dismiss")}
						/>
						<motion.div
							initial={{ opacity: 0, y: 20, scale: 0.95 }}
							animate={{ opacity: 1, y: 0, scale: 1 }}
							exit={{ opacity: 0, y: 20, scale: 0.95 }}
							transition={{ type: "spring", stiffness: 400, damping: 30 }}
							data-account-panel={guest ? "guest" : "account"}
							className="fixed bottom-20 right-6 z-[calc(var(--layer-hub)+1)] w-96 max-w-[calc(100vw-3rem)] bg-background-secondary border border-border rounded-xl shadow-2xl overflow-hidden flex flex-col max-h-[75vh]"
						>
							<div className="px-5 py-3 border-b border-border shrink-0 flex items-start justify-between">
								<h3 className="text-2 font-semibold text-text-primary flex items-center gap-1.5">
									<UserRound size={14} className="text-primary" />
									{wpSite !== null ? t("editingForWordPress") : guest ? t("editingAsGuest") : t("yourAccount")}
								</h3>
								<button
									type="button"
									onClick={() => close("dismiss")}
									className="p-1.5 rounded hover:bg-background-tertiary text-text-muted hover:text-text-primary"
									aria-label={t("close")}
								>
									<X size={14} />
								</button>
							</div>
							<div className="px-5 py-4 overflow-y-auto space-y-4">
								{wpSite !== null && HostAccountPanel ? (
									<HostAccountPanel onClose={() => close("dismiss")} />
								) : guest ? (
									<>
										<div className="flex justify-center py-1">
											{/* The logo's lettering is black; the dark theme gets a copy with it white (same as the toolbar). */}
											<img src="/action-editor-logo.png" alt="Action Editor" className="h-7 w-auto dark:hidden" />
											<img src="/action-editor-logo-dark.png" alt="" className="h-7 w-auto hidden dark:block" />
										</div>
										<p className="text-2 text-text-secondary">
											{isMobileBrowser()
												? t("guestIntroPhone")
												: t("guestIntroComputer")}
										</p>
										<p className="text-1 font-medium text-text-primary">{t("freeAccountAdds")}</p>
										<GuestBenefits className="list-disc pl-5 text-1 text-text-secondary space-y-1" />
										<div className="flex flex-col gap-2">
											<div className="flex gap-2">
												<a
													href={isClaudeArtifact() ? artifactSignInHref() : guestSignInHref()}
													{...(isClaudeArtifact() ? { target: "_blank", rel: "noopener noreferrer" } : {})}
													onClick={() => logGuestEvent("signup_prompt_clicked", { reason: "panel" })}
													className="flex-1 text-center text-2 px-3 py-2 rounded-md bg-primary text-primary-foreground hover:bg-primary/80 font-semibold"
												>
													{t("signUpFree")}
												</a>
												<a
													href={isClaudeArtifact() ? artifactSignInHref() : guestSignInHref()}
													{...(isClaudeArtifact() ? { target: "_blank", rel: "noopener noreferrer" } : {})}
													className="flex-1 text-center text-2 px-3 py-2 rounded-md border border-border text-text-primary hover:bg-background-tertiary"
												>
													{t("logIn")}
												</a>
											</div>
											<button
												type="button"
												onClick={() => close("dismiss")}
												className="text-1 text-text-muted hover:text-text-primary underline"
											>
												{t("continueAsGuest")}
											</button>
										</div>
										<SiteLinksRow />
										<DevelopedBy className="border-t border-border pt-3 text-text-primary" />
									</>
								) : (
									<>
										<div>
											<p className="text-2 font-semibold text-text-primary">{userName ?? t("signedIn")}</p>
											{userEmail && userEmail !== userName ? (
												<p className="text-1 text-text-secondary mt-0.5 break-all">{userEmail}</p>
											) : null}
											<p className="text-1 text-text-muted mt-0.5">{planName}</p>
										</div>
										<div className="flex flex-col gap-2">
											{plansOnSale() ? (
												<button
													type="button"
													onClick={() => {
														close();
														openUpgrade();
													}}
													className="w-full flex items-center justify-center gap-2 text-2 px-3 py-2 rounded-md bg-primary/15 text-primary hover:bg-primary/25 font-medium"
												>
													<ArrowUpCircle size={14} />
													{entitled ? t("changePlan") : t("upgrade")}
												</button>
											) : plan ? (
												// Nothing on sale (lib/plan/tiers.ts UPGRADE_TIERS): a holder of an old plan still reaches its billing.
												<a
													href="/upgrade#billing"
													className="w-full flex items-center justify-center gap-2 text-2 px-3 py-2 rounded-md bg-primary/15 text-primary hover:bg-primary/25 font-medium"
												>
													<CreditCard size={14} />
													{tPlans("manageBilling")}
												</a>
											) : null}
											<div className="flex flex-col gap-1 border-y border-border py-1">
												<ThemeMenuButtons buttonClassName="w-full flex items-center gap-2 text-1 px-3 py-1.5 rounded-md text-text-primary hover:bg-background-tertiary" />
											</div>
											{surface !== "embedded" && (
												// The editor's own Settings, where the account's settings live: opened in
												// place in the editor, and by address from a page that is not the editor.
												<a
													href={settingsAddress("general")}
													onClick={(e) => {
														close();
														if (!settingsDialogMounted()) return;
														e.preventDefault();
														openSettings("general");
													}}
													className="w-full flex items-center justify-center gap-2 text-1 px-3 py-2 rounded-md text-text-muted hover:text-text-primary hover:bg-background-tertiary"
												>
													<Settings size={12} />
													{t("settings")}
												</a>
											)}
											<button
												type="button"
												onClick={() => {
													close();
													setExporting(true);
												}}
												className="w-full flex items-center justify-center gap-2 text-1 px-3 py-2 rounded-md text-text-muted hover:text-text-primary hover:bg-background-tertiary"
											>
												<FileDown size={12} />
												{t("exportMyData")}
											</button>
											{surface !== "embedded" && (
												<a
													href={logoutHref}
													className="w-full flex items-center justify-center gap-2 text-1 px-3 py-2 rounded-md text-text-muted hover:text-text-primary hover:bg-background-tertiary"
												>
													<LogOut size={12} />
													{t("logOut")}
												</a>
											)}
										</div>
										<SiteLinksRow />
									</>
								)}
							</div>
						</motion.div>
					</>
				)}
			</AnimatePresence>
			{/* "Export my data": the Account Data window with only the account's server data ticked. */}
			<AccountDataDialog mode="export" preset="server" open={exporting} onOpenChange={setExporting} />
		</div>
	);
};
