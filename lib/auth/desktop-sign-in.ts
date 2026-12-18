import { signState, verifyState } from "@/lib/ghl/sso";
import {
	DESKTOP_SIGN_IN_TTL_MS,
	desktopSignInLink,
	isSignInChallenge,
	isSignInVerifier,
} from "@/lib/desktop/sign-in-link";

/**
 * The server's half of desktop Google sign-in (lib/desktop/sign-in-link.ts):
 * the signed code the browser hands to the app, and its check at the
 * exchange. Stateless: the code is signed with GHL_SHARED_SECRET, like the
 * session cookie, and binds the account to the app's challenge.
 */

type CodePayload = { k: "desktop-sign-in"; u: string; c: string; exp: number };

export function makeDesktopSignInCode(userId: string, challenge: string, now = Date.now()): string {
	if (!isSignInChallenge(challenge)) throw new Error("desktop sign-in: bad challenge");
	return signState({ k: "desktop-sign-in", u: userId, c: challenge, exp: now + DESKTOP_SIGN_IN_TTL_MS } satisfies CodePayload);
}

async function challengeOf(verifier: string): Promise<string> {
	const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
	let s = "";
	for (const b of digest) s += String.fromCharCode(b);
	return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The account a code names, when the code is ours, unexpired and the verifier matches; else null. */
export async function readDesktopSignInCode(code: string, verifier: string, now = Date.now()): Promise<string | null> {
	if (!isSignInVerifier(verifier)) return null;
	const data = verifyState<Partial<CodePayload>>(code);
	if (!data || data.k !== "desktop-sign-in" || typeof data.u !== "string" || !data.u) return null;
	if (typeof data.exp !== "number" || now > data.exp) return null;
	if (!isSignInChallenge(data.c) || (await challengeOf(verifier)) !== data.c) return null;
	return data.u;
}

function escapeHtml(text: string): string {
	return text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
}

/** The page the browser shows while it hands the sign-in to the app. */
export function handoffPage(code: string): string {
	const link = escapeHtml(desktopSignInLink(code));
	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<meta http-equiv="refresh" content="0;url=${link}">
<title>Back to Action Editor</title>
<style>
body{margin:0;min-height:100vh;display:grid;place-items:center;font:16px/1.5 system-ui,-apple-system,sans-serif;background:#0b0d0c;color:#e8ebe9}
main{max-width:26rem;padding:2rem;text-align:center}
a{display:inline-block;margin-top:1rem;padding:.75rem 1.5rem;border-radius:.75rem;background:#22c55e;color:#04130a;font-weight:600;text-decoration:none}
p{color:#a7ada9}
</style>
</head>
<body>
<main>
<h1>You're signed in</h1>
<p>Your browser is handing the sign-in to the Action Editor app. If it asks, allow it to open Action Editor.</p>
<a href="${link}">Open Action Editor</a>
<p>You can close this tab afterwards.</p>
</main>
</body>
</html>`;
}
