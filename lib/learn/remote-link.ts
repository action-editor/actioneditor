/**
 * /api/ae/@<host>/link — a member's account link with one allowed remote
 * source (`remote:<host>`, ./sources.ts), and paying for one of that
 * remote's products. Server only. Called by the proxy,
 * app/api/ae/[...path]/route.ts, which has already matched the host against
 * the owner's `learnRemotes` list: this file never picks a site.
 *
 * - GET …/link → { on, linked, remote }; DELETE …/link unlinks.
 * - GET …/link/start[?product=access_<id>], in a popup: sends the member to
 *   that site to sign in and consent (scope `learn`, PKCE). With `product`,
 *   the popup goes on to that site's `/unlock?product=…` once linked (at once
 *   when the member is linked already).
 * - GET …/link/callback keeps the tokens, then goes on to pay for the
 *   product the popup was opened for, or says it is linked and closes.
 *
 * The same steps as Action Editor's own (app/api/ae/link), with the PKCE
 * cookie kept under this remote's path. The product is carried in that
 * signed cookie, which also names the remote, so a link started with one
 * remote never pays on another. What was bought is held by the member's
 * account on the remote and read through their link (`learnFetch`): the
 * page reads the lock again when the popup closes.
 *
 * What the remote must answer is in docs/developers/training-and-community.md
 * ("What a remote site must answer").
 */

import { getSessionUserForRequest } from "@/lib/auth/session";
import type { AppRequest } from "@/src/web/http";
import { finishLink, isLinked, LINK_COOKIE, remoteUnlockUrl, startLink, unlink } from "./link";
import { learnPopupPage } from "./page";
import { unlockProductParam } from "./types";

const NO_STORE = { "Cache-Control": "private, no-store" };

/** The allowed remote a link request is for, as the proxy matched it. */
export interface RemoteLinkTarget {
	/** False when the host is not an allowed remote: nothing is sent anywhere. */
	on: boolean;
	/** Its origin (`https://host`); empty when not allowed. */
	remote: string;
	/** What it is called in a message. */
	name: string;
	/** Its source id, for the log. */
	id: string;
	/** The path after `link`: "", "start" or "callback". */
	step: string;
}

/** What the steps call. Tests put their own in place. */
export interface RemoteLinkDeps {
	userId: (request: AppRequest) => Promise<string | null>;
	isLinked: typeof isLinked;
	startLink: typeof startLink;
	finishLink: typeof finishLink;
	unlink: typeof unlink;
	unlockUrl: (product: string, remote: string) => string;
}

const REAL: RemoteLinkDeps = {
	userId: async (request) => {
		const session = await getSessionUserForRequest(request).catch(() => null);
		return session?.ok ? session.internalUserId : null;
	},
	isLinked,
	startLink,
	finishLink,
	unlink,
	unlockUrl: remoteUnlockUrl,
};

function toUnlock(deps: RemoteLinkDeps, target: RemoteLinkTarget, product: string): Response {
	let url: string;
	try {
		url = deps.unlockUrl(product, target.remote);
	} catch (e) {
		console.error("[learn] unlock", target.id, e);
		return learnPopupPage("Not available", `${target.name} is not a site this one sells from.`, { status: 404 });
	}
	return new Response(null, { status: 302, headers: { Location: url, "Cache-Control": "no-store" } });
}

export async function handleRemoteLink(request: AppRequest, origin: string, target: RemoteLinkTarget, deps: RemoteLinkDeps = REAL): Promise<Response> {
	const { step } = target;
	const base = `/api/ae/@${target.on ? new URL(target.remote).hostname : ""}/link`;
	const userId = await deps.userId(request);

	if (step === "" && request.method === "GET") {
		const linked = target.on ? await deps.isLinked(userId, target.remote) : false;
		return Response.json({ on: target.on, linked, remote: target.on ? target.remote : null }, { headers: NO_STORE });
	}
	if (!target.on) return Response.json({ error: "This site does not show that site's training." }, { status: 404, headers: NO_STORE });
	if (step === "" && request.method === "DELETE") {
		if (request.headers.get("origin") !== origin) {
			return Response.json({ error: "This request did not come from this site." }, { status: 403, headers: NO_STORE });
		}
		if (!userId) return Response.json({ error: "Sign in first." }, { status: 401, headers: NO_STORE });
		await deps.unlink(userId, target.remote);
		return Response.json({ ok: true, linked: false }, { headers: NO_STORE });
	}
	if (request.method !== "GET") return Response.json({ error: "Not found." }, { status: 404, headers: NO_STORE });

	if (step === "start") {
		// Only an access product id goes on; anything else links with no product.
		const product = unlockProductParam(request.nextUrl.searchParams.get("product"));
		if (!userId) {
			const here = `${base}/start${product ? `?product=${encodeURIComponent(product)}` : ""}`;
			return Response.redirect(`${origin}/login?next=${encodeURIComponent(here)}`, 302);
		}
		if (await deps.isLinked(userId, target.remote)) {
			if (product) return toUnlock(deps, target, product);
			return learnPopupPage("Already linked", `Your ${target.name} account is already linked to this site.`, { close: true });
		}
		try {
			const { url, cookie } = await deps.startLink(userId, origin, product, target.remote);
			return new Response(null, {
				status: 302,
				headers: {
					Location: url,
					"Cache-Control": "no-store",
					"Set-Cookie": `${LINK_COOKIE}=${cookie}; Path=${base}; Max-Age=900; HttpOnly; Secure; SameSite=Lax`,
				},
			});
		} catch (e) {
			console.error("[learn] start", target.id, e);
			return learnPopupPage(`${target.name} could not be reached`, "Try again in a minute.", { status: 502 });
		}
	}
	if (step === "callback") {
		if (!userId) return learnPopupPage("Signed out", "Sign in to this site again, then link your account.", { status: 401 });
		let result: Awaited<ReturnType<typeof finishLink>>;
		try {
			result = await deps.finishLink(userId, request.cookies.get(LINK_COOKIE)?.value, request.nextUrl.searchParams, target.remote);
		} catch (e) {
			console.error("[learn] callback", target.id, e);
			result = { ok: false, message: `${target.name} could not be reached. Try again in a minute.` };
		}
		// The product comes from the signed cookie this site set at `start`, never from the remote's answer.
		const product = result.ok ? unlockProductParam(result.product) : null;
		const page = result.ok
			? product
				? toUnlock(deps, target, product)
				: learnPopupPage("Linked", `Your ${target.name} account is linked. Its training and community open here now.`, { close: true })
			: learnPopupPage("Not linked", result.message, { status: 400 });
		const headers = new Headers(page.headers);
		headers.append("Set-Cookie", `${LINK_COOKIE}=; Path=${base}; Max-Age=0; HttpOnly; Secure; SameSite=Lax`);
		headers.set("Cache-Control", "no-store");
		return new Response(page.body, { status: page.status, headers });
	}
	return Response.json({ error: "Not found." }, { status: 404, headers: NO_STORE });
}
