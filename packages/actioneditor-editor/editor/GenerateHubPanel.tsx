"use client";

import { openKeysFor } from "./settings/open-keys";
import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { Sparkles, X } from "lucide-react";
import { useTranslations } from "use-intl";
import { useEffect, useRef, useState } from "react";
import { getEditorHost } from "@/packages/editor-host";
import { machineRunGoing, useGenerateImageStore } from "../stores/generate-image-store";
import { useGenerateVideoStore } from "../stores/generate-video-store";
import { useVoicesStore } from "../stores/voices-store";
import { FredirectLinksPanel } from "./FredirectLinksPanel";
import { GenerateImagePanel } from "./GenerateImagePanel";
import { GenerateVideoPanel } from "./GenerateVideoPanel";
import { ModalTabs } from "./ModalTabs";
import { ProviderAccountsPanel } from "./providers/ProviderAccountsPanel";
import { useProviderPanelStore } from "./providers/provider-panel-store";
import { VoicesPanel } from "./VoicesPanel";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";

type GenerateTab = "image" | "video" | "voice" | "links" | "accounts";

// Labels are message keys under generate.hub.tabs.
// The AI accounts tab is added where the tabs are drawn: its name is in its own messages.
type BuiltInTab = Exclude<GenerateTab, "accounts">;
const TABS: ReadonlyArray<{ id: BuiltInTab; label: BuiltInTab }> = [
	{ id: "image", label: "image" },
	{ id: "video", label: "video" },
	{ id: "voice", label: "voice" },
	{ id: "links", label: "links" },
];

function closeGenerateHub() {
	useGenerateImageStore.getState().close();
	useGenerateVideoStore.setState({ isOpen: false });
	useVoicesStore.getState().close();
	useProviderPanelStore.getState().close();
}

export function GenerateHubPanel() {
	const imageOpen = useGenerateImageStore((s) => s.isOpen);
	const embedWithVideo = useGenerateImageStore((s) => s.embedWithVideo);
	const videoOpen = useGenerateVideoStore((s) => s.isOpen);
	const voicesOpen = useVoicesStore((s) => s.isOpen);
	// A person's own HeyGen / Higgsfield account: its own tab, opened here or from the Keys window.
	const accountsOpen = useProviderPanelStore((s) => s.isOpen);
	const accountsProviderId = useProviderPanelStore((s) => s.providerId);
	const t = useTranslations("generate.hub");
	const tAccounts = useTranslations("providerPanel");
	const [tab, setTab] = useState<GenerateTab>("image");
	const [mounted, setMounted] = useState({
		image: false,
		video: false,
		voice: false,
	});
	const prev = useRef({
		image: false,
		video: false,
		voice: false,
	});
	const prevAccounts = useRef(false);

	const hubOpen = imageOpen || videoOpen || voicesOpen || accountsOpen;

	useEffect(() => {
		if (!hubOpen) {
			setMounted({ image: false, video: false, voice: false });
			prev.current = {
				image: false,
				video: false,
				voice: false,
			};
			prevAccounts.current = false;
			return;
		}
		let next: GenerateTab | null = null;
		if (accountsOpen && !prevAccounts.current) next = "accounts";
		else if (voicesOpen && !prev.current.voice) next = "voice";
		else if (videoOpen && !prev.current.video) next = "video";
		else if (imageOpen && !prev.current.image && !embedWithVideo)
			next = "image";
		prev.current = {
			image: imageOpen,
			video: videoOpen,
			voice: voicesOpen,
		};
		prevAccounts.current = accountsOpen;
		if (next) {
			setTab(next);
		} else {
			setTab((current) => {
				if (current === "links") return current;
				if (current === "accounts") return current;
				const alive: Record<Exclude<GenerateTab, "links" | "accounts">, boolean> = {
					image: imageOpen,
					video: videoOpen,
					voice: voicesOpen,
				};
				if (alive[current]) return current;
				if (imageOpen) return "image";
				if (videoOpen) return "video";
				if (voicesOpen) return "voice";
				if (accountsOpen) return "accounts";
				return current;
			});
		}
		setMounted((current) => ({
			image: current.image || imageOpen,
			video: current.video || videoOpen,
			voice: current.voice || voicesOpen,
		}));
	}, [hubOpen, imageOpen, videoOpen, voicesOpen, accountsOpen, embedWithVideo]);

	if (!hubOpen) return null;

	const select = (next: GenerateTab) => {
		setTab(next);
		if (next === "links" || next === "accounts") return;
		if (next === "video") {
			const video = useGenerateVideoStore.getState();
			if (!video.isOpen && !mounted.video) video.open();
			else useGenerateVideoStore.setState({ isOpen: true });
		} else {
			useGenerateVideoStore.setState({ isOpen: false });
		}
		if (next === "image") {
			const image = useGenerateImageStore.getState();
			if (!image.isOpen) image.open();
			else useGenerateImageStore.setState({ embedWithVideo: false });
		}
		if (next === "voice" && !useVoicesStore.getState().isOpen) {
			useVoicesStore.getState().open();
		}
		// The tab just chosen keeps the window open from here on.
		useProviderPanelStore.getState().close();
	};

	const wide = tab === "links";

	return (
		<Dialog open onOpenChange={(open) => !open && closeGenerateHub()}>
			<DialogContent
				data-tour="generate-hub-panel"
				// A picture being made on the person's own compute: a stray click or Escape keeps the window.
				// The close button still closes it, and the run goes on (generate-image-store machineRun).
				onPointerDownOutside={(event) => {
					if (machineRunGoing()) event.preventDefault();
				}}
				onEscapeKeyDown={(event) => {
					if (machineRunGoing()) event.preventDefault();
				}}
				className={
					wide
						? "max-w-5xl w-[min(72rem,96vw)] min-w-0 h-[min(860px,92vh)] p-0 gap-0 top-[4vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden flex flex-col"
						: "max-w-3xl min-w-0 p-0 gap-0 top-[8vh] translate-y-0 bg-background-secondary border-border rounded-2xl overflow-hidden"
				}
				hideCloseButton
			>
				<div className="flex items-center justify-between px-5 pt-4 pb-2 shrink-0">
					<div className="flex items-center gap-2">
						<Sparkles size={16} className="text-primary" />
						<DialogTitle className="text-2 font-bold text-text-primary tracking-tight">
							{t("title")}
						</DialogTitle>
					</div>
					<button
						type="button"
						data-tour="generate-hub-close"
						onClick={closeGenerateHub}
						className="p-1.5 rounded-lg hover:bg-background-elevated text-text-muted hover:text-text-primary"
						aria-label={t("close")}
					>
						<X size={14} />
					</button>
				</div>
				<div className="px-5 pb-3 shrink-0">
					<ModalTabs
						label={t("title")}
						tourPrefix="generate-tab"
						value={tab}
						onChange={select}
						tabs={[
							// Short links need an fRedirect account on the internet, which the Claude artifact cannot reach.
							...TABS.filter((item) => !(item.id === "links" && isClaudeArtifact())).map((item) => ({ id: item.id, label: t(`tabs.${item.label}`) })),
							// Guests have no account to keep a key on, so the tab is not offered to them.
							...(!getEditorHost().libraries.account ? [] : [{ id: "accounts" as const, label: tAccounts("tab") }]),
						]}
					/>
				</div>
				{(tab === "image" || tab === "video") && getEditorHost().libraries.account ? (
					// Our own engines stay the default; this is the way to the person's own Higgsfield account.
					<p data-generate-hub-account-hint className="shrink-0 px-5 pb-1 text-11px text-text-secondary">
						{tAccounts("promo.lead")}{" "}
						<button
							type="button"
							className="cursor-pointer border-0 bg-transparent p-0 text-11px text-text-primary underline"
							onClick={() => {
								useProviderPanelStore.getState().open("higgsfield");
								setTab("accounts");
							}}
						>
							{tAccounts("promo.action", { provider: "Higgsfield" })}
						</button>
					</p>
				) : null}
				<div className={wide ? "flex-1 min-h-0 min-w-0 overflow-hidden" : "min-w-0 max-w-full overflow-hidden"}>
					<div className={tab === "image" ? "" : "hidden"}>
						{mounted.image ? (
							<GenerateImagePanel
								inShell
								isOpen={imageOpen}
								onClose={() => useGenerateImageStore.getState().close()}
							/>
						) : null}
					</div>
					<div className={tab === "video" ? "" : "hidden"}>
						{mounted.video ? (
							<GenerateVideoPanel inShell isOpen onClose={closeGenerateHub} />
						) : null}
					</div>
					<div className={tab === "voice" ? "" : "hidden"}>
						{mounted.voice ? (
							<VoicesPanel
								inShell
								isOpen={voicesOpen}
								onClose={() => useVoicesStore.getState().close()}
							/>
						) : null}
					</div>
					<div
						className={
							tab === "links" ? "h-full min-h-0 overflow-y-auto" : "hidden"
						}
					>
						<FredirectLinksPanel />
					</div>
					{tab === "accounts" ? (
						<div data-tour="generate-hub-accounts" className="max-h-[calc(88vh-7.5rem)] overflow-y-auto px-5 pb-5 custom-scrollbar">
							<ProviderAccountsPanel
								initialProviderId={accountsProviderId}
								onOpenKeys={(providerId) => {
									closeGenerateHub();
									openKeysFor(providerId);
								}}
							/>
						</div>
					) : null}
				</div>
			</DialogContent>
		</Dialog>
	);
}
