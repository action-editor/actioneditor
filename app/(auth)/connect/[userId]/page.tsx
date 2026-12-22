"use client";

import { useTranslations } from "use-intl";
import { useCallback, useEffect, useRef, useState } from "react";
import { proxiedAvatarUrl } from "@/lib/avatar";
import { socialOAuthMessage } from "@/lib/posting/oauth-message";
import { platformAccent, platformTint } from "../../../../packages/actioneditor-editor/editor/platform-brand-colors";
import { GenericTour, TourHub } from "../../../../packages/actioneditor-editor/tour";
import { socialConnectTour } from "../../../../packages/actioneditor-editor/tour/tour-hub-steps/social-connect-steps";

/**
 * /connect/<token> — Shareable social media connection page
 *
 * This page can be shared as a URL with anyone. No sign-in or HighLevel
 * login is required. The user simply clicks a platform button, completes
 * the OAuth flow in the popup, and the social account is saved under the
 * owner the link's signed, expiring token names (lib/posting/connect-token.ts;
 * the layout refuses a token that does not verify). The segment is still
 * called `userId` so the route keeps its place; it holds the token.
 *
 * The connected accounts list is intentionally NOT shown here for security.
 */

const PLATFORMS = [
	{ id: "facebook", label: "Facebook", color: platformAccent("facebook"), bg: platformTint("facebook"), icon: "f", note: "" },
	{ id: "instagram", label: "Instagram", color: platformAccent("instagram"), bg: platformTint("instagram"), icon: "📷", note: "viaMetaInstagram" },
	{ id: "google", label: "Google Business Profile", color: platformAccent("google"), bg: platformTint("google"), icon: "G", note: "" },
	{ id: "linkedin", label: "LinkedIn", color: platformAccent("linkedin"), bg: platformTint("linkedin"), icon: "in", note: "" },
	{ id: "tiktok", label: "TikTok", color: platformAccent("tiktok"), bg: platformTint("tiktok"), icon: "♪", note: "" },
	{ id: "youtube", label: "YouTube", color: platformAccent("youtube"), bg: platformTint("youtube"), icon: "▶", note: "" },
	{ id: "pinterest", label: "Pinterest", color: platformAccent("pinterest"), bg: platformTint("pinterest"), icon: "P", note: "" },
	{ id: "threads", label: "Threads", color: platformAccent("threads"), bg: platformTint("threads"), icon: "@", note: "viaMetaThreads" },
] as const;

interface ToastState {
	message: string;
	type: "success" | "error";
}

interface ProfileOption {
	originId: string;
	attachType: string;
	name: string;
	avatar: string;
	type: string;
	profileUrl: string;
	isConnected: boolean;
}

interface PendingSelection {
	platform: string;
	accountId: string;
	reconnectAccounts?: string[];
	profiles: ProfileOption[];
}

export default function ConnectSocialsPage({
	params,
}: {
	params: Promise<{ userId: string }>;
}) {
	const t = useTranslations("publicPages.connectPage");
	const [connectToken, setConnectToken] = useState("");
	const [connecting, setConnecting] = useState<string | null>(null);
	const [toast, setToast] = useState<ToastState | null>(null);
	const [pendingSelection, setPendingSelection] = useState<PendingSelection | null>(null);
	const toastTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** The OAuth popup this page opened: only its messages are acted on. */
	const popupRef = useRef<Window | null>(null);

	// Resolve the dynamic route param (the signed connect token)
	useEffect(() => {
		params.then((p) => setConnectToken(p.userId));
	}, [params]);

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

	// Show a temporary toast notification
	const showToast = useCallback((message: string, type: "success" | "error") => {
		setToast({ message, type });
		if (toastTimer.current) clearTimeout(toastTimer.current);
		toastTimer.current = setTimeout(() => setToast(null), 4000);
	}, []);

	// Attach a specific profile (phase 2)
	const attachProfile = useCallback(async (
		platform: string,
		accountId: string,
		selectedOriginId: string,
		reconnectAccounts?: string[],
	) => {
		setConnecting(platform);
		try {
			const res = await fetch("/api/social-connections", {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					platform,
					accountId,
					reconnectAccounts,
					connectToken,
					selectedOriginId,
				}),
			});
			if (res.ok) {
				showToast(t("connected", { platform: platform.charAt(0).toUpperCase() + platform.slice(1) }), "success");
			} else {
				const err = await res.json().catch(() => ({}));
				showToast(
					(err as { error?: string }).error || t("saveFailed"),
					"error",
				);
			}
		} catch {
			showToast(t("networkError"), "error");
		} finally {
			setConnecting(null);
		}
	}, [connectToken, showToast, t]);

	// Listen for GHL OAuth postMessage callback (from the popup this page opened only)
	useEffect(() => {
		if (!connectToken) return;

		const handler = async (e: MessageEvent) => {
			const msg = socialOAuthMessage(e, popupRef.current, window.location.origin);
			if (!msg) return;
			const { actionType, accountId, reconnectAccounts } = msg as {
				actionType?: unknown;
				accountId?: unknown;
				reconnectAccounts?: string[];
			};
			const platform = typeof msg.platform === "string" ? msg.platform : "";

			if (actionType === "close" && platform && typeof accountId === "string" && accountId) {
				setConnecting(platform);
				try {
					const res = await fetch("/api/social-connections", {
						method: "POST",
						headers: { "Content-Type": "application/json" },
						body: JSON.stringify({
							platform,
							accountId,
							reconnectAccounts,
							connectToken,
						}),
					});
					const data = await res.json();

					if (data.needsSelection && data.profiles?.length) {
						// Multiple profiles — show picker
						setConnecting(null);
						setPendingSelection({
							platform,
							accountId,
							reconnectAccounts,
							profiles: data.profiles,
						});
					} else if (res.ok) {
						showToast(t("connected", { platform: platform.charAt(0).toUpperCase() + platform.slice(1) }), "success");
						setConnecting(null);
					} else {
						showToast(
							(data as { error?: string }).error || t("saveFailed"),
							"error",
						);
						setConnecting(null);
					}
				} catch {
					showToast(t("networkError"), "error");
					setConnecting(null);
				}
			}
		};

		window.addEventListener("message", handler);
		return () => window.removeEventListener("message", handler);
	}, [connectToken, showToast, t]);

	const openOAuth = (platformId: string) => {
		if (!connectToken) return;
		setConnecting(platformId);
		const popup = window.open(
			`/api/social-connections/oauth-proxy/${encodeURIComponent(platformId)}?t=${encodeURIComponent(connectToken)}`,
			"social-connect",
			"width=600,height=700,popup=yes",
		);
		popupRef.current = popup;
		if (!popup) {
			setConnecting(null);
			return;
		}
		const timer = window.setInterval(() => {
			if (!popup.closed) return;
			window.clearInterval(timer);
			setConnecting((cur) => (cur === platformId ? null : cur));
		}, 400);
	};

	const handleProfileSelect = (originId: string) => {
		if (!pendingSelection) return;
		const { platform, accountId, reconnectAccounts } = pendingSelection;
		setPendingSelection(null);
		attachProfile(platform, accountId, originId, reconnectAccounts);
	};

	if (!connectToken) {
		return (
			<div style={styles.pageWrap}>
				<div style={styles.card}>
					<p style={styles.muted}>{t("loading")}</p>
				</div>
			</div>
		);
	}

	return (
		<div style={styles.pageWrap}>
			<div style={styles.card}>
				{/* Header */}
				<div style={styles.header}>
					<h1 style={styles.title}>{t("title")}</h1>
					<p style={styles.subtitle}>
						{t("subtitle")}
					</p>
				</div>

				{/* Platform grid */}
				<div style={styles.grid} data-tour="platform-grid">
					{PLATFORMS.map((p, idx) => (
						<div key={`${p.id}-${idx}`} style={{ display: "flex", flexDirection: "column" }}>
							<button
								type="button"
								onClick={() => openOAuth(p.id)}
								disabled={connecting !== null}
								{...(connecting === p.id
									? { "data-tour": "oauth-popup-open" }
									: {})}
								style={{
									...styles.platformBtn,
									opacity: connecting && connecting !== p.id ? 0.5 : 1,
								}}
								onMouseEnter={(e) => {
									(e.currentTarget as HTMLElement).style.borderColor = p.color;
									(e.currentTarget as HTMLElement).style.boxShadow = `0 0 0 2px ${platformTint(p.id)}`;
									(e.currentTarget as HTMLElement).style.transform = "translateY(-1px)";
								}}
								onMouseLeave={(e) => {
									(e.currentTarget as HTMLElement).style.borderColor = "var(--gray-4)";
									(e.currentTarget as HTMLElement).style.boxShadow = "none";
									(e.currentTarget as HTMLElement).style.transform = "none";
								}}
							>
								<span
									style={{
										...styles.platformIcon,
										background: p.bg,
										color: p.color,
									}}
								>
									{p.icon}
								</span>
								<span style={styles.platformLabel}>
									{connecting === p.id ? t("connecting") : t("connectPlatform", { platform: p.label })}
								</span>
							</button>
							{p.note && (
								<span style={styles.platformNote}>{t(p.note)}</span>
							)}
						</div>
					))}
				</div>

				{/* Footer hint */}
				<p style={styles.footerHint}>
					{t("footerHint")}
				</p>
			</div>

			{/* Profile Picker Modal */}
			{pendingSelection && (
				// biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/useKeyWithClickEvents: backdrop click closes the picker; Escape (document keydown above) and the Cancel button are the keyboard paths
				// biome-ignore lint/a11y/noNoninteractiveElementInteractions: backdrop click closes the picker; Escape (document keydown above) and the Cancel button are the keyboard paths
				<div
					data-tour="profile-picker"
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
						aria-labelledby="profile-picker-title"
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
						<h3 id="profile-picker-title" style={{ margin: "0 0 6px", fontSize: "var(--font-size-4)", fontWeight: 600, color: "var(--gray-12)" }}>
							{t("selectTitle")}

						</h3>
						<p style={{ margin: "0 0 18px", fontSize: "var(--font-size-13px)", color: "var(--gray-11)", lineHeight: 1.4 }}>
							{t.rich("selectBody", {
								platform: pendingSelection.platform.charAt(0).toUpperCase() + pendingSelection.platform.slice(1),
								strong: (chunks) => <strong>{chunks}</strong>,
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
										<img src={proxiedAvatarUrl(p.avatar, p.name)} alt="" style={{ width: 36, height: 36, borderRadius: "var(--radius-4)", objectFit: "cover", flexShrink: 0 }} />
									) : (
										<div style={{ width: 36, height: 36, borderRadius: "var(--radius-4)", background: "var(--gray-3)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: "var(--font-size-2)", fontWeight: 600, color: "var(--gray-9)", flexShrink: 0 }}>
											{(p.name?.[0] || "?").toUpperCase()}
										</div>
									)}
									<div style={{ flex: 1, minWidth: 0 }}>
										<div style={{ fontSize: "var(--font-size-2)", fontWeight: 500, color: "var(--gray-12)" }}>
											{p.name || p.originId}
											{p.isConnected && (
												<span style={{ fontSize: "var(--font-size-0)", color: "var(--green-10)", marginLeft: 6, fontWeight: 600 }}>{t("connectedBadge")}</span>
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
							style={{ marginTop: 14, width: "100%", padding: "8px 0", border: "none", background: "none", color: "var(--gray-11)", fontSize: "var(--font-size-13px)", cursor: "pointer", fontFamily: "inherit" }}
						>
							{t("cancel")}

						</button>
					</div>
				</div>
			)}

			{/* Toast notification */}
			{toast && (
				<div
					style={{
						...styles.toast,
						background: toast.type === "success" ? "var(--green-9)" : "var(--red-9)",
					}}
				>
					<span style={styles.toastIcon}>
						{toast.type === "success" ? "✓" : "✕"}
					</span>
					{toast.message}
				</div>
			)}

			<GenericTour useTour={socialConnectTour.useTour} theme={socialConnectTour.config.theme} />
			<TourHub />
		</div>
	);
}

// ─── Styles ──────────────────────────────────────────────────────────────────

const styles: Record<string, React.CSSProperties> = {
	pageWrap: {
		minHeight: "100vh",
		display: "flex",
		alignItems: "center",
		justifyContent: "center",
		padding: 24,
		background: "linear-gradient(135deg, var(--gray-2) 0%, var(--gray-3) 50%, var(--gray-2) 100%)",
		fontFamily: "var(--font-ui)",
	},
	card: {
		width: "100%",
		maxWidth: 520,
		background: "var(--gray-1)",
		borderRadius: "var(--radius-6)",
		border: "1px solid var(--gray-4)",
		boxShadow: "var(--shadow-md)",
		padding: "36px 32px 28px",
	},
	header: {
		textAlign: "center" as const,
		marginBottom: 28,
	},
	iconCircle: {
		width: 48,
		height: 48,
		borderRadius: "50%",
		background: "linear-gradient(135deg, var(--indigo-10), var(--violet-9))",
		color: "var(--on-solid)",
		display: "inline-flex",
		alignItems: "center",
		justifyContent: "center",
		marginBottom: 16,
	},
	title: {
		fontSize: "var(--font-size-6)",
		fontWeight: 700,
		color: "var(--gray-12)",
		margin: "0 0 8px",
		letterSpacing: "-0.01em",
	},
	subtitle: {
		fontSize: "var(--font-size-2)",
		color: "var(--gray-11)",
		margin: 0,
		lineHeight: 1.5,
	},
	grid: {
		display: "grid",
		gridTemplateColumns: "repeat(auto-fill, minmax(200px, 1fr))",
		gap: 10,
	},
	platformBtn: {
		display: "flex",
		alignItems: "center",
		gap: 10,
		padding: "12px 16px",
		border: "1px solid var(--gray-4)",
		borderRadius: "var(--radius-5)",
		background: "var(--gray-1)",
		cursor: "pointer",
		fontFamily: "inherit",
		fontSize: "var(--font-size-2)",
		fontWeight: 500,
		color: "var(--gray-12)",
		textAlign: "left" as const,
		transition: "all 0.15s ease",
	},
	platformIcon: {
		width: 28,
		height: 28,
		borderRadius: "var(--radius-3)",
		display: "flex",
		alignItems: "center",
		justifyContent: "center",
		fontSize: "var(--font-size-13px)",
		fontWeight: 700,
		flexShrink: 0,
	},
	platformLabel: {
		flex: 1,
	},
	platformNote: {
		fontSize: "var(--font-size-11px)",
		color: "var(--gray-9)",
		lineHeight: 1.35,
		padding: "4px 6px 0",
	},
	footerHint: {
		fontSize: "var(--font-size-1)",
		color: "var(--gray-9)",
		textAlign: "center" as const,
		marginTop: 20,
		marginBottom: 0,
	},
	muted: {
		color: "var(--gray-11)",
		fontSize: "var(--font-size-2)",
		textAlign: "center" as const,
	},
	toast: {
		position: "fixed" as const,
		bottom: 24,
		left: "50%",
		transform: "translateX(-50%)",
		color: "var(--on-solid)",
		padding: "12px 24px",
		borderRadius: "var(--radius-5)",
		fontSize: "var(--font-size-2)",
		fontWeight: 500,
		display: "flex",
		alignItems: "center",
		gap: 8,
		boxShadow: "var(--shadow-xl)",
		zIndex: "var(--layer-modal)",
		animation: "slideUp 0.3s ease",
	},
	toastIcon: {
		fontSize: "var(--font-size-3)",
		fontWeight: 700,
	},
};
