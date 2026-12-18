"use client";

import { useEffect } from "react";
import { setUserEmail, setUserName } from "@/lib/account/user-name-client";

/**
 * Invisible client component that publishes the server-derived display name
 * into the client-side name store so client-only surfaces (e.g. the AI Director
 * and Help panel) can greet the user by name.
 */
export function SetUserName({ displayName, email }: { displayName: string; email?: string | null }) {
	useEffect(() => {
		setUserName(displayName);
		setUserEmail(email);
	}, [displayName, email]);
	return null;
}
