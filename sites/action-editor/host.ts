/**
 * The site's host rules: which requests are the site, what its front door opens, and where a
 * login may hand back to. The site's own values are in ./site.ts.
 */
import { publicSite } from "@/lib/site/public-site";
import { siteSettings } from "@/lib/site/settings";
import { site } from "./site";

function normalizeHost(host: string): string {
	return host
		.replace(/:\d+$/, "")
		.trim()
		.toLowerCase()
		.replace(/\.$/, "");
}

/**
 * The only hosts that are the site, where the install's settings name its address
 * (`PUBLIC_APP_URL`, `PUBLIC_SITE_URL`): those and the owner's (/admin → Site → Address), each with
 * and without `www.`. Null when those settings name none: the site is itself on every host it is
 * reached on, whatever address the owner entered for its links. A page has the answer from the
 * server (lib/site/public-site.ts), whose settings may be newer than the build.
 */
export function siteOwnHosts(): string[] | null {
	if (typeof window !== "undefined") return publicSite().hosts;
	const set = [process.env.PUBLIC_APP_URL, process.env.PUBLIC_SITE_URL].filter((value) => value?.trim());
	if (!set.length) return null;
	const hosts = new Set<string>();
	for (const raw of [...set, siteSettings().address]) {
		const value = raw?.trim();
		if (!value) continue;
		try {
			const host = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(value) ? value : `https://${value}`).hostname.toLowerCase();
			hosts.add(host);
			hosts.add(host.startsWith("www.") ? host.slice(4) : `www.${host}`);
		} catch {}
	}
	return hosts.size ? [...hosts] : null;
}

/** Whether a host is the site itself: one of {@link siteOwnHosts}, or any where those are not limited. */
export function isActionEditorHost(host: string): boolean {
	const normalized = normalizeHost(host);
	if (!normalized) return false;
	const own = siteOwnHosts();
	return !own || own.includes(normalized);
}

/**
 * Real Action Editor hosts, the desktop app's bundled copy, plus
 * `?site=action-editor` outside production so the login page can be opened on
 * localhost.
 */
export function isActionEditorSurface(
	host: string,
	siteParam?: string | null,
	env: string | undefined = process.env.NODE_ENV,
): boolean {
	if (isActionEditorHost(host)) return true;
	// The desktop app's bundled copy serves the editor from 127.0.0.1.
	if (process.env.PUBLIC_DESKTOP === "1") return true;
	// A build hosted on a domain we do not choose (HighLevel AI Studio's
	// preview and publish addresses): every host is the editor. The AI Studio
	// export writes this into its build (scripts/tanstack/ai-studio-export.mjs).
	if (process.env.ACTION_EDITOR_ANY_HOST === "1") return true;
	if (env === "production") return false;
	// Outside production a loopback host (`pnpm dev`) is the editor too, so
	// localhost's `/` → `/guest` opens it without `?site=`.
	return isLoopbackHost(host) || siteParam === site.devOverride;
}

/** localhost, *.localhost, 127.x.x.x and [::1], with or without a port. */
export function isLoopbackHost(host: string): boolean {
	const raw = host.trim().toLowerCase();
	const bracketed = /^\[([^\]]+)\](?::\d+)?$/.exec(raw);
	const name = bracketed ? bracketed[1] : raw.replace(/:\d+$/, "").replace(/\.$/, "");
	return name === "localhost" || name.endsWith(".localhost") || /^127(\.\d{1,3}){3}$/.test(name) || name === "::1";
}

/**
 * The guest editor: the site's front door opens the live editor with nobody signed
 * in (plan: guest mode). `PUBLIC_GUEST_EDITOR=0` turns it off and sends
 * the front door back to the sign-up card.
 */
export function guestEditorEnabled(): boolean {
	// The build's switch, then the site operator's (lib/site/settings.ts).
	return process.env.PUBLIC_GUEST_EDITOR !== "0" && siteSettings().guests;
}

/** What `/` opens on the site: the guest editor, or the sign-up card with guest mode off. */
export function frontDoorPath(): "/guest" | "/login" {
	return guestEditorEnabled() ? "/guest" : "/login";
}

/**
 * "Connect an AI agent" in the guest editor: an AI client on the person's own
 * computer drives the open tab through a local program, never through our
 * servers (lib/agent-bridge). Off unless `PUBLIC_AGENT_BRIDGE=1`. Not in
 * the desktop app, which is its own bridge.
 */
export function agentBridgeEnabled(): boolean {
	return process.env.PUBLIC_AGENT_BRIDGE === "1" && process.env.PUBLIC_DESKTOP !== "1";
}

/** Public origin that may receive an Action Editor login handoff. */
export function actionEditorReturnOrigin(
	origin: string,
	env: string | undefined = process.env.NODE_ENV,
): string | null {
	let url: URL;
	try {
		url = new URL(origin);
	} catch {
		return null;
	}
	if (url.protocol !== "https:" && url.protocol !== "http:") return null;
	// Only an address the site was given: with none set, no outside origin is trusted.
	if (siteOwnHosts()?.includes(normalizeHost(url.host))) {
		return url.protocol === "https:" ? url.origin : null;
	}
	if (
		env !== "production" &&
		(url.hostname === "localhost" || url.hostname === "127.0.0.1")
	) {
		return url.origin;
	}
	return null;
}
