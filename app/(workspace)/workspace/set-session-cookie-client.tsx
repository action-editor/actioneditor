"use client";

import { useEffect, useRef } from "react";
import { setSessionCookieAction } from "./set-cookie-action";

/**
 * Invisible client half of `SetSessionCookie`: on mount, when the server sent a
 * grant, it trades it for the ae_session
 * cookie. Cookies cannot be set while a server component renders, only in a
 * server action or a route handler.
 */
export function SetSessionCookieClient({ grant }: { grant: string | null }) {
	const called = useRef(false);
	useEffect(() => {
		if (called.current) return;
		called.current = true;
		if (!grant) return;
		setSessionCookieAction(grant).catch(() => {
			// Non-critical — cookie-based auth is a fallback
		});
	}, [grant]);
	return null;
}
