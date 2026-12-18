"use client";

/**
 * The AI accounts panel: what is in a person's own HeyGen, Higgsfield or other connected
 * account, and making things there with their own key.
 *
 * Everything drawn comes from `GET /api/user/provider-credentials` (the providers, their
 * descriptors and whether a key is connected) and the `/api/providers/<id>/…` routes. Nothing
 * here names a vendor: a provider added later appears with no change.
 *
 * An account with no key shows where to connect one (the Keys window). A connected account has
 * one tab per list its descriptor names (ProviderBrowseGrid) and, when it can make things, a
 * Generate tab (ProviderGenerate). Jobs started here keep running when the panel is closed
 * (provider-jobs.ts); the panel reads their status again while it is open.
 *
 * Guests have no account to keep a key on: they see the sign-up card and nothing is loaded.
 */

import { ExternalLink, KeyRound, Loader2, RefreshCw, Sparkles } from "lucide-react";
import { useTranslations } from "use-intl";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { getEditorHost } from "@/packages/editor-host";
import { toast } from "../../stores/notification-store";
import { safeExternalUrl } from "../ai-accounts";
import { GuestSignupCard, useGuestSession } from "../GuestSignupCard";
import { openExternalUrl } from "../open-external-url";
import { fetchProviders, type ListedProvider, ProviderApiError } from "./provider-api";
import { providerGenerates } from "./provider-form";
import { startSessionJobPolling, useProviderJobsStore } from "./provider-jobs";
import { BUTTON_PRIMARY, BUTTON_QUIET, ProviderTabs, panelProps, useProviderLabels } from "./provider-ui";
import { ProviderBrowseGrid } from "./ProviderBrowseGrid";
import { ProviderGenerate } from "./ProviderGenerate";

const GENERATE_TAB = "__generate";

/** Whether a listed provider has a key that works, as far as the list knows. */
export function providerConnected(provider: Pick<ListedProvider, "connection">): boolean {
	return provider.connection?.status === "ok";
}

export function ProviderAccountsPanel({
	initialProviderId,
	onOpenKeys,
	className = "",
}: {
	/** The account to open on (the Keys window's "Browse account" passes it). */
	initialProviderId?: string | null;
	/** Opens the Keys window on its AI accounts tab. The connect button is drawn only when given. */
	onOpenKeys?: (providerId: string) => void;
	className?: string;
}) {
	const t = useTranslations("providerPanel");
	const guest = useGuestSession();
	const idPrefix = useId();
	const [providers, setProviders] = useState<ListedProvider[] | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [reload, setReload] = useState(0);
	const [providerId, setProviderId] = useState<string | null>(initialProviderId ?? null);
	/** Accounts the server refused with "not connected" since the list loaded. */
	const [lost, setLost] = useState<ReadonlySet<string>>(new Set());

	// biome-ignore lint/correctness/useExhaustiveDependencies: `reload` is the Try again button.
	useEffect(() => {
		if (guest || !getEditorHost().libraries.account) return;
		let alive = true;
		setProviders(null);
		setLoadError(null);
		fetchProviders()
			.then((list) => {
				if (!alive) return;
				setProviders(list);
				setLost(new Set());
				setProviderId((current) => {
					if (current && list.some((p) => p.id === current)) return current;
					return (list.find(providerConnected) ?? list[0])?.id ?? null;
				});
			})
			.catch((err: unknown) => {
				if (!alive) return;
				setLoadError(err instanceof ProviderApiError && err.signedOut ? t("signedOut") : t("loadFailed"));
			});
		return () => {
			alive = false;
		};
	}, [guest, reload, t]);

	// An account asked for from outside while the panel is already up.
	useEffect(() => {
		if (initialProviderId) setProviderId(initialProviderId);
	}, [initialProviderId]);

	// Jobs started earlier in the session are read again for as long as the panel is open.
	useEffect(() => {
		if (guest || !getEditorHost().libraries.account) return;
		return startSessionJobPolling((job) => {
			if (job.status === "done") toast.success(t("jobs.toastDone", { provider: job.providerLabel }), job.modelLabel);
			else if (job.status === "error") toast.error(t("jobs.toastFailed", { provider: job.providerLabel }), job.error || job.modelLabel);
		});
	}, [guest, t]);

	const markLost = useCallback((id: string) => {
		setLost((current) => (current.has(id) ? current : new Set(current).add(id)));
	}, []);

	if (guest) {
		return (
			<div data-provider-panel="guest" className={className}>
				<GuestSignupCard
					panel="provider-panel"
					icon={Sparkles}
					name={t("guest.name")}
					title={t("guest.title")}
					body={t("guest.body")}
					need={t("guest.need")}
				/>
			</div>
		);
	}

	if (loadError) {
		return (
			<div data-provider-panel="error" role="alert" className={`flex flex-col items-center gap-2 py-10 text-center ${className}`}>
				<p className="max-w-sm text-1 text-red-11">{loadError}</p>
				<button type="button" className={BUTTON_QUIET} onClick={() => setReload((n) => n + 1)}>
					<RefreshCw size={12} aria-hidden />
					{t("tryAgain")}
				</button>
			</div>
		);
	}

	if (providers === null) {
		return (
			<p data-provider-panel="loading" role="status" className={`flex items-center justify-center gap-2 py-12 text-1 text-text-secondary ${className}`}>
				<Loader2 size={14} className="animate-spin" aria-hidden />
				{t("loading")}
			</p>
		);
	}

	if (providers.length === 0) {
		return (
			<p data-provider-panel="empty" className={`py-12 text-center text-1 text-text-secondary ${className}`}>
				{t("none")}
			</p>
		);
	}

	const provider = providers.find((p) => p.id === providerId) ?? providers[0];
	const connected = (p: ListedProvider) => providerConnected(p) && !lost.has(p.id);

	return (
		<div data-provider-panel="panel" className={`flex min-w-0 flex-col gap-3 ${className}`}>
			<p className="text-11px leading-relaxed text-text-secondary">{t("intro")}</p>
			{providers.length > 1 ? (
				<ProviderTabs
					label={t("accountsLabel")}
					idPrefix={`${idPrefix}acct`}
					value={provider.id}
					onChange={setProviderId}
					tabs={providers.map((p) => ({
						id: p.id,
						label: p.label,
						...(connected(p) ? {} : { note: t(p.connection ? "needsReconnectShort" : "notConnectedShort") }),
					}))}
				/>
			) : (
				<h3 className="text-2 font-semibold text-text-primary">{provider.label}</h3>
			)}
			<div {...(providers.length > 1 ? panelProps(`${idPrefix}acct`, provider.id) : {})} className="min-w-0">
				{connected(provider) ? (
					<ConnectedAccount key={provider.id} provider={provider} idPrefix={`${idPrefix}${provider.id}`} onNotConnected={() => markLost(provider.id)} />
				) : (
					<ConnectAccount provider={provider} onOpenKeys={onOpenKeys} />
				)}
			</div>
		</div>
	);
}

/** An account with no working key: what connecting gives, and the way to the Keys window. */
function ConnectAccount({ provider, onOpenKeys }: { provider: ListedProvider; onOpenKeys?: (providerId: string) => void }) {
	const t = useTranslations("providerPanel");
	const again = Boolean(provider.connection);
	// The vendor's last refusal when a key stopped working; otherwise what the account is for.
	const lead = (again && provider.connection?.lastError) || provider.summary;
	// For someone with no account at the vendor yet; a key that stopped working is not that case.
	const signupUrl = again ? null : safeExternalUrl(provider.descriptor.signupUrl);
	return (
		<div data-provider-connect={provider.id} className="flex flex-col items-center gap-3 rounded-lg border border-border bg-background/40 px-4 py-8 text-center">
			<KeyRound size={20} className="text-text-secondary" aria-hidden />
			<h4 className="text-2 font-semibold text-text-primary">{t(again ? "connect.titleAgain" : "connect.title", { provider: provider.label })}</h4>
			{lead ? <p className="max-w-md text-1 leading-relaxed text-text-secondary">{lead}</p> : null}
			<p className="max-w-md text-11px leading-relaxed text-text-secondary">{t("connect.body", { provider: provider.label })}</p>
			{onOpenKeys ? (
				<button type="button" className={BUTTON_PRIMARY} onClick={() => onOpenKeys(provider.id)} data-provider-open-keys>
					<KeyRound size={13} aria-hidden />
					{t("connect.openKeys")}
				</button>
			) : (
				<p className="text-11px text-text-secondary">{t("connect.whereKeys")}</p>
			)}
			{signupUrl ? (
				<button
					type="button"
					className="inline-flex cursor-pointer items-center gap-1 border-0 bg-transparent p-0 py-1 text-1 text-text-primary underline"
					onClick={() => openExternalUrl(signupUrl)}
					data-provider-signup
				>
					<ExternalLink size={12} aria-hidden className="shrink-0" />
					{t("connect.newHere", { provider: provider.label })}
				</button>
			) : null}
			{signupUrl && provider.descriptor.referral ? <p className="max-w-md text-11px text-text-secondary">{t("connect.referralNote")}</p> : null}
		</div>
	);
}

/** One connected account: a tab per list it can show, and Generate when it can make things. */
function ConnectedAccount({ provider, idPrefix, onNotConnected }: { provider: ListedProvider; idPrefix: string; onNotConnected: () => void }) {
	const t = useTranslations("providerPanel");
	const { kindLabel } = useProviderLabels();
	const kinds = provider.descriptor.browse;
	const generates = providerGenerates(provider.descriptor);
	const running = useProviderJobsStore((s) => s.jobs.reduce((n, j) => n + (j.provider === provider.id && j.status === "running" ? 1 : 0), 0));
	const tabs = useMemo(
		() => [
			...kinds.map((k) => ({ id: k.kind, label: kindLabel(provider.id, k) })),
			...(generates ? [{ id: GENERATE_TAB, label: t("generateTab"), ...(running > 0 ? { note: String(running) } : {}) }] : []),
		],
		[kinds, generates, running, kindLabel, provider.id, t],
	);
	const [tab, setTab] = useState<string>(() => (running > 0 && generates ? GENERATE_TAB : (kinds[0]?.kind ?? GENERATE_TAB)));
	const kind = kinds.find((k) => k.kind === tab);

	if (tabs.length === 0) {
		return <p className="py-8 text-center text-1 text-text-secondary">{t("nothingToShow", { provider: provider.label })}</p>;
	}

	return (
		<div className="flex min-w-0 flex-col gap-3" data-provider-account={provider.id}>
			<ProviderTabs label={t("listsLabel", { provider: provider.label })} idPrefix={idPrefix} value={kind ? kind.kind : GENERATE_TAB} onChange={setTab} tabs={tabs} size="small" />
			<div {...panelProps(idPrefix, kind ? kind.kind : GENERATE_TAB)} className="min-w-0">
				{kind ? (
					<ProviderBrowseGrid
						key={kind.kind}
						providerId={provider.id}
						providerLabel={provider.label}
						kind={kind}
						kindLabel={kindLabel(provider.id, kind)}
						onNotConnected={onNotConnected}
					/>
				) : generates ? (
					<ProviderGenerate provider={provider} onNotConnected={onNotConnected} />
				) : null}
			</div>
		</div>
	);
}
