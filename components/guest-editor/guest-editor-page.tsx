"use client";

import dynamic from "@/src/web/dynamic";
import Image from "@/src/web/image";
import { useTranslations } from "use-intl";
import { useEffect, useState } from "react";
import { ACTION_EDITOR_POSTER } from "@/components/action-editor-backdrop";
import { canRunLiveEditor } from "@/components/action-editor-backdrop/can-run-live-editor";
import { installGuestFetchGuard } from "@/components/action-editor-backdrop/guest-fetch-guard";
import { agentBridgeEnabled } from "@/sites";
import { DevelopedBy } from "@/components/developed-by";
import { GuestBenefits } from "@/packages/actioneditor-editor/editor/GuestBenefits";
import { guestSignInHref, isDesktopBuild, setEditorSessionMode } from "@/lib/editor/session";
import { claimGuestWelcome } from "@/lib/guest/welcome-state";
import { STANDALONE_DARK } from "@/lib/theme/standalone-page";

const GuestEditor = dynamic(() => import("./guest-editor"), { ssr: false });
// The work list in the bottom-right corner: what this tab is doing, in order, with a cancel each.
const GuestWorkBar = dynamic(() => import("./guest-work-bar"), { ssr: false });
// Phones and tablets: one line on what runs here and which models are too large for it, until closed once.
const PhoneGuestStrip = dynamic(() => import("./phone-guest-strip"), { ssr: false });
// The sign-up window a new visitor meets, over the front door or the editor.
const GuestWelcome = dynamic(() => import("./guest-welcome"), { ssr: false });
// An AI client on this computer driving this tab, with no account and no server of ours (lib/agent-bridge).
const AgentConnect = dynamic(() => import("./agent-connect"), { ssr: false });

/**
 * The desktop app's hidden window that runs jobs for the person's other
 * devices (desktop/src/node-host.ts). It pairs with the app's job host through
 * a #agent= link, as a Space's tab does, so it needs the pairing question that
 * the app otherwise leaves out (agentBridgeEnabled: the app is its own bridge).
 * EditorTab marks that window before the page loads
 * (workers/browser-editor-space/node-direct/editor-tab.ts); the app's own
 * window never carries the mark.
 */
function desktopJobWindow(): boolean {
	return process.env.PUBLIC_DESKTOP === "1" && typeof window !== "undefined" && (window as { __askRemotePerson?: boolean }).__askRemotePerson === true;
}

/**
 * The guest editor page: the real editor, interactive, with the work kept in
 * this browser. Phones get it too: they edit and export here, and run the AI
 * models their browser can hold (lib/device/local-ai-fit.ts). Browsers without
 * WebCodecs or WebGL get the poster with the sign-up card instead, since the
 * editor cannot run there.
 */
export function GuestEditorPage({ templateId }: { templateId: string | null }) {
	// A guest from the first client render, so every effect in this commit sees
	// one: BrowserAiBoot is a sibling rendered before this page, and its effect
	// runs before ours. Not on the server, where this module state is shared
	// by every request.
	if (typeof window !== "undefined") setEditorSessionMode("guest");
	const [device, setDevice] = useState<"unknown" | "live" | "poster">("unknown");

	useEffect(() => {
		if (!isDesktopBuild()) claimGuestWelcome();
		// In this order: the mode, then the guard, then the device decision,
		// all before the editor mounts and its effects start fetching.
		setEditorSessionMode("guest");
		const uninstall = installGuestFetchGuard();
		setDevice(canRunLiveEditor({ allowReducedMotion: true, allowPhones: true }) ? "live" : "poster");
		return uninstall;
	}, []);

	if (device === "poster") return <GuestPosterCard />;
	if (device === "unknown") return <GuestEditorLoading />;
	return (
		<>
			{isDesktopBuild() ? null : <GuestWelcome />}
			<PhoneGuestStrip />
			<GuestEditor templateId={templateId} />
			<GuestWorkBar />
			{agentBridgeEnabled() || desktopJobWindow() ? <AgentConnect /> : null}
		</>
	);
}

/** Server-rendered until the device is known, so a slow phone shows this rather than a blank page. */
function GuestEditorLoading() {
	const t = useTranslations("guest.page");
	return (
		<div
			className="flex h-full min-h-0 flex-1 flex-col items-center justify-center"
			style={{ backgroundColor: STANDALONE_DARK.page }}
		>
			<p className="text-2 text-gray-11">{t("loading")}</p>
		</div>
	);
}

/** The still poster and sign-up card for browsers that cannot run the editor (no WebCodecs or WebGL). */
function GuestPosterCard() {
	const t = useTranslations("guest.page");
	return (
		<div className="relative min-h-[100dvh]" style={{ backgroundColor: STANDALONE_DARK.page }}>
			<div
				aria-hidden="true"
				className="absolute inset-0 bg-cover bg-top opacity-40"
				style={{ backgroundImage: `url(${ACTION_EDITOR_POSTER})` }}
			/>
			<div className="relative z-10 flex min-h-[100dvh] items-center justify-center px-4 py-16">
				<div className="w-full max-w-md rounded-2xl bg-gray-1/95 px-6 py-10 text-center shadow-2xl ring-1 ring-black/10 backdrop-blur">
					<Image
						src="/action-editor-logo.png"
						alt="Action Editor"
						width={1006}
						height={184}
						priority
						className="mb-6 h-auto w-full"
					/>
					<p className="mb-4 text-gray-11">{t("cannotRun")}</p>
					<p className="mb-6 text-2 text-gray-11">{t("cloudPitch")}</p>
					<GuestBenefits className="mb-6 list-disc space-y-1 pl-5 text-left text-2 text-gray-11" />
					<div className="flex gap-3">
						<a
							href={guestSignInHref()}
							className="flex-1 rounded-xl bg-indigo-9 px-4 py-4 text-center font-bold text-white shadow-lg transition-colors hover:bg-indigo-10"
						>
							{t("signUpFree")}
						</a>
						<a
							href={guestSignInHref()}
							className="flex-1 rounded-xl border border-gray-6 px-4 py-4 text-center font-bold text-gray-12 transition-colors hover:bg-gray-4"
						>
							{t("logIn")}
						</a>
					</div>
					<DevelopedBy className="mt-6 border-t border-gray-6 pt-4 text-gray-11" />
				</div>
			</div>
		</div>
	);
}
