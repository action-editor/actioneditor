"use client";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@actioneditor/ui";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { UPGRADE_REQUIRED_EVENT, type UpgradeRequest } from "@/lib/plan/upgrade-offers";
import {
	getWpCloud,
	getWpCloudState,
	subscribeWpCloud,
	type WpCloudState,
} from "@/integrations/wordpress/host/cloud-session";
import { getWpHost } from "@/integrations/wordpress/host/host-session";
import { type AccountLinkStart, openLinkWindow, startAccountLink } from "@/integrations/wordpress/host/link-account";

/**
 * The account parts of the editor a WordPress site opened: what the account
 * panel says (which site, which tier, who pays), "Use my Action Editor
 * account", and the prompt a blocked cloud feature opens in place of the
 * guest sign-up prompt.
 */

export function useWpCloudState(): WpCloudState {
	return useSyncExternalStore(subscribeWpCloud, getWpCloudState, getWpCloudState);
}

/** When the person comes back from the confirm window, launch again asking for their own account. */
function relaunchOnReturn(): void {
	const again = () => {
		window.removeEventListener("focus", again);
		document.removeEventListener("visibilitychange", onVisible);
		void getWpCloud()?.refresh({ tier: "own" });
	};
	const onVisible = () => {
		if (document.visibilityState === "visible") again();
	};
	window.addEventListener("focus", again);
	document.addEventListener("visibilitychange", onVisible);
}

/** "Use my Action Editor account": a link token from the site, then the confirm page in its own window. */
function useAccountLink() {
	const t = useTranslations("publicPages.wpAccount");
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState<string | null>(null);
	/** A started link whose window the browser blocked: "Continue" posts it from a fresh click. */
	const [pending, setPending] = useState<Extract<AccountLinkStart, { ok: true }> | null>(null);

	const link = useCallback(async () => {
		const host = getWpHost();
		if (!host) return;
		setBusy(true);
		setMessage(null);
		setPending(null);
		// Opened during the click: a window opened after the awaits below is blocked.
		const windowName = openLinkWindow();
		const closeEmpty = () => {
			if (windowName) window.open("", windowName)?.close();
		};
		try {
			const token = await host.client.linkToken();
			if (!token) {
				closeEmpty();
				setMessage(t("pluginTooOld"));
				return;
			}
			const started = await startAccountLink(token);
			if (!started.ok) {
				closeEmpty();
				setMessage(started.message);
				return;
			}
			if (windowName) {
				started.open(windowName);
				setMessage(t("confirmInWindow"));
				relaunchOnReturn();
			} else {
				setPending(started);
				setMessage(t("windowBlocked"));
			}
		} catch (err) {
			closeEmpty();
			setMessage(err instanceof Error ? err.message : t("startError"));
		} finally {
			setBusy(false);
		}
	}, [t]);

	const proceed = useCallback(() => {
		if (!pending) return;
		setPending(null);
		if (Date.now() > pending.expiresAt) {
			setMessage(t("tooLong"));
			return;
		}
		pending.open(null);
		setMessage(t("confirmInWindow"));
		relaunchOnReturn();
	}, [pending, t]);

	return { link, busy, message, pending: pending !== null, proceed };
}

function LinkButton({ className }: { className?: string }) {
	const t = useTranslations("publicPages.wpAccount");
	const { link, busy, message, pending, proceed } = useAccountLink();
	return (
		<div className="flex flex-col gap-2">
			<button
				type="button"
				data-wp-link-account
				disabled={busy}
				onClick={() => void link()}
				className={
					className ??
					"w-full text-center text-2 px-3 py-2 rounded-md border border-border text-text-primary hover:bg-background-tertiary disabled:opacity-60"
				}
			>
				{busy ? t("opening") : t("useMyAccount")}
			</button>
			{message ? (
				<p className="text-1 text-text-muted" data-wp-link-message>
					{message}
				</p>
			) : null}
			{pending ? (
				<button type="button" onClick={proceed} className="text-1 text-primary hover:underline self-start">
					{t("continue")}
				</button>
			) : null}
		</div>
	);
}

function siteName(): string | null {
	return getWpHost()?.session.site || getWpHost()?.launch.site || null;
}

/** The tier line (integrations/wordpress/host/cloud-session.ts wpTierLabel, said in the viewer's language). */
function useTierLabel(): (state: WpCloudState, site: string) => string {
	const t = useTranslations("publicPages.wpAccount");
	return (state, site) => {
		if (state.tier === "own")
			return state.accountEmail ? t("tierOwnWithEmail", { email: state.accountEmail }) : t("tierOwn");
		if (state.tier === "site") {
			return state.creditsRemaining === null
				? t("tierSite", { site })
				: t("tierSiteCredits", { site, count: state.creditsRemaining });
		}
		return t("tierFree");
	};
}

/** The account panel's body for a WordPress launch (packages/actioneditor-editor/editor/AccountHub.tsx). */
export function WpAccountPanel({ onClose }: { onClose: () => void }) {
	const t = useTranslations("publicPages.wpAccount");
	const tierLabel = useTierLabel();
	const state = useWpCloudState();
	const site = siteName() ?? t("yourSite");
	return (
		<div className="space-y-4" data-wp-account-panel={state.tier}>
			<div>
				<p className="text-2 font-semibold text-text-primary">{site}</p>
				<p className="text-1 text-text-muted mt-0.5" data-wp-tier-label>
					{tierLabel(state, site)}
				</p>
				{state.hostUser && state.hostUser.id !== "0" && state.hostUser.role ? (
					<p className="text-1 text-text-muted mt-0.5">{t("wpRole", { role: state.hostUser.role })}</p>
				) : null}
			</div>
			<p className="text-2 text-text-secondary">
				{state.tier === "free"
					? t("bodyFree")
					: state.tier === "site"
						? t("bodySite")
						: t("bodyOwn")}
			</p>
			{state.verified === false ? (
				<p className="text-1 text-text-muted" data-wp-site-unverified>
					{t("unverified")}
				</p>
			) : null}
			<div className="flex flex-col gap-2">
				{state.canLink ? <LinkButton /> : null}
				<button
					type="button"
					onClick={onClose}
					className="text-1 text-text-muted hover:text-text-primary underline"
				>
					{t("close")}
				</button>
			</div>
		</div>
	);
}

/**
 * In WordPress mode a blocked cloud feature does not ask for an Action Editor
 * sign-up (that would leave the site): it says what applies on this site. A
 * capturing listener on window runs before the root upgrade listener and
 * stops it, for sign-up requests only; plan upgrades (402) pass as before.
 */
export function WpCloudPrompt() {
	const t = useTranslations("publicPages.wpAccount");
	const [open, setOpen] = useState(false);
	const state = useWpCloudState();

	useEffect(() => {
		const onUpgrade = (event: Event) => {
			const detail = (event as CustomEvent<Partial<UpgradeRequest>>).detail;
			if (!detail?.signup || !getWpHost()) return;
			event.stopImmediatePropagation();
			setOpen(true);
		};
		window.addEventListener(UPGRADE_REQUIRED_EVENT, onUpgrade, { capture: true });
		return () => window.removeEventListener(UPGRADE_REQUIRED_EVENT, onUpgrade, { capture: true });
	}, []);

	if (!open) return null;
	const close = () => setOpen(false);
	const free = state.tier === "free";
	return (
		<Dialog open onOpenChange={(next) => !next && close()}>
			<DialogContent data-wp-cloud-prompt={state.tier} className="sm:max-w-md bg-background flex flex-col">
				<DialogHeader>
					<DialogTitle>{free ? t("promptTitleFree") : t("promptTitleOther")}</DialogTitle>
					<DialogDescription>
						{free
							? state.canLink
								? t("promptFreeCanLink")
								: t("promptFree")
							: t("promptOther")}
					</DialogDescription>
				</DialogHeader>
				<div className="flex flex-wrap items-center gap-3">
					{free && state.canLink ? (
						<LinkButton className="text-2 px-4 py-2 rounded-md bg-primary text-primary-foreground hover:bg-primary/80 font-semibold disabled:opacity-60" />
					) : null}
					<button type="button" onClick={close} className="text-1 text-text-muted underline hover:no-underline">
						{t("keepEditing")}
					</button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
