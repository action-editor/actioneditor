"use client";

import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@actioneditor/ui";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { guestSignInHref } from "@/lib/editor/session";
import { nobodyToAnswer } from "@/lib/editor/web-confirm";
import { logGuestEvent } from "@/lib/guest/events";
import { closeGuestLanding, guestLandingOpen } from "@/lib/guest/landing-state";
import { guestWelcomeSeen, markGuestWelcomeSeen } from "@/lib/guest/welcome-state";
import { GuestBenefits } from "@/packages/actioneditor-editor/editor/GuestBenefits";

/**
 * What a new visitor meets first: sign up free, log in, or continue as a guest. "Continue as
 * guest" opens the editor; closing the window leaves the page as it was. Once per browser. Not
 * for a machine's own tab, nor over the question a pairing link (#agent=) opens with.
 */
export default function GuestWelcome() {
	const t = useTranslations("onboarding.welcome");
	const tHub = useTranslations("toolbar.accountHub");
	const [open, setOpen] = useState(false);
	const signUp = useRef<HTMLAnchorElement>(null);

	useEffect(() => {
		if (guestWelcomeSeen() || window.location.hash.startsWith("#agent")) return;
		if (nobodyToAnswer(window as Parameters<typeof nobodyToAnswer>[0])) return;
		setOpen(true);
		logGuestEvent("signup_prompt_shown", { reason: "welcome" });
	}, []);

	const close = () => {
		setOpen(false);
		markGuestWelcomeSeen();
		logGuestEvent("guest_panel_dismissed");
	};

	return (
		<Dialog open={open} onOpenChange={(next) => (next ? undefined : close())}>
			<DialogContent
				data-guest-welcome
				className="max-h-[90dvh] max-w-md overflow-y-auto"
				// The dialog itself would start on "Continue as guest": it passes links over.
				onOpenAutoFocus={(e) => {
					e.preventDefault();
					signUp.current?.focus();
				}}
			>
				<DialogHeader>
					<DialogTitle>{t("title")}</DialogTitle>
					<DialogDescription>{t("intro")}</DialogDescription>
				</DialogHeader>
				<div className="text-2 text-text-secondary">
					<GuestBenefits className="list-disc space-y-1 pl-5" />
					<p className="mt-3">{t("newsletter")}</p>
				</div>
				<div className="flex flex-col gap-2">
					<a
						ref={signUp}
						href={guestSignInHref()}
						onClick={() => logGuestEvent("signup_prompt_clicked", { reason: "welcome" })}
						className="rounded-md bg-primary px-3 py-3 text-center text-3 font-semibold text-primary-foreground hover:bg-primary/80"
					>
						{tHub("signUpFree")}
					</a>
					<a
						href={guestSignInHref()}
						className="rounded-md border border-border px-3 py-2.5 text-center text-2 text-text-primary hover:bg-background-tertiary"
					>
						{tHub("logIn")}
					</a>
					<button
						type="button"
						onClick={() => {
							close();
							if (guestLandingOpen()) closeGuestLanding();
						}}
						className="py-2 text-2 text-text-secondary underline hover:text-text-primary"
					>
						{tHub("continueAsGuest")}
					</button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
