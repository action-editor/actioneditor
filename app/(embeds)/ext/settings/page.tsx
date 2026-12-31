"use client";

import { publicSiteOrigin } from "@/lib/site/public-site";
import type { CSSProperties, ReactNode } from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "@/src/web/navigation";
import { useTranslations } from "use-intl";
import { StoragePreferencesSection } from "@/app/(embeds)/ext/settings/storage-preferences-section";
import { WorkflowsSection } from "@/app/(embeds)/ext/settings/workflows-section";
import { proxiedAvatarUrl } from "@/lib/avatar";
import { TeamSeatsPanel } from "@/components/team-seats-panel";
import { UpgradePicker } from "@/components/upgrade-picker";
import { GhlSettingsTourProvider } from "./tour-provider";
import { GhlMcpCard } from "@/app/(embeds)/ext/ghl-mcp-card";
import { AiAccountsPanel } from "@/packages/actioneditor-editor/editor/AiAccountsPanel";
import { KeysPanel } from "@/packages/actioneditor-editor/editor/settings/KeysPanel";
import { ToolServersPanel } from "@/packages/actioneditor-editor/editor/ToolServersPanel";
import { plansOnSale } from "@/lib/plan/tiers";
import { requestUpgrade } from "@/lib/plan/upgrade-offers";
import { ghlContextQs } from "@/lib/ghl/ext-helpers";
import { LightScope } from "@/app/(embeds)/ext/light-scope";
import { platformAccent, platformTint } from "@/packages/actioneditor-editor/editor/platform-brand-colors";
import { socialOAuthMessage } from "@/lib/posting/oauth-message";

/**
 * Renders an <img>, swapping to `fallback` if the image fails to load. Social
 * platform avatar URLs (TikTok/Facebook CDN) are signed and expire, returning
 * 403 once stale — this avoids broken images and console error spam.
 */
function ImgWithFallback({
	src,
	alt,
	style,
	fallback,
}: {
	src: string;
	alt?: string;
	style?: CSSProperties;
	fallback: ReactNode;
}) {
	const [failed, setFailed] = useState(false);
	if (failed) return <>{fallback}</>;
	return (
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions: onError swaps in the fallback when the image fails to load; not a user interaction
		<img
			src={src}
			alt={alt}
			style={style}
			referrerPolicy="no-referrer"
			onError={() => setFailed(true)}
		/>
	);
}

interface ConnectedUser {
	userId: string;
	name: string | null;
	email: string | null;
	linkedAt: string;
	isSelf: boolean;
	/** It has been signed in inside this very place: a viewer here may switch to it. */
	pickable: boolean;
}

interface SocialConnection {
	id: string;
	platform: string;
	ghl_account_id: string;
	display_name: string | null;
	account_type: string | null;
	avatar_url: string | null;
	profile_url: string | null;
	created_at: string;
	updated_at: string;
}

interface ScheduledPost {
	id: string;
	payload: {
		summary?: string;
		accountIds?: string[];
	} | null;
	scheduled_for: string;
	status: string;
	attempts: number;
	last_error: string | null;
	ghl_post_id: string | null;
	source: string | null;
	created_at: string;
}

interface PageContext {
	accountLinked: boolean;
	hasAnyLink?: boolean;
	locationId: string;
	locationName: string | null;
	companyId?: string;
	activation?: { needed: boolean; installUrl: string | null } | null;
	user?: {
		name: string | null;
		email: string;
		hasUpgraded: boolean;
		canConnectSocial?: boolean;
		hasEditorAccess?: boolean;
		maxStorageBytes: number;
		hasByok: boolean;
	};
	templates?: Array<{
		id: string;
		name: string;
		default_env: string;
		is_builtin?: boolean;
		source_path?: string | null;
		created_at: string;
		updated_at: string;
	}>;
	shotstack?: {
		hasByok: boolean;
	};
}

function formatBytes(bytes: number): string {
	if (bytes === 0) return "0 B";
	const units = ["B", "KB", "MB", "GB"];
	const i = Math.floor(Math.log(bytes) / Math.log(1024));
	return `${(bytes / 1024 ** i).toFixed(1)} ${units[i]}`;
}

/**
 * Background SSO handshake. Runs if GHL provides a postMessage SSO payload
 * but we DO NOT block the UI on it — URL params are the primary context
 * source. SSO, when available, is what the server takes as HighLevel's word
 * for which subaccount this is (encrypted with the app's shared secret). The
 * server answers with the company and location only.
 */
function requestSsoContext(): Promise<{
	companyId?: string;
	activeLocation?: string;
	rawPayload: string;
}> {
	return new Promise((resolve, reject) => {
		let resolved = false;

		async function consumePayload(rawPayload: string) {
			resolved = true;
			clearInterval(retryInterval);
			clearTimeout(timeout);
			window.removeEventListener("message", listener);
			try {
				const res = await fetch("/api/ghl/sso", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({ payload: rawPayload }),
				});
				if (!res.ok) {
					throw new Error(`SSO decrypt failed (${res.status})`);
				}
				const data = await res.json();
				resolve({ ...data, rawPayload });
			} catch (err) {
				reject(err);
			}
		}

		function listener(event: MessageEvent) {
			if (resolved) return;
			// Only the page around this frame answers (the two windows asked): an
			// opener or a child frame could otherwise hand over a payload of its
			// choosing to sign in with. Its origin is not checked against a list:
			// agencies run HighLevel on their own domains, and the payload itself is
			// encrypted with the app's key, which only HighLevel holds.
			if (!targets.some((w) => w === event.source)) return;
			if (event.origin === window.location.origin) return;
			if (
				event.data?.message === "REQUEST_USER_DATA_RESPONSE" &&
				typeof event.data.payload === "string"
			) {
				void consumePayload(event.data.payload);
			}
		}

		window.addEventListener("message", listener);

		const targets = [window.parent, window.top].filter(
			(w): w is Window => w !== null && w !== window,
		);

		function sendRequest() {
			for (const target of targets) {
				try {
					target.postMessage({ message: "REQUEST_USER_DATA" }, "*");
				} catch {
					/* ignore */
				}
			}
		}

		sendRequest();
		const retryInterval = setInterval(() => {
			if (!resolved) sendRequest();
		}, 2000);

		const timeout = setTimeout(() => {
			if (!resolved) {
				resolved = true;
				clearInterval(retryInterval);
				window.removeEventListener("message", listener);
				reject(new Error("SSO timed out"));
			}
		}, 8000);
	});
}

export default function GhlSettingsPage() {
	return (
		<LightScope>
			<GhlSettingsPageBody />
		</LightScope>
	);
}

function GhlSettingsPageBody() {
	const t = useTranslations("publicPages.extSettings");
	const tWorkflows = useTranslations("highLevelWorkflows");
	const tAi = useTranslations("aiAccounts");
	const tServers = useTranslations("toolServers");
	const searchParams = useSearchParams();
	const connected = searchParams.get("connected");
	const errorParam = searchParams.get("error");

	// GHL context, read from URL params (primary) — GHL substitutes
	// {{location.id}} / {{company.id}} at iframe load. SSO (when available)
	// can upgrade/verify these, but the UI works without it.
	// A placeholder it had nothing for (the agency's own view has no location) is no id.
	const urlId = (...names: string[]) =>
		names.map((name) => searchParams.get(name)).find((id) => id && !id.includes("{{")) || null;
	const urlLocationId = urlId("location_id", "locationId");
	const urlCompanyId = urlId("company_id", "companyId");
	const urlLocationName = searchParams.get("location_name");

	const [ctx, setCtx] = useState<PageContext | null>(null);
	const [loading, setLoading] = useState(true);
	const [needsLink, setNeedsLink] = useState(false);
	const [fetchError, setFetchError] = useState<string | null>(null);
	const [connectedUsers, setConnectedUsers] = useState<ConnectedUser[]>([]);

	// Effective GHL identifiers. Initialized from URL; upgraded by SSO if/when
	// it arrives. The "Sign in" button uses whichever is available.
	const [ghlCompanyId, setGhlCompanyId] = useState<string | null>(
		urlCompanyId || null,
	);
	const [ghlLocationId, setGhlLocationId] = useState<string | null>(
		urlLocationId || null,
	);
	// Raw encrypted SSO payload if GHL's postMessage handshake succeeded.
	// Sent as an `X-Ghl-Sso-Payload` header to APIs that need GHL-iframe
	// proof. If null, we fall back to cookie / URL-param based auth.
	const [ghlSsoPayload, setGhlSsoPayload] = useState<string | null>(null);

	// Signed-in account. Source of truth is the `ae_session` HTTP-only
	// cookie (set at sign-in and read via /api/ghl/me). This
	// persists across tabs, reloads, and iframe re-embeds.
	const [currentUserId, setCurrentUserId] = useState<string | null>(null);
	// Signed in here but not yet linked to this subaccount: auto-link waits on
	// HighLevel's payload for it.
	const [unlinkedUserId, setUnlinkedUserId] = useState<string | null>(null);

	// Scheduled posts for the current location + signed-in account.
	const [scheduledPosts, setScheduledPosts] = useState<ScheduledPost[]>([]);
	const [scheduledLoading, setScheduledLoading] = useState(false);
	const [scheduledError, setScheduledError] = useState<string | null>(null);
	const [cancellingId, setCancellingId] = useState<string | null>(null);

	// Social media connections for the current user.
	const [socialConnections, setSocialConnections] = useState<SocialConnection[]>([]);
	const [socialLoading, setSocialLoading] = useState(false);
	// The signed-in account's shareable connect link: signed and expiring, made by
	// the server (GET /api/social-connections). Nobody else's link is shown here.
	const [ownConnectUrl, setOwnConnectUrl] = useState("");
	// The social OAuth popup opened here: only its messages are acted on.
	const socialPopupRef = useRef<Window | null>(null);

	// Profile picker state for multi-profile platforms (Facebook pages, Google accounts)
	const [pendingSelection, setPendingSelection] = useState<{
		platform: string;
		accountId: string;
		reconnectAccounts?: string[];
		profiles: Array<{
			originId: string;
			attachType: string;
			name: string;
			avatar: string;
			type: string;
			profileUrl: string;
			isConnected: boolean;
		}>;
	} | null>(null);

	// Escape closes the profile picker, like a click on its backdrop
	const pickerOpen = pendingSelection !== null;
	useEffect(() => {
		if (!pickerOpen) return;
		const onKey = (e: KeyboardEvent) => {
			if (e.key === "Escape") setPendingSelection(null);
		};
		document.addEventListener("keydown", onKey);
		return () => document.removeEventListener("keydown", onKey);
	}, [pickerOpen]);

	// Track whether we have any context at all so the UI can warn if the GHL
	// Custom Page URL is misconfigured (no URL params + no SSO handshake).
	const hasAnyContext =
		!!ghlLocationId || !!ghlCompanyId || !!ghlSsoPayload || !!currentUserId;

	// Run SSO handshake in the background (non-blocking). If GHL responds,
	// we upgrade ghlCompanyId/ghlLocationId + capture the encrypted payload.
	useEffect(() => {
		let cancelled = false;
		requestSsoContext()
			.then((sso) => {
				if (cancelled) return;
				if (sso.companyId) setGhlCompanyId((prev) => prev || sso.companyId!);
				if (sso.activeLocation) {
					setGhlLocationId((prev) => prev || sso.activeLocation!);
				}
				if (sso.rawPayload) setGhlSsoPayload(sso.rawPayload);
			})
			.catch(() => {
				/* SSO unavailable; URL params / cookie will carry us */
			});
		return () => {
			cancelled = true;
		};
	}, []);

	const loadScheduledPosts = useCallback(
		async (userId: string, locationId: string) => {
			setScheduledLoading(true);
			setScheduledError(null);
			try {
				const qs = new URLSearchParams({ locationId });
				const res = await fetch(`/api/ghl/scheduled-posts?${qs.toString()}`, {
					credentials: "include",
				});
				if (!res.ok) throw new Error(`HTTP ${res.status}`);
				const data = (await res.json()) as { posts?: ScheduledPost[] };
				setScheduledPosts(data.posts ?? []);
			} catch (err) {
				setScheduledError(
					err instanceof Error ? err.message : t("failedLoad"),
				);
			} finally {
				setScheduledLoading(false);
			}
		},
		[t],
	);

	const cancelScheduledPost = useCallback(
		async (id: string, userId: string, locationId: string) => {
			setCancellingId(id);
			try {
				const qs = new URLSearchParams({ id });
				const res = await fetch(`/api/ghl/scheduled-posts?${qs.toString()}`, {
					method: "DELETE",
					credentials: "include",
				});
				if (!res.ok) {
					const data = (await res.json().catch(() => null)) as {
						error?: string;
					} | null;
					throw new Error(data?.error ?? `HTTP ${res.status}`);
				}
				await loadScheduledPosts(userId, locationId);
			} catch (err) {
				setScheduledError(
					err instanceof Error ? err.message : t("failedCancel"),
				);
			} finally {
				setCancellingId(null);
			}
		},
		[loadScheduledPosts, t],
	);

	useEffect(() => {
		if (!currentUserId || !ghlLocationId) {
			setScheduledPosts([]);
			return;
		}
		loadScheduledPosts(currentUserId, ghlLocationId);
	}, [currentUserId, ghlLocationId, loadScheduledPosts]);

	// HighLevel's payload as it stands now, for the loaders below: it arrives
	// after the first render, and they must send the latest without being remade.
	const ghlSsoPayloadRef = useRef<string | null>(null);
	ghlSsoPayloadRef.current = ghlSsoPayload;

	const loadPageContext = useCallback(
		async (params: {
			companyId?: string;
			locationId?: string;
			userId?: string;
			/** The sign-in popup's grant for `userId`, when this load follows the popup. */
			grant?: string;
		}) => {
			const qs = new URLSearchParams();
			if (params.companyId) qs.set("companyId", params.companyId);
			if (params.locationId) qs.set("locationId", params.locationId);
			if (params.userId) qs.set("userId", params.userId);

			// An account's data needs proof, which goes in headers, not the
			// address: the session cookie when there is one, else the popup's
			// grant or HighLevel's payload (lib/ghl/active-user.ts).
			const headers: Record<string, string> = {};
			if (ghlSsoPayloadRef.current) headers["x-ghl-sso"] = ghlSsoPayloadRef.current;
			if (params.grant) headers["x-ae-active-user-grant"] = params.grant;

			const res = await fetch(`/api/ghl/page-context?${qs.toString()}`, { headers });
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			return (await res.json()) as PageContext;
		},
		[],
	);

	// Initial load: resolve the signed-in account via the backend cookie
	// (/api/ghl/me), auto-link it to the GHL company/location being viewed
	// (idempotent), and pull page context. Runs once on mount.
	const initRan = useRef(false);
	useEffect(() => {
		if (initRan.current) return;
		initRan.current = true;

		let cancelled = false;

		(async () => {
			setLoading(true);

			let cookieUserId: string | null = null;
			try {
				const res = await fetch("/api/ghl/me", { cache: "no-store" });
				if (res.ok) {
					const data = (await res.json()) as {
						user?: { userId: string; name: string | null; email: string | null };
					};
					if (data.user?.userId) cookieUserId = data.user.userId;
				}
			} catch {
				/* ignore */
			}

			if (cancelled) return;

			if (!cookieUserId) {
				// No cookie: the user has not signed in here yet (or the cookie
				// was cleared / blocked by third-party-cookie policies). Show
				// the "Sign in" button.
				setNeedsLink(true);
				setLoading(false);
				return;
			}

			try {
				const data = await loadPageContext({
					companyId: urlCompanyId ?? undefined,
					locationId: urlLocationId ?? undefined,
					userId: cookieUserId,
				});

				if (cancelled) return;

				if (data.accountLinked) {
					setCtx(data);
					setCurrentUserId(cookieUserId);
					setLoading(false);
					return;
				}
			} catch (err) {
				if (!cancelled) {
					setFetchError(
						err instanceof Error ? err.message : t("failedLoadData"),
					);
				}
			}

			if (!cancelled) {
				// Signed in but not linked here yet: link once HighLevel vouches
				// for the subaccount (the effect below).
				setUnlinkedUserId(cookieUserId);
				setNeedsLink(true);
				setLoading(false);
			}
		})();

		return () => {
			cancelled = true;
		};
	}, [urlLocationId, urlCompanyId, loadPageContext, t]);

	// Auto-link: idempotently records the signed-in account as having access to
	// the subaccount being viewed. The server takes the subaccount only from
	// HighLevel's payload (an id from the address is not proof), so this waits
	// for the SSO handshake. Best-effort: without it, the sign-in button stays.
	useEffect(() => {
		if (!ghlSsoPayload || !unlinkedUserId) return;
		let cancelled = false;
		void (async () => {
			try {
				const res = await fetch("/api/ghl/auto-link", {
					method: "POST",
					headers: { "x-ghl-sso": ghlSsoPayload },
					credentials: "include",
				});
				if (!res.ok || cancelled) return;
				const data = await loadPageContext({
					userId: unlinkedUserId,
					...(ghlCompanyId ? { companyId: ghlCompanyId } : {}),
					...(ghlLocationId ? { locationId: ghlLocationId } : {}),
				});
				if (cancelled || !data.accountLinked) return;
				setUnlinkedUserId(null);
				setCurrentUserId(unlinkedUserId);
				setCtx(data);
				setNeedsLink(false);
			} catch {
				/* ignore */
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [ghlSsoPayload, unlinkedUserId, ghlCompanyId, ghlLocationId, loadPageContext]);

	// Listen for the sign-in popup's result message.
	useEffect(() => {
		function onMessage(event: MessageEvent) {
			// Only the sign-in popup this page opened, which is a window of this same site.
			if (event.origin !== window.location.origin) return;
			if (event.data?.type !== "account-link-result") return;
			if (event.data.error) {
				setFetchError(
					t("signInFailed", { error: String(event.data.error) }),
				);
				return;
			}
			if (!event.data.success) return;
			const newUserId = event.data.userId as string | undefined;
			if (!newUserId) return;
			// The popup's signed note that this account just signed in: what lets
			// set-active-user write the cookie (the id alone does not).
			const grant = typeof event.data.grant === "string" ? event.data.grant : undefined;

			setNeedsLink(false);
			setLoading(true);
			void (async () => {
				// Plant the session from *this* iframe so CHIPS stores it in the
				// HighLevel partition. The OAuth popup's Set-Cookie is first-party
				// and is invisible to /api/ghl/me and scheduled-posts here.
				try {
					await fetch("/api/ghl/set-active-user", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						credentials: "include",
						body: JSON.stringify({
							userId: newUserId,
							...(grant ? { grant } : {}),
							...(ghlSsoPayload ? { sso: ghlSsoPayload } : {}),
						}),
					});
				} catch {
					/* cookie plant is best-effort; page-context still loads */
				}
				setCurrentUserId(newUserId);
				const params: Record<string, string> = { userId: newUserId };
				if (ghlCompanyId) params.companyId = ghlCompanyId;
				if (ghlLocationId) params.locationId = ghlLocationId;
				if (grant) params.grant = grant;
				try {
					const data = await loadPageContext(params);
					setCtx(data);
					if (!data.accountLinked) setUnlinkedUserId(newUserId);
				} catch (err) {
					setFetchError(
						err instanceof Error ? err.message : t("failedLoadData"),
					);
				} finally {
					setLoading(false);
				}
			})();
		}

		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [ghlCompanyId, ghlLocationId, ghlSsoPayload, loadPageContext, t]);

	const handleSwitchAccount = useCallback(async () => {
		// Clear the backend cookie so the next /ghl/me call returns null.
		try {
			await fetch("/api/ghl/me", { method: "DELETE" });
		} catch {
			/* best-effort */
		}
		setCtx(null);
		setCurrentUserId(null);
		setUnlinkedUserId(null);
		// Intentionally KEEP the connectedUsers snapshot so the picker can
		// still offer the accounts connected at this GHL subaccount —
		// even ones that were never OAuthed in this browser.
		setNeedsLink(true);
	}, []);

	/**
	 * Quick-switch without signing in again to an account that has been signed
	 * in inside this very place before. The server checks it (lib/ghl/subaccount-links.ts).
	 */
	const handleQuickSwitch = useCallback(
		async (userId: string) => {
			setFetchError(null);
			setLoading(true);
			try {
				// First the cookie, then the data. The server takes HighLevel's own
				// payload as proof of which subaccount this is (an id from the
				// address bar is not proof) and checks the account is linked to it.
				// Without the payload (HighLevel did not answer the handshake) the
				// answer is 403 and the way in is to sign in.
				let refusal: string | null = null;
				try {
					const res = await fetch("/api/ghl/set-active-user", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						credentials: "include",
						body: JSON.stringify({
							userId,
							...(ghlSsoPayload ? { sso: ghlSsoPayload } : {}),
						}),
					});
					if (res.status === 403) {
						const body = (await res.json().catch(() => null)) as { error?: string } | null;
						refusal = body?.error === "proof_required" ? "proof" : "unlinked";
					}
				} catch {
					/* best-effort */
				}
				if (refusal) {
					setFetchError(refusal === "proof" ? t("switchNeedsSignIn") : t("noLongerAccess"));
					if (refusal === "proof") setNeedsLink(true);
					setLoading(false);
					return;
				}
				const data = await loadPageContext({
					userId,
					...(ghlCompanyId ? { companyId: ghlCompanyId } : {}),
					...(ghlLocationId ? { locationId: ghlLocationId } : {}),
				});
				if (!data.accountLinked) {
					setFetchError(t("noLongerAccess"));
					setLoading(false);
					return;
				}
				setCurrentUserId(userId);
				setUnlinkedUserId(null);
				setCtx(data);
				setNeedsLink(false);
				setLoading(false);
			} catch (err) {
				setFetchError(
					err instanceof Error ? err.message : t("failedSwitch"),
				);
				setLoading(false);
			}
		},
		[ghlCompanyId, ghlLocationId, ghlSsoPayload, loadPageContext, t],
	);

	// Load who is connected at this GHL location, or in the agency's own view
	// at the agency. The server gives it to a signed-in account that may use
	// the place, or, shorter, to a viewer HighLevel vouches for (its payload,
	// sent as a header), so this runs again when the payload arrives or
	// someone signs in; until then the answer is 403 and the list stays as it was.
	const loadConnectedUsers = useCallback(async () => {
		if (!ghlCompanyId && !ghlLocationId) return null;

		const qs = new URLSearchParams();
		if (currentUserId) qs.set("userId", currentUserId);
		if (ghlCompanyId) qs.set("companyId", ghlCompanyId);
		if (ghlLocationId) qs.set("locationId", ghlLocationId);
		const res = await fetch(`/api/ghl/connected-users?${qs.toString()}`, {
			headers: ghlSsoPayload ? { "x-ghl-sso": ghlSsoPayload } : {},
		});
		if (!res.ok) return null;
		return ((await res.json()) as { users?: ConnectedUser[] }).users ?? [];
	}, [currentUserId, ghlCompanyId, ghlLocationId, ghlSsoPayload]);

	useEffect(() => {
		let cancelled = false;
		loadConnectedUsers()
			.then((users) => {
				if (users && !cancelled) setConnectedUsers(users);
			})
			.catch(() => {
				/* ignore */
			});
		return () => {
			cancelled = true;
		};
	}, [loadConnectedUsers]);

	/**
	 * Take an account off this GHL location, or in the agency's own view off
	 * the agency and all of its locations. The location's people and the
	 * agency's may, and everybody may take off themselves
	 * (lib/ghl/disconnect-account.ts). If the viewer removes themselves, the
	 * backend clears the ae_session cookie and we fall back to the picker.
	 */
	const handleDisconnectUser = useCallback(
		async (userId: string, displayName: string) => {
			const isSelf = userId === currentUserId;
			const confirmation = ghlLocationId
				? isSelf ? "confirmDisconnectSelf" : "confirmRemoveUser"
				: isSelf ? "confirmDisconnectSelfAgency" : "confirmRemoveUserAgency";
			if (!window.confirm(t(confirmation, { name: displayName }))) return;

			try {
				const res = await fetch("/api/ghl/disconnect-user", {
					method: "POST",
					headers: { "Content-Type": "application/json" },
					body: JSON.stringify({
						userId,
						...(ghlLocationId ? { locationId: ghlLocationId } : {}),
						...(ghlCompanyId ? { companyId: ghlCompanyId } : {}),
					}),
				});
				if (!res.ok) {
					const data = (await res.json().catch(() => ({}))) as {
						error?: string;
					};
					setFetchError(data.error || t("failedDisconnect"));
					return;
				}

				if (isSelf) {
					setConnectedUsers((prev) => prev.filter((u) => u.userId !== userId));
					setCtx(null);
					setCurrentUserId(null);
					setNeedsLink(true);
					return;
				}
				// Read again: somebody of the agency stays on the list of a location.
				const users = await loadConnectedUsers();
				if (users) setConnectedUsers(users);
			} catch (err) {
				setFetchError(
					err instanceof Error ? err.message : t("failedDisconnect"),
				);
			}
		},
		[currentUserId, ghlCompanyId, ghlLocationId, loadConnectedUsers, t],
	);

	// Load social connections for the current user.
	useEffect(() => {
		if (!currentUserId) return;
		let cancelled = false;
		setSocialLoading(true);
		fetch("/api/social-connections")
			.then(async (res) => {
				if (!res.ok) return;
				const data = (await res.json()) as { connections?: SocialConnection[]; connectUrl?: string };
				if (!cancelled) {
					setSocialConnections(data.connections ?? []);
					setOwnConnectUrl(typeof data.connectUrl === "string" ? data.connectUrl : "");
				}
			})
			.catch(() => {
				/* ignore */
			})
			.finally(() => {
				if (!cancelled) setSocialLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [currentUserId]);

	// Listen for GHL social OAuth postMessage callback (from the popup opened here only)
	useEffect(() => {
		const handler = async (e: MessageEvent) => {
			const msg = socialOAuthMessage(e, socialPopupRef.current, window.location.origin);
			if (!msg) return;
			const { actionType, platform, accountId, reconnectAccounts } = msg as {
				actionType?: unknown;
				platform?: string;
				accountId?: string;
				reconnectAccounts?: string[];
			};

			if (actionType === "close" && platform && accountId) {
				try {
					const res = await fetch("/api/social-connections", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({ platform, accountId, reconnectAccounts }),
					});
					const data = await res.json();

					if (data.needsSelection && data.profiles?.length) {
						// Multiple profiles — show picker
						setPendingSelection({
							platform,
							accountId,
							reconnectAccounts,
							profiles: data.profiles,
						});
					} else if (res.ok) {
						// Single profile — auto-attached, refresh list
						const listRes = await fetch("/api/social-connections");
						if (listRes.ok) {
							const listData = (await listRes.json()) as { connections?: SocialConnection[] };
							setSocialConnections(listData.connections ?? []);
						}
					}
				} catch {
					/* ignore */
				}
			}
		};
		window.addEventListener("message", handler);
		return () => window.removeEventListener("message", handler);
	}, []);

	// Handle profile selection from the picker
	const handleProfileSelect = async (originId: string) => {
		if (!pendingSelection) return;
		const { platform, accountId, reconnectAccounts } = pendingSelection;
		setPendingSelection(null);
		try {
			const res = await fetch("/api/social-connections", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ platform, accountId, reconnectAccounts, selectedOriginId: originId }),
			});
			if (res.ok) {
				const listRes = await fetch("/api/social-connections");
				if (listRes.ok) {
					const listData = (await listRes.json()) as { connections?: SocialConnection[] };
					setSocialConnections(listData.connections ?? []);
				}
			}
		} catch {
			/* ignore */
		}
	};

	const handleSignIn = useCallback(() => {
		if (!ghlLocationId && !ghlCompanyId && !ghlSsoPayload) {
			setFetchError(
				t("missingContext", {
					query: "?location_id={{location.id}}&company_id={{company.id}}",
				}),
			);
			return;
		}
		const params = new URLSearchParams();
		// HighLevel's SSO payload is never put in an address: it does not run
		// out, so a copy in a log or the browser's history would keep working.
		// The popup does not need it; this frame sends it itself, in a header.
		if (ghlCompanyId) params.set("company_id", ghlCompanyId);
		if (ghlLocationId) params.set("location_id", ghlLocationId);

		// The popup is the app's own login; /ext/signed-in then posts the
		// "account-link-result" message this page listens for.
		const popupUrl = `/login?next=${encodeURIComponent(`/ext/signed-in?${params.toString()}`)}`;
		window.open(popupUrl, "account-link", "width=600,height=700,popup=yes");
	}, [ghlLocationId, ghlCompanyId, ghlSsoPayload, t]);

	if (loading) {
		return (
			<div style={styles.container}>
				<div style={styles.card}>
					<p style={styles.muted}>{t("loadingSettings")}</p>
				</div>
			</div>
		);
	}

	if (needsLink) {
		// Reached when there's no `ae_session` cookie: the user has not signed
		// in here yet, opened /ext/settings outside of GHL, or the browser
		// blocked the third-party cookie. The "Sign in" popup lets them
		// recover without leaving the page.
		const canLink = !!ghlLocationId || !!ghlCompanyId || !!ghlSsoPayload;

		return (
			<div style={styles.container}>
				<div style={styles.card}>
					<div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 16 }}>
						<div style={styles.logoCircle}>AE</div>
						<h1 style={{ ...styles.title, fontSize: "var(--font-size-4)" }}>Action Editor</h1>
					</div>

					{fetchError && (
						<div
							style={{
								...styles.errorBanner,
								marginBottom: 12,
								display: "flex",
								justifyContent: "space-between",
								alignItems: "center",
								gap: 8,
							}}
						>
							<span>{fetchError}</span>
							<button
								type="button"
								onClick={() => setFetchError(null)}
								style={{
									background: "transparent",
									border: "none",
									color: "inherit",
									fontSize: "var(--font-size-3)",
									cursor: "pointer",
								}}
								aria-label={t("dismiss")}
							>
								×
							</button>
						</div>
					)}

					{!canLink && (
						<div style={{ ...styles.warningBanner, marginBottom: 12 }}>
							{t.rich("customPageUrl", {
								b: (chunks) => <strong>{chunks}</strong>,
							})}
							<div
								style={{
									fontFamily: "monospace",
									fontSize: "var(--font-size-1)",
									marginTop: 8,
									padding: 8,
									background: "var(--gray-1)",
									border: "1px solid var(--yellow-5)",
									borderRadius: "var(--radius-2)",
									wordBreak: "break-all",
								}}
							>
								{publicSiteOrigin()}/ext/settings?location_id={"{{"}location.id{"}}"}&amp;company_id={"{{"}company.id{"}}"}
							</div>
						</div>
					)}

					<p style={styles.body}>{t("signInIntro")}</p>

					<button
						type="button"
						onClick={handleSignIn}
						disabled={!canLink}
						style={{
							...styles.primaryBtn,
							marginTop: 12,
							width: "100%",
							padding: "12px 20px",
							fontSize: "var(--font-size-15px)",
							opacity: canLink ? 1 : 0.5,
							cursor: canLink ? "pointer" : "not-allowed",
						}}
					>
						{t("signIn")}
					</button>

					<p style={{ ...styles.muted, marginTop: 16, fontSize: "var(--font-size-11px)" }}>
						{hasAnyContext ? (
							<>
								{t("context")}{" "}
								{ghlLocationId ? `location ${ghlLocationId.slice(0, 8)}…` : null}
								{ghlLocationId && ghlCompanyId ? " · " : null}
								{ghlCompanyId ? `company ${ghlCompanyId.slice(0, 8)}…` : null}
								{ghlSsoPayload ? " · sso" : null}
							</>
						) : (
							t("noContext")
						)}
					</p>
				</div>
			</div>
		);
	}

	if (fetchError) {
		return (
			<div style={styles.container}>
				<div style={{ ...styles.card, ...styles.errorBanner }}>
					<p>{fetchError}</p>
				</div>
			</div>
		);
	}

	return (
		<>
		<div data-tour="ghl-settings-page" style={styles.container}>
			<div style={styles.header}>
				<h1 style={styles.title}>{t("title")}</h1>
				{(ctx?.locationName || urlLocationName) && (
					<span style={styles.badge}>
						{ctx?.locationName || urlLocationName}
					</span>
				)}
			</div>

			{connected === "true" && (
				<div style={styles.successBanner}>
					{t("connectedSuccess")}
				</div>
			)}
			{errorParam && (
				<div style={styles.errorBanner}>{t("connectionError", { error: errorParam })}</div>
			)}

			{ctx?.activation?.needed && ctx.activation.installUrl && (
				<div style={styles.warningBanner}>
					{t.rich("reconnectBody", {
						b: (chunks) => <strong>{chunks}</strong>,
					})}
					<div style={{ marginTop: 10 }}>
						<a
							href={ctx.activation.installUrl}
							target="_blank"
							rel="noopener noreferrer"
							style={{
								...styles.primaryBtn,
								display: "inline-block",
								textDecoration: "none",
							}}
						>
							{t("reauthorize")}
						</a>
					</div>
					<p style={{ ...styles.muted, marginTop: 8, fontSize: "var(--font-size-1)" }}>
						{t.rich("reauthorizeHint", {
							b: (chunks) => <strong>{chunks}</strong>,
						})}
					</p>
				</div>
			)}

			{/* Account */}
			<div data-tour="ghl-settings-account" style={styles.card}>
				<h2 style={styles.sectionTitle}>{t("account")}</h2>
				{ctx?.accountLinked ? (
					<div style={{ ...styles.row, justifyContent: "space-between" }}>
						<div style={styles.row}>
							<div style={styles.statusDot} />
							<div>
								<p style={styles.body}>
									<strong>{ctx.user?.name || t("defaultUserName")}</strong>
								</p>
								<p style={styles.muted}>{ctx.user?.email}</p>
							</div>
						</div>
						<button
							type="button"
							onClick={handleSwitchAccount}
							style={{ ...styles.secondaryBtn, width: "auto" }}
						>
							{t("switchAccount")}
						</button>
					</div>
				) : (
					<div>
						<div style={styles.warningBanner}>
							{t("noAccountLinked")}
						</div>
						<button
							type="button"
							onClick={handleSignIn}
							style={styles.primaryBtn}
						>
							{t("signIn")}
						</button>
					</div>
				)}
			</div>

			{/* Every key, grouped by where it is kept: above the long lists (posts, templates), where it is found */}
			{ctx?.accountLinked && ghlLocationId && (
				<div id="keys" data-tour="ghl-settings-keys" style={styles.card}>
					<KeysPanel highLevel={{ locationId: ghlLocationId, companyId: ghlCompanyId ?? null, ssoPayload: ghlSsoPayload }} />
				</div>
			)}

			{ctx?.accountLinked && connectedUsers.length > 0 && (
				<div style={styles.card}>
					<h2 style={styles.sectionTitle}>
						{t("connectedAccounts")}{" "}
						<span style={styles.countBadge}>{connectedUsers.length}</span>
					</h2>
					<p style={{ ...styles.muted, marginBottom: 12 }}>
						{ghlLocationId
							? t("connectedAccountsHelpLocation")
							: t("connectedAccountsHelpCompany")}
					</p>
					<ul style={styles.userList}>
						{connectedUsers.map((u) => (
							<li key={u.userId} style={styles.userItem}>
								<div style={styles.userAvatar}>
									{(u.name?.[0] || u.email?.[0] || "?").toUpperCase()}
								</div>
								<div style={{ flex: "1 1 180px", minWidth: 0 }}>
									<p style={{ ...styles.body, fontWeight: 500 }}>
										{u.name || u.email || u.userId}
										{u.isSelf && (
											<span style={styles.youBadge}>{t("you")}</span>
										)}
									</p>
									{u.name && u.email && (
										<p style={styles.muted}>{u.email}</p>
									)}
								{/* Shareable connect socials link: the signed-in account's own, signed by the server */}
								{u.isSelf && ownConnectUrl ? (
								<div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 4 }}>
									<a
										href={ownConnectUrl}
										target="_blank"
										rel="noopener noreferrer"
										style={{ fontSize: "var(--font-size-11px)", color: "var(--indigo-10)", textDecoration: "none", fontFamily: "monospace", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, maxWidth: 320 }}
										title={t("openConnectPage")}
									>
										{ownConnectUrl.replace(/^https?:\/\/(www\.)?/, "")}
									</a>
									<button
										type="button"
										onClick={(e) => { navigator.clipboard.writeText(ownConnectUrl); const btn = e.currentTarget; btn.textContent = "✓"; setTimeout(() => { btn.textContent = t("copy"); }, 1500); }}
										style={{ fontSize: "var(--font-size-0)", padding: "1px 6px", borderRadius: "var(--radius-2)", border: "1px solid var(--gray-6)", background: "var(--gray-2)", color: "var(--gray-11)", cursor: "pointer", fontFamily: "inherit", fontWeight: 500, flexShrink: 0, lineHeight: "16px" }}
										title={t("copyConnectLink")}
									>
										{t("copy")}
									</button>
								</div>
								) : null}
								</div>
								<span style={styles.muted}>
									{new Date(u.linkedAt).toLocaleDateString()}
								</span>
								{!u.isSelf && u.pickable && (
									<button
										type="button"
										onClick={() => handleQuickSwitch(u.userId)}
										style={styles.switchBtn}
										disabled={loading}
										title={t("switchTo", { name: u.name || u.email || t("thisAccount") })}
									>
										{t("switch")}
									</button>
								)}
								<button
									type="button"
									onClick={() =>
										handleDisconnectUser(
											u.userId,
											u.name || u.email || u.userId,
										)
									}
									style={styles.disconnectBtn}
									disabled={loading}
									title={
										u.isSelf
											? t("disconnectYours")
											: t("removeUser", { name: u.name || u.email || t("thisAccount") })
									}
									aria-label={
										u.isSelf
											? t("disconnectYours")
											: t("removeUser", { name: u.name || u.email || t("thisAccount") })
									}
								>
									{t("disconnect")}
								</button>
							</li>
						))}
					</ul>
				</div>
			)}

			{/* Connect Socials */}
			{ctx?.accountLinked && (
				<ConnectSocialsSection
					canConnect={!!ctx.user?.canConnectSocial}
					socialConnections={socialConnections}
					socialLoading={socialLoading}
					onConnect={(platform: string) => {
						if (!ctx.user?.canConnectSocial) return;
						socialPopupRef.current = window.open(
							`/api/social-connections/oauth-proxy/${encodeURIComponent(platform)}`,
							"social-connect",
							"width=600,height=700,popup=yes",
						);
					}}
					onDisconnect={async (connId, displayName) => {
						if (!window.confirm(t("confirmDisconnectSocial", { name: displayName }))) return;
						try {
							const res = await fetch(`/api/social-connections?id=${connId}`, { method: "DELETE" });
							if (!res.ok) throw new Error(`HTTP ${res.status}`);
							setSocialConnections((prev) => prev.filter((c) => c.id !== connId));
						} catch (err) {
							setFetchError(err instanceof Error ? err.message : t("failedDisconnect"));
						}
					}}
				/>
			)}

			{/* Profile Picker Modal — shown when a platform has multiple profiles/pages */}
			{pendingSelection && (
				// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: backdrop click closes the picker; Escape (document keydown listener) and the Cancel button are the keyboard paths
				// biome-ignore lint/a11y/noNoninteractiveElementInteractions: backdrop click closes the picker; Escape (document keydown listener) and the Cancel button are the keyboard paths
				<div
					style={{
						position: "fixed",
						inset: 0,
						background: "var(--overlay-scrim)",
						display: "flex",
						alignItems: "center",
						justifyContent: "center",
						zIndex: "var(--layer-picker)",
					}}
					onClick={() => setPendingSelection(null)}
				>
					{/* biome-ignore lint/a11y/useKeyWithClickEvents: stopPropagation only, so a click inside the dialog does not reach the closing backdrop */}
					{/* biome-ignore lint/a11y/noNoninteractiveElementInteractions: stopPropagation only, so a click inside the dialog does not reach the closing backdrop */}
					<div
						role="dialog"
						aria-modal="true"
						aria-labelledby="ext-profile-picker-title"
						style={{
							background: "var(--gray-1)",
							borderRadius: "var(--radius-6)",
							padding: "28px 24px 20px",
							maxWidth: 440,
							width: "90%",
							boxShadow: "var(--shadow-2xl)",
							maxHeight: "80vh",
							overflow: "auto",
						}}
						onClick={(e) => e.stopPropagation()}
					>
						<h3 id="ext-profile-picker-title" style={{ margin: "0 0 6px", fontSize: "var(--font-size-4)", fontWeight: 600, color: "var(--gray-12)" }}>
							{t("pickerTitle")}
						</h3>
						<p style={{ margin: "0 0 18px", fontSize: "var(--font-size-13px)", color: "var(--gray-11)", lineHeight: 1.4 }}>
							{t.rich("pickerBody", {
								platform: pendingSelection.platform.charAt(0).toUpperCase() + pendingSelection.platform.slice(1),
								b: (chunks) => <strong>{chunks}</strong>,
							})}
						</p>
						<div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
							{pendingSelection.profiles.map((p) => (
								<button
									key={p.originId}
									type="button"
									onClick={() => handleProfileSelect(p.originId)}
									style={{
										display: "flex",
										alignItems: "center",
										gap: 12,
										padding: "12px 14px",
										border: "1px solid var(--gray-4)",
										borderRadius: "var(--radius-5)",
										background: "var(--gray-1)",
										cursor: "pointer",
										textAlign: "left" as const,
										transition: "border-color 0.15s, box-shadow 0.15s",
										fontFamily: "inherit",
									}}
									onMouseEnter={(e) => {
										(e.currentTarget as HTMLElement).style.borderColor = "var(--indigo-9)";
										(e.currentTarget as HTMLElement).style.boxShadow = "0 0 0 2px var(--accent-a5)";
									}}
									onMouseLeave={(e) => {
										(e.currentTarget as HTMLElement).style.borderColor = "var(--gray-4)";
										(e.currentTarget as HTMLElement).style.boxShadow = "none";
									}}
								>
									{p.avatar ? (
										<img
											src={proxiedAvatarUrl(p.avatar, p.name)}
											alt=""
											style={{ width: 36, height: 36, borderRadius: "var(--radius-4)", objectFit: "cover", flexShrink: 0 }}
										/>
									) : (
										<div
											style={{
												width: 36,
												height: 36,
												borderRadius: "var(--radius-4)",
												background: "var(--gray-3)",
												display: "flex",
												alignItems: "center",
												justifyContent: "center",
												fontSize: "var(--font-size-2)",
												fontWeight: 600,
												color: "var(--gray-9)",
												flexShrink: 0,
											}}
										>
											{(p.name?.[0] || "?").toUpperCase()}
										</div>
									)}
									<div style={{ flex: 1, minWidth: 0 }}>
										<div style={{ fontSize: "var(--font-size-2)", fontWeight: 500, color: "var(--gray-12)" }}>
											{p.name || p.originId}
											{p.isConnected && (
												<span style={{ fontSize: "var(--font-size-0)", color: "var(--green-10)", marginLeft: 6, fontWeight: 600 }}>
													{t("connectedTag")}
												</span>
											)}
										</div>
										<div style={{ fontSize: "var(--font-size-11px)", color: "var(--gray-9)" }}>
											{p.attachType === "page" ? t("kindPage") : p.attachType === "group" ? t("kindGroup") : p.attachType === "account" ? t("kindAccount") : t("kindProfile")}
											{p.type && p.type !== p.attachType ? ` · ${p.type}` : ""}
										</div>
									</div>
									<span style={{ fontSize: "var(--font-size-4)", color: "var(--gray-9)" }}>→</span>
								</button>
							))}
						</div>
						<button
							type="button"
							onClick={() => setPendingSelection(null)}
							style={{
								marginTop: 14,
								width: "100%",
								padding: "8px 0",
								border: "none",
								background: "none",
								color: "var(--gray-11)",
								fontSize: "var(--font-size-13px)",
								cursor: "pointer",
								fontFamily: "inherit",
							}}
						>
							{t("cancel")}
						</button>
					</div>
				</div>
			)}

			{ctx?.accountLinked && ghlLocationId && currentUserId && (
				<div style={styles.card}>
					<h2 style={styles.sectionTitle}>
						{t("socialPlanner")}{" "}
						{scheduledPosts.length > 0 && (
							<span style={styles.countBadge}>{scheduledPosts.length}</span>
						)}
					</h2>
					<p style={{ ...styles.muted, marginBottom: 12 }}>
						{t.rich("plannerBody", {
							link: (chunks) => (
								<a
									href={`/ext/media${ghlContextQs({
										location_id: ghlLocationId,
										company_id: ghlCompanyId,
									})}`}
									style={styles.link}
								>
									{chunks}
								</a>
							),
						})}
					</p>

					{scheduledError && (
						<div style={{ ...styles.errorBanner, marginBottom: 12 }}>
							{scheduledError}
						</div>
					)}

					{scheduledLoading && scheduledPosts.length === 0 ? (
						<p style={styles.muted}>{t("loading")}</p>
					) : scheduledPosts.length === 0 ? (
						<p style={styles.muted}>
							{t.rich("plannerEmpty", {
								link: (chunks) => (
									<a
										href={`/ext/media${ghlContextQs({
											location_id: ghlLocationId,
											company_id: ghlCompanyId,
										})}`}
										style={styles.link}
									>
										{chunks}
									</a>
								),
							})}
						</p>
					) : (
						<ul style={styles.scheduledList}>
							{scheduledPosts.map((p) => (
								<li key={p.id} style={styles.scheduledItem}>
									<div style={styles.scheduledHeader}>
										<span
											style={{
												...styles.statusPill,
												...(statusPillStyle(p.status) ?? {}),
											}}
										>
											{t.has(`status.${p.status}` as never)
												? t(`status.${p.status}` as never)
												: p.status.replace("_", " ")}
										</span>
										<span style={styles.body}>
											{new Date(p.scheduled_for).toLocaleString()}
										</span>
										{p.status === "pending" && (
											<button
												type="button"
												disabled={cancellingId === p.id}
												onClick={() =>
													cancelScheduledPost(
														p.id,
														currentUserId,
														ghlLocationId,
													)
												}
												style={styles.linkDangerBtn}
											>
												{cancellingId === p.id ? "…" : t("cancel")}
											</button>
										)}
									</div>
									{p.payload?.summary && (
										<p
											style={{
												...styles.body,
												marginTop: 6,
												whiteSpace: "pre-wrap",
											}}
										>
											{p.payload.summary}
										</p>
									)}
									{p.payload?.accountIds &&
										p.payload.accountIds.length > 0 && (
											<p style={{ ...styles.muted, marginTop: 4 }}>
												{t("channels", { count: p.payload.accountIds.length })}
											</p>
										)}
									{p.last_error && (
										<p
											style={{
												...styles.muted,
												marginTop: 4,
												color: "var(--red-12)",
											}}
										>
											{t("errorLine", { error: p.last_error })}
										</p>
									)}
								</li>
							))}
						</ul>
					)}
				</div>
			)}

			{ctx?.accountLinked && (
				<>
					<div data-tour="ghl-settings-ai-accounts" style={styles.card}>
						<h2 style={styles.sectionTitle}>{tAi("title")}</h2>
						<p style={{ ...styles.muted, marginBottom: 12 }}>{tAi("intro")}</p>
						<AiAccountsPanel hideIntro />
					</div>

					{/* ShotStack */}
					<div style={styles.card}>
						<h2 style={styles.sectionTitle}>ShotStack</h2>
						<div style={styles.statsRow}>
							<div style={styles.stat}>
								<p style={styles.statValue}>{ctx.templates?.length ?? 0}</p>
								<p style={styles.statLabel}>{t("savedTemplates")}</p>
							</div>
						</div>

						{ctx.templates && ctx.templates.length > 0 && (
							<>
								<div
									style={{
										display: "flex",
										alignItems: "baseline",
										justifyContent: "space-between",
										gap: 8,
										marginTop: 16,
										marginBottom: 8,
										flexWrap: "wrap",
									}}
								>
									<h3 style={{ ...styles.subTitle, margin: 0 }}>{t("templates")}</h3>
									<a
										href={(() => {
											const qs = new URLSearchParams();
											if (ghlLocationId) qs.set("location_id", ghlLocationId);
											if (ghlCompanyId) qs.set("company_id", ghlCompanyId);
											return `/ext/media${qs.toString() ? `?${qs.toString()}` : ""}`;
										})()}
										style={{ ...styles.link, fontWeight: 500 }}
									>
										{t("openGallery")}
									</a>
								</div>
								<div style={styles.tableWrap}>
									<table style={styles.table}>
										<thead>
											<tr>
												<th style={styles.th}>{t("colName")}</th>
												<th style={styles.th}>{t("colEnvironment")}</th>
												<th style={styles.th}>{t("colUpdated")}</th>
												<th style={styles.th}>{t("colActions")}</th>
											</tr>
										</thead>
										<tbody>
											{ctx.templates.map((tpl) => {
												const editorQs = new URLSearchParams();
												if (ghlLocationId) editorQs.set("location_id", ghlLocationId);
												if (ghlCompanyId) editorQs.set("company_id", ghlCompanyId);
												const editorHref = `/ext/media/editor/${tpl.id}${
													editorQs.toString() ? `?${editorQs.toString()}` : ""
												}`;
												return (
													<tr key={tpl.id}>
														<td style={styles.td}>
															{tpl.name}
															{tpl.is_builtin ? (
																<span style={{ ...styles.tagGray, marginLeft: 8 }}>{t("starter")}</span>
															) : null}
														</td>
														<td style={styles.td}>
															{tpl.default_env === "v1" ? t("production") : t("staging")}
														</td>
														<td style={styles.tdMuted}>
															{new Date(tpl.updated_at).toLocaleDateString()}
														</td>
														<td style={styles.td}>
															<a
																href={editorHref}
																style={{ ...styles.link, fontWeight: 500 }}
																title={
																	tpl.is_builtin
																		? t("openReadOnly")
																		: t("openVisual")
																}
															>
																{tpl.is_builtin ? t("cloneEdit") : t("editVisual")}
															</a>
														</td>
													</tr>
												);
											})}
										</tbody>
									</table>
								</div>
							</>
						)}
					</div>

					{/* Storage destination */}
					<div data-tour="ghl-settings-storage" style={styles.card}>
						<h2 style={styles.sectionTitle}>{t("storage")}</h2>
						<StoragePreferencesSection
							apiUrl={(() => {
								const qs = new URLSearchParams();
								if (ghlLocationId) qs.set("locationId", ghlLocationId);
								if (ghlCompanyId) qs.set("companyId", ghlCompanyId);
								return `/api/ghl/storage-preferences${qs.toString() ? `?${qs.toString()}` : ""}`;
							})()}
						/>
					</div>

					{/* HighLevel workflow triggers and actions */}
					{ghlLocationId && (
						<div style={styles.card}>
							<h2 style={styles.sectionTitle}>{tWorkflows("title")}</h2>
							<WorkflowsSection
								apiUrl={(() => {
									const qs = new URLSearchParams({ locationId: ghlLocationId });
									if (ghlCompanyId) qs.set("companyId", ghlCompanyId);
									return `/api/highlevel-workflows/settings?${qs.toString()}`;
								})()}
								ssoPayload={ghlSsoPayload}
							/>
						</div>
					)}

					{/* Billing */}
					<div style={styles.card}>
						<h2 style={styles.sectionTitle}>{t("billing")}</h2>
						<div style={styles.statsRow}>
							<div style={styles.stat}>
								<p style={styles.statValue}>
									{ctx.user?.hasUpgraded ? (
										<span style={styles.tagGreen}>{t("pro")}</span>
									) : (
										<span style={styles.tagGray}>{t("free")}</span>
									)}
								</p>
								<p style={styles.statLabel}>{t("planTier")}</p>
							</div>
							<div style={styles.stat}>
								<p style={styles.statValue}>
									{formatBytes(ctx.user?.maxStorageBytes ?? 0)}
								</p>
								<p style={styles.statLabel}>{t("storageLimit")}</p>
							</div>
						</div>
						{ctx.user?.hasUpgraded ? (
							<a href="/upgrade#billing" target="_blank" rel="noopener noreferrer" style={styles.link}>
								{t("manageBilling")}
							</a>
						) : !plansOnSale() ? (
							// Nothing on sale since 2026-12-11 (lib/plan/tiers.ts UPGRADE_TIERS): where work runs instead.
							<p style={{ ...styles.muted, marginBottom: 10 }}>{t("freeNoteNoPlans")}</p>
						) : (
							<>
								{!ctx.user?.hasEditorAccess ? (
									<p style={{ ...styles.muted, marginBottom: 10 }}>
										{t("noPlan")}{" "}
										<a href="/upgrade" style={styles.link}>
											{t("seePlans")}
										</a>
									</p>
								) : (
									<p style={{ ...styles.muted, marginBottom: 10 }}>
										{t.rich("freeNote", {
											upgrade: (chunks) => (
												<button type="button" onClick={() => requestUpgrade("cloud_compute")} style={styles.linkButton}>
													{chunks}
												</button>
											),
										})}
									</p>
								)}
								<UpgradePicker triggerLabel={t("upgrade")} title={t("choosePlan")} />
							</>
						)}
						<TeamSeatsPanel tone="settings" />
					</div>

					<div data-tour="ghl-settings-mcp" style={styles.card}>
						<h2 style={styles.sectionTitle}>{t("mcpTitle")}</h2>
						<p style={{ ...styles.muted, marginBottom: 12 }}>
							{t("mcpBody", { url: `${publicSiteOrigin()}/api/mcp` })}
						</p>
						<GhlMcpCard />
					</div>

					<div data-tour="ghl-settings-tool-servers" style={styles.card}>
						<h2 style={styles.sectionTitle}>{tServers("title")}</h2>
						<p style={{ ...styles.muted, marginBottom: 12 }}>{tServers("intro")}</p>
						<ToolServersPanel hideIntro />
					</div>
				</>
			)}
		</div>
		<GhlSettingsTourProvider />
		</>
	);
}

const styles: Record<string, React.CSSProperties> = {
	container: {
		fontFamily: "var(--font-ui)",
		// Without it the page is as wide as its widest table or list, and cut off on a phone.
		width: "100%",
		maxWidth: 800,
		margin: "0 auto",
		padding: "24px 16px",
		display: "flex",
		flexDirection: "column",
		gap: 20,
	},
	header: {
		display: "flex",
		alignItems: "center",
		gap: 12,
		flexWrap: "wrap",
	},
	title: {
		fontSize: "var(--font-size-6)",
		fontWeight: 700,
		color: "var(--gray-12)",
		margin: 0,
	},
	badge: {
		fontSize: "var(--font-size-1)",
		fontWeight: 500,
		background: "var(--gray-3)",
		color: "var(--accent-11)",
		padding: "3px 10px",
		borderRadius: "var(--radius-5)",
	},
	card: {
		border: "1px solid var(--gray-5)",
		borderRadius: "var(--radius-5)",
		padding: 20,
		background: "var(--gray-1)",
	},
	sectionTitle: {
		fontSize: "var(--font-size-3)",
		fontWeight: 600,
		color: "var(--gray-12)",
		margin: "0 0 14px 0",
	},
	subTitle: {
		fontSize: "var(--font-size-2)",
		fontWeight: 600,
		color: "var(--gray-12)",
		margin: "16px 0 8px 0",
	},
	row: {
		display: "flex",
		alignItems: "center",
		gap: 12,
	},
	statusDot: {
		width: 10,
		height: 10,
		borderRadius: "50%",
		background: "var(--green-9)",
		flexShrink: 0,
	},
	body: {
		margin: 0,
		fontSize: "var(--font-size-2)",
		color: "var(--gray-12)",
	},
	muted: {
		margin: 0,
		fontSize: "var(--font-size-13px)",
		color: "var(--gray-11)",
	},
	successBanner: {
		fontSize: "var(--font-size-13px)",
		padding: "10px 14px",
		borderRadius: "var(--radius-4)",
		background: "var(--green-4)",
		color: "var(--green-11)",
		border: "1px solid var(--green-7)",
	},
	warningBanner: {
		fontSize: "var(--font-size-13px)",
		padding: "10px 14px",
		borderRadius: "var(--radius-4)",
		background: "var(--amber-3)",
		color: "var(--yellow-11)",
		border: "1px solid var(--yellow-5)",
		marginBottom: 12,
	},
	errorBanner: {
		fontSize: "var(--font-size-13px)",
		padding: "10px 14px",
		borderRadius: "var(--radius-4)",
		background: "var(--gray-3)",
		color: "var(--red-12)",
		border: "1px solid var(--red-8)",
	},
	primaryBtn: {
		fontSize: "var(--font-size-2)",
		fontWeight: 500,
		padding: "8px 20px",
		borderRadius: "var(--radius-3)",
		border: "none",
		background: "var(--accent-9)",
		color: "var(--on-solid)",
		cursor: "pointer",
	},
	secondaryBtn: {
		fontSize: "var(--font-size-13px)",
		fontWeight: 500,
		padding: "8px 16px",
		borderRadius: "var(--radius-3)",
		border: "1px solid var(--gray-6)",
		background: "var(--gray-1)",
		color: "var(--gray-12)",
		cursor: "pointer",
		width: "100%",
	},
	statsRow: {
		display: "flex",
		gap: 24,
		flexWrap: "wrap" as const,
		marginBottom: 12,
	},
	stat: {
		flex: "1 1 120px",
		minWidth: 120,
	},
	statValue: {
		fontSize: "var(--font-size-5)",
		fontWeight: 700,
		color: "var(--gray-12)",
		margin: 0,
	},
	statLabel: {
		fontSize: "var(--font-size-1)",
		color: "var(--gray-11)",
		margin: "2px 0 0 0",
	},
	tableWrap: {
		overflowX: "auto" as const,
		border: "1px solid var(--gray-5)",
		borderRadius: "var(--radius-4)",
	},
	table: {
		width: "100%",
		borderCollapse: "collapse" as const,
		fontSize: "var(--font-size-13px)",
	},
	th: {
		textAlign: "left" as const,
		padding: "8px 12px",
		fontWeight: 600,
		color: "var(--gray-12)",
		background: "var(--gray-2)",
		borderBottom: "1px solid var(--gray-5)",
	},
	td: {
		padding: "8px 12px",
		color: "var(--gray-12)",
		borderBottom: "1px solid var(--gray-4)",
	},
	tdMuted: {
		padding: "8px 12px",
		color: "var(--gray-11)",
		borderBottom: "1px solid var(--gray-4)",
	},
	tagGreen: {
		fontSize: "var(--font-size-11px)",
		fontWeight: 500,
		background: "var(--green-4)",
		color: "var(--green-11)",
		padding: "2px 8px",
		borderRadius: "var(--radius-5)",
	},
	tagGray: {
		fontSize: "var(--font-size-11px)",
		fontWeight: 500,
		background: "var(--gray-3)",
		color: "var(--gray-11)",
		padding: "2px 8px",
		borderRadius: "var(--radius-5)",
	},
	link: {
		fontSize: "var(--font-size-13px)",
		color: "var(--accent-11)",
		textDecoration: "none",
	},
	/** Looks like `link`; opens the upgrade pop-up instead of a new page. */
	linkButton: {
		font: "inherit",
		fontSize: "var(--font-size-13px)",
		color: "var(--accent-11)",
		background: "none",
		border: "none",
		padding: 0,
		cursor: "pointer",
	},
	knownUserRow: {
		display: "flex",
		alignItems: "stretch",
		gap: 6,
	},
	knownUserBtn: {
		flex: 1,
		display: "flex",
		alignItems: "center",
		gap: 12,
		padding: "10px 12px",
		border: "1px solid var(--gray-6)",
		borderRadius: "var(--radius-4)",
		background: "var(--gray-1)",
		cursor: "pointer",
		textAlign: "left" as const,
		fontFamily: "inherit",
	},
	forgetBtn: {
		fontSize: "var(--font-size-4)",
		fontWeight: 400,
		padding: "0 12px",
		borderRadius: "var(--radius-4)",
		border: "1px solid var(--gray-6)",
		background: "var(--gray-1)",
		color: "var(--gray-11)",
		cursor: "pointer",
		lineHeight: 1,
	},
	countBadge: {
		display: "inline-block",
		marginLeft: 8,
		fontSize: "var(--font-size-1)",
		fontWeight: 600,
		background: "var(--gray-3)",
		color: "var(--violet-10)",
		padding: "1px 8px",
		borderRadius: "var(--radius-5)",
		verticalAlign: "middle",
	},
	userList: {
		listStyle: "none",
		margin: 0,
		padding: 0,
		display: "flex",
		flexDirection: "column",
		gap: 8,
	},
	userItem: {
		display: "flex",
		// On a phone the date and buttons go under the name.
		flexWrap: "wrap" as const,
		alignItems: "center",
		gap: 12,
		padding: "10px 12px",
		border: "1px solid var(--gray-5)",
		borderRadius: "var(--radius-4)",
		background: "var(--gray-1)",
	},
	userAvatar: {
		width: 32,
		height: 32,
		borderRadius: "50%",
		background: "var(--gray-4)",
		color: "var(--violet-10)",
		display: "flex",
		alignItems: "center",
		justifyContent: "center",
		fontSize: "var(--font-size-13px)",
		fontWeight: 700,
		flexShrink: 0,
	},
	youBadge: {
		display: "inline-block",
		marginLeft: 8,
		fontSize: "var(--font-size-0)",
		fontWeight: 600,
		textTransform: "uppercase" as const,
		background: "var(--green-4)",
		color: "var(--green-11)",
		padding: "1px 6px",
		borderRadius: "var(--radius-3)",
		verticalAlign: "middle",
	},
	logoCircle: {
		width: 36,
		height: 36,
		borderRadius: "50%",
		background: "var(--accent-9)",
		color: "var(--on-solid)",
		display: "flex",
		alignItems: "center",
		justifyContent: "center",
		fontSize: "var(--font-size-13px)",
		fontWeight: 700,
		flexShrink: 0,
	},
	switchBtn: {
		marginLeft: 12,
		fontSize: "var(--font-size-1)",
		fontWeight: 500,
		padding: "6px 12px",
		borderRadius: "var(--radius-3)",
		border: "1px solid var(--gray-6)",
		background: "var(--gray-1)",
		color: "var(--gray-12)",
		cursor: "pointer",
	},
	disconnectBtn: {
		marginLeft: 8,
		fontSize: "var(--font-size-1)",
		fontWeight: 500,
		padding: "6px 12px",
		borderRadius: "var(--radius-3)",
		border: "1px solid var(--red-5)",
		background: "var(--gray-1)",
		color: "var(--red-11)",
		cursor: "pointer",
	},
	scheduledList: {
		listStyle: "none",
		padding: 0,
		margin: 0,
		display: "flex",
		flexDirection: "column",
		gap: 10,
	},
	scheduledItem: {
		border: "1px solid var(--gray-5)",
		borderRadius: "var(--radius-4)",
		padding: "10px 12px",
		background: "var(--gray-1)",
	},
	scheduledHeader: {
		display: "flex",
		alignItems: "center",
		gap: 10,
		flexWrap: "wrap" as const,
	},
	statusPill: {
		fontSize: "var(--font-size-11px)",
		fontWeight: 600,
		textTransform: "uppercase" as const,
		letterSpacing: 0.4,
		padding: "2px 8px",
		borderRadius: "var(--radius-5)",
	},
	linkDangerBtn: {
		marginLeft: "auto",
		fontSize: "var(--font-size-1)",
		fontWeight: 500,
		background: "transparent",
		color: "var(--red-11)",
		border: "none",
		cursor: "pointer",
		padding: 0,
		textDecoration: "underline",
	},
};

function statusPillStyle(status: string): React.CSSProperties | undefined {
	switch (status) {
		case "pending":
			return { background: "var(--gray-3)", color: "var(--violet-10)" };
		case "in_progress":
			return { background: "var(--gray-3)", color: "var(--sky-11)" };
		case "succeeded":
			return { background: "var(--green-4)", color: "var(--green-11)" };
		case "failed":
			return { background: "var(--gray-3)", color: "var(--red-12)" };
		case "cancelled":
			return { background: "var(--gray-3)", color: "var(--gray-11)" };
		default:
			return undefined;
	}
}

// ─── Connect Socials Section ─────────────────────────────────────────────────

/**
 * Platform metadata for the Connect Socials grid. Mirrors the platforms
 * available in HighLevel's "Connect socials" dialog.
 */
const SOCIAL_PLATFORMS = [
	{
		id: "facebook",
		label: "Facebook",
		color: platformAccent("facebook"),
		bg: platformTint("facebook"),
		icon: "f",
	},
	{
		id: "instagram",
		label: "Instagram",
		color: platformAccent("instagram"),
		bg: platformTint("instagram"),
		icon: "📷",
	},
	{
		id: "google",
		label: "Google Business Profile",
		color: platformAccent("google"),
		bg: platformTint("google"),
		icon: "G",
	},
	{
		id: "linkedin",
		label: "LinkedIn",
		color: platformAccent("linkedin"),
		bg: platformTint("linkedin"),
		icon: "in",
	},
	{
		id: "tiktok",
		label: "TikTok",
		color: platformAccent("tiktok"),
		bg: platformTint("tiktok"),
		icon: "♪",
	},
	{
		id: "youtube",
		label: "YouTube",
		color: platformAccent("youtube"),
		bg: platformTint("youtube"),
		icon: "▶",
	},
	{
		id: "pinterest",
		label: "Pinterest",
		color: platformAccent("pinterest"),
		bg: platformTint("pinterest"),
		icon: "P",
	},
	{
		id: "threads",
		label: "Threads",
		color: platformAccent("threads"),
		bg: platformTint("threads"),
		icon: "@",
	},
] as const;

function platformMeta(platformId: string) {
	return (
		SOCIAL_PLATFORMS.find((p) => p.id === platformId) ?? {
			id: platformId,
			label: platformId.charAt(0).toUpperCase() + platformId.slice(1),
			color: "var(--gray-11)",
			bg: "var(--gray-3)",
			icon: platformId.charAt(0).toUpperCase(),
		}
	);
}

function ConnectSocialsSection({
	socialConnections,
	socialLoading,
	onConnect,
	onDisconnect,
	canConnect,
}: {
	socialConnections: SocialConnection[];
	socialLoading: boolean;
	onConnect: (platform: string) => void;
	onDisconnect: (connId: string, displayName: string) => void;
	canConnect: boolean;
}) {
	const t = useTranslations("publicPages.extSettings");
	// Group connections by platform for display
	const byPlatform = new Map<string, SocialConnection[]>();
	for (const conn of socialConnections) {
		const arr = byPlatform.get(conn.platform) ?? [];
		arr.push(conn);
		byPlatform.set(conn.platform, arr);
	}

	return (
		<div data-tour="ghl-settings-social" style={styles.card}>
			<h2 style={styles.sectionTitle}>
				{t("connectSocials")}{" "}
				{socialConnections.length > 0 && (
					<span style={styles.countBadge}>{socialConnections.length}</span>
				)}
			</h2>

			<p style={{ ...styles.muted, marginBottom: 16 }}>
				{t("socialIntro")}
			</p>

			{/* Connected accounts list */}
			{socialLoading ? (
				<p style={styles.muted}>{t("socialLoading")}</p>
			) : socialConnections.length > 0 ? (
				<ul style={{ ...styles.userList, marginBottom: 16 }}>
					{socialConnections.map((conn) => {
						const meta = platformMeta(conn.platform);
						const displayName = conn.display_name || t("platformAccount", { platform: meta.label });
						const initial = conn.avatar_url
							? null
							: (displayName[0] || meta.icon).toUpperCase();

						const avatarFallback = (
							<div
								style={{
									...styles.userAvatar,
									width: 36,
									height: 36,
									background: meta.bg,
									color: meta.color,
								}}
							>
								{initial ?? (displayName[0] || meta.icon).toUpperCase()}
							</div>
						);
						const avatarEl = conn.avatar_url ? (
							<ImgWithFallback
								src={proxiedAvatarUrl(conn.avatar_url, displayName) ?? conn.avatar_url}
								alt=""
								style={{
									width: 36,
									height: 36,
									borderRadius: "50%",
									objectFit: "cover",
									flexShrink: 0,
								}}
								fallback={avatarFallback}
							/>
						) : (
							avatarFallback
						);

						const nameEl = conn.profile_url ? (
							<a
								href={conn.profile_url}
								target="_blank"
								rel="noopener noreferrer"
								style={{ color: "inherit", textDecoration: "none" }}
								title={t("openOn", { name: displayName, platform: meta.label })}
							>
								{displayName}
							</a>
						) : (
							<>{displayName}</>
						);

						return (
							<li key={conn.id} style={styles.userItem}>
								{/* Avatar — links to profile if URL is known */}
								{conn.profile_url ? (
									<a
										href={conn.profile_url}
										target="_blank"
										rel="noopener noreferrer"
										style={{ flexShrink: 0, lineHeight: 0 }}
									>
										{avatarEl}
									</a>
								) : (
									avatarEl
								)}

								{/* Account info */}
								<div style={{ flex: 1, minWidth: 0 }}>
									<p style={{ ...styles.body, fontWeight: 500 }}>
										{nameEl}
										<span
											style={{
												display: "inline-block",
												marginLeft: 8,
												fontSize: "var(--font-size-0)",
												fontWeight: 600,
												background: meta.bg,
												color: meta.color,
												padding: "1px 6px",
												borderRadius: "var(--radius-3)",
												verticalAlign: "middle",
											}}
										>
											{meta.label}
										</span>
									</p>
									{conn.profile_url && (
										<a
											href={conn.profile_url}
											target="_blank"
											rel="noopener noreferrer"
											style={{ ...styles.muted, fontSize: "var(--font-size-1)", color: "var(--accent-11)", textDecoration: "none" }}
										>
											{conn.profile_url.replace(/^https?:\/\//, "")}
										</a>
									)}
								</div>

								{/* Connected date */}
								<span style={styles.muted}>
									{new Date(conn.created_at).toLocaleDateString()}
								</span>

								{/* Disconnect */}
								<button
									type="button"
									onClick={() => onDisconnect(conn.id, displayName)}
									style={styles.disconnectBtn}
									title={t("disconnectName", { name: displayName })}
								>
									{t("disconnect")}
								</button>
							</li>
						);
					})}
				</ul>
			) : (
				<p style={{ ...styles.muted, marginBottom: 16 }}>
					{t("socialEmpty")}
				</p>
			)}

			{/* Connect buttons grid */}
			{!canConnect ? (
				plansOnSale() ? (
					<p style={{ ...styles.muted, marginBottom: 8 }}>
						{t("socialNeedsPlan")}{" "}
						<button type="button" onClick={() => requestUpgrade("cloud_compute")} style={styles.linkButton}>
							{t("upgrade")}
						</button>
					</p>
				) : (
					<p style={{ ...styles.muted, marginBottom: 8 }}>{t("socialNotOffered")}</p>
				)
			) : null}
			<div
				style={{
					display: "grid",
					gridTemplateColumns: "repeat(auto-fill, minmax(180px, 1fr))",
					gap: 8,
					opacity: canConnect ? 1 : 0.5,
					pointerEvents: canConnect ? "auto" : "none",
				}}
			>
				{SOCIAL_PLATFORMS.map((p, idx) => {
					const connectedCount = byPlatform.get(p.id)?.length ?? 0;
					return (
						<button
							key={`${p.id}-${idx}`}
							type="button"
							onClick={() => onConnect(p.id)}
							style={{
								display: "flex",
								alignItems: "center",
								gap: 8,
								padding: "10px 14px",
								border: "1px solid var(--gray-5)",
								borderRadius: "var(--radius-4)",
								background: "var(--gray-1)",
								cursor: "pointer",
								fontFamily: "inherit",
								fontSize: "var(--font-size-13px)",
								fontWeight: 500,
								color: "var(--gray-12)",
								textAlign: "left" as const,
								transition: "border-color 0.15s, box-shadow 0.15s",
							}}
							onMouseEnter={(e) => {
								(e.currentTarget as HTMLElement).style.borderColor = p.color;
								(e.currentTarget as HTMLElement).style.boxShadow = `0 0 0 1px ${platformTint(p.id, 20)}`;
							}}
							onMouseLeave={(e) => {
								(e.currentTarget as HTMLElement).style.borderColor = "var(--gray-5)";
								(e.currentTarget as HTMLElement).style.boxShadow = "none";
							}}
						>
							<span
								style={{
									width: 24,
									height: 24,
									borderRadius: "var(--radius-3)",
									background: p.bg,
									color: p.color,
									display: "flex",
									alignItems: "center",
									justifyContent: "center",
									fontSize: "var(--font-size-1)",
									fontWeight: 700,
									flexShrink: 0,
								}}
							>
								{p.icon}
							</span>
							<span style={{ flex: 1 }}>
								{connectedCount > 0 ? `${p.label}` : t("connectPlatform", { platform: p.label })}
							</span>
							{connectedCount > 0 && (
								<span
									style={{
										fontSize: "var(--font-size-0)",
										fontWeight: 600,
										background: "var(--green-4)",
										color: "var(--green-11)",
										padding: "1px 6px",
										borderRadius: "var(--radius-3)",
									}}
								>
									{connectedCount}
								</span>
							)}
						</button>
					);
				})}
			</div>
		</div>
	);
}
