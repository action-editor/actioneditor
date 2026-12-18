/**
 * Own-account linking from the editor a WordPress site opened: the ONE place
 * that knows the shape of POST /api/hosts/link/start and how the confirm
 * page is reached. When those change, adjust this file only; the UI calls
 * `startAccountLink`, then `open()`, nothing else.
 *
 * Written against app/api/hosts/link/start/route.ts as of 2026-11-17:
 *   1. JSON, same origin: { token } (the site's link token) →
 *      200 { code, codeExpiresAt, action, site: { id, url, name }, hostUser: { id, role, name } }
 *      errors { error, message } (400 malformed | invalid_request | visitor_cannot_link,
 *      401 token problems, 403 linking_disabled | forbidden_origin).
 *      `code` is single use and good for 60 s; no cookie is set.
 *   2. An HTML form, method POST, action `action`, one field `code`, into a
 *      NEW TOP-LEVEL window (never a frame; a framed or fetched post gets 400).
 *      It answers 303 to /host/link and sets the browser-binding cookie there.
 * Popups: the click opens `window.open("", name)` before any await
 * ({@link openLinkWindow}); `open(name)` then targets that window. When the
 * browser refused it, `open(null)` from a fresh click posts to target="_blank".
 */

import { wpCloudFetch } from "./cloud-session";

export type AccountLinkStart =
	| {
			ok: true;
			/** epoch ms; after it the code is refused and the person starts again. */
			expiresAt: number;
			/** Post the code to the confirm flow, into the named window (or a new one). */
			open(windowName: string | null): void;
	  }
	| { ok: false; error: string; message: string };

/**
 * Open the empty window the confirm page will load into. Call it synchronously
 * in the click handler. Null when the browser blocked it.
 */
export function openLinkWindow(): string | null {
	const name = `ae-wp-link-${Date.now().toString(36)}`;
	return window.open("", name) ? name : null;
}

export async function startAccountLink(linkToken: string): Promise<AccountLinkStart> {
	let res: Response;
	try {
		res = await wpCloudFetch("/api/hosts/link/start", {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ token: linkToken }),
		});
	} catch {
		return { ok: false, error: "network", message: "Could not reach Action Editor. Try again." };
	}
	const body = (await res.json().catch(() => null)) as {
		code?: unknown;
		codeExpiresAt?: unknown;
		action?: unknown;
		error?: unknown;
		message?: unknown;
	} | null;
	if (!res.ok || typeof body?.code !== "string" || typeof body.action !== "string") {
		const error = typeof body?.error === "string" ? body.error : `http_${res.status}`;
		const message =
			error === "linking_disabled"
				? "This site does not allow linking your own account."
				: typeof body?.message === "string"
					? body.message
					: "Could not start linking. Try again.";
		return { ok: false, error, message };
	}
	const action = new URL(body.action, window.location.origin);
	// Only ever our own start route.
	if (action.origin !== window.location.origin || action.pathname !== "/api/hosts/link/start") {
		return { ok: false, error: "bad_action", message: "Could not start linking. Try again." };
	}
	const code = body.code;
	return {
		ok: true,
		expiresAt: typeof body.codeExpiresAt === "number" ? body.codeExpiresAt : Date.now() + 60_000,
		open(windowName) {
			const form = document.createElement("form");
			form.method = "post";
			form.action = action.href;
			form.target = windowName ?? "_blank";
			form.style.display = "none";
			const field = document.createElement("input");
			field.type = "hidden";
			field.name = "code";
			field.value = code;
			form.appendChild(field);
			document.body.appendChild(form);
			form.submit();
			form.remove();
		},
	};
}
