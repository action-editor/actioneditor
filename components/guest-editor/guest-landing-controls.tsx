"use client";

import { type ReactNode, useEffect } from "react";
import { closeGuestLanding, rememberGuestLandingClosed, watchGuestLanding } from "@/lib/guest/landing-state";

/**
 * A button that closes the landing page: the copy goes and the editor takes
 * the whole window. On another page (`href`, the front door's address) it is
 * a link there that opens the editor rather than the landing page again.
 */
export function GuestLandingClose({ className, href, children }: { className?: string; href?: string; children: ReactNode }) {
	if (href) {
		return (
			<a className={className} href={href} onClick={rememberGuestLandingClosed}>
				{children}
			</a>
		);
	}
	return (
		<button type="button" className={className} onClick={closeGuestLanding}>
			{children}
		</button>
	);
}

/**
 * Keeps the page a page while the editor runs inside it: the keys reach the
 * editor only while it is in use (watchGuestLanding in
 * lib/guest/landing-state.ts has the rules). Renders nothing.
 */
export function GuestLandingInput() {
	useEffect(() => watchGuestLanding(), []);
	return null;
}
