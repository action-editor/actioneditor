"use client";

import type { LucideIcon } from "lucide-react";
import { useTranslations } from "use-intl";
import { guestSignInHref } from "@/lib/editor/session";
import { getEditorHost } from "@/packages/editor-host";
import type { Feature } from "@/lib/plan/grants";
import { requestSignup, type SignupReason } from "@/lib/plan/upgrade-offers";
import { useUIStore } from "../stores/ui-store";

/**
 * Whether the editor is running for a guest: the store once the host has set
 * it, and before that the session module, which a guest page sets before the
 * editor renders. Use it to choose what to draw. An effect that would call the
 * server still asks the host (getEditorHost()) itself.
 */
export function useGuestSession(): boolean {
	const fromStore = useUIStore((s) => s.sessionMode === "guest");
	return fromStore || getEditorHost().identity.promptForAccount;
}

/**
 * What a guest sees in place of a panel that only works with an account (API
 * keys, devices, short links, Research): what it does, that it
 * needs a free account, and Sign up free, which opens the sign-up prompt
 * (requestSignup). A panel that shows this loads nothing, so a guest never
 * sees a failed request, or an empty list that is only empty because the
 * server said no.
 */
type GuestSignupCardProps = {
	/** Which panel this stands in for, as `data-guest-signup` (for tests). */
	panel: string;
	icon?: LucideIcon;
	/** The feature as it reads mid-sentence, for the prompt's title: "Sign up free for {name}". */
	name: string;
	/** A short heading: what the feature does for them. */
	title: string;
	/** One or two short sentences on what it does. */
	body: string;
	/** Why it needs an account. */
	need?: string;
	feature?: Feature;
	reason?: SignupReason;
	className?: string;
};

export function GuestSignupCard(props: GuestSignupCardProps) {
	const t = useTranslations("editorPanelsA.guestSignupCard");
	return <GuestSignupCardBody {...props} t={(key) => t(key)} />;
}

/** The card itself, given its text: a plain function, so a test can call it outside React. */
export function GuestSignupCardBody({
	panel,
	icon: Icon,
	name,
	title,
	body,
	need,
	feature = "cloud_compute",
	reason = "cloud",
	className = "",
	t,
}: GuestSignupCardProps & { t: (key: "need" | "signUp" | "haveAccount" | "logIn") => string }) {
	return (
		<div
			data-guest-signup={panel}
			className={`flex flex-col items-center gap-3 px-6 py-10 text-center ${className}`}
		>
			{Icon ? (
				<div className="flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
					<Icon size={22} className="text-primary" />
				</div>
			) : null}
			<div className="max-w-sm space-y-1.5">
				<h3 className="text-2 font-semibold text-text-primary">{title}</h3>
				<p className="text-1 leading-relaxed text-text-secondary">{body}</p>
				<p className="text-1 text-text-muted">{need ?? t("need")}</p>
			</div>
			<button
				type="button"
				onClick={() => requestSignup(feature, reason, undefined, name)}
				className="rounded-lg bg-primary px-4 py-2 text-1 font-semibold text-primary-foreground hover:bg-primary/80"
			>
				{t("signUp")}
			</button>
			<p className="text-11px text-text-muted">
				{t("haveAccount")}{" "}
				<a href={guestSignInHref({ updates: false })} className="text-primary hover:underline">
					{t("logIn")}
				</a>
			</p>
		</div>
	);
}
