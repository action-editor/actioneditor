/**
 * lib/mcp/verify-media-link.ts — confirm a media link over the network.
 *
 * classifyMediaLink (classify-media-link.ts) decides what a link is without
 * the network; verifyMediaLink then probes it (probeMediaUrl: a HEAD, or a
 * ranged GET where HEAD is refused) and judges the content type it reports.
 *
 * The link is a user's, so every request of the probe goes through
 * requestPublicUrl (lib/rss/public-url.ts): the link and each address it
 * redirects to must resolve to public addresses only, nothing is sent to one
 * that does not, and each request goes to the address that was checked. That
 * makes this module server only (node:dns, node:http), which is why it is not
 * part of classify-media-link.ts: the browser loads that one.
 */

import {
	type PublicRequestDeps,
	PublicUrlRefused,
	type RefusedBecause,
	requestPublicUrl,
} from "@/lib/rss/public-url";
import {
	classifyMediaLink,
	contentTypeVerdict,
	isPageContentType,
	type MediaKind,
	type MediaLinkClassification,
	type MediaProbe,
	mediaLinkRejection,
	probeMediaUrl,
	UPLOAD_LINK_GUIDANCE,
} from "./classify-media-link";

/** Redirects a probe follows: fetch's own limit for `redirect: "follow"`. */
const MAX_REDIRECTS = 20;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** What a refused address says inside "The URL could not be reached (…)". */
const REFUSED: Record<RefusedBecause, string> = {
	invalid: "it redirects to an address that is not a valid URL",
	"not-http": "it redirects to an address that is not http(s)",
	credentials: "the address carries a user name or password",
	private: "the address is not a public internet address",
	unresolved: "the host name does not resolve",
};

/**
 * The fetch probeMediaUrl is given: each request through requestPublicUrl,
 * and redirects followed here as `redirect: "follow"` would (HEAD stays HEAD,
 * GET stays GET, headers kept, at most 20), each new address checked before it
 * is asked. Once an address is refused, every later request of the same probe
 * is refused with it and asks nothing, so the ranged GET after a refused HEAD
 * makes no request and no second lookup. A host name that did not resolve is
 * not held against the GET: it is looked up again, as fetch would.
 */
function publicProbeFetch(net: PublicRequestDeps | undefined): typeof fetch {
	let refused: Error | null = null;
	return (async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
		if (refused) throw refused;
		const method = init?.method === "HEAD" ? "HEAD" : "GET";
		const headers = Object.fromEntries(new Headers(init?.headers));
		const signal = init?.signal ?? undefined;
		let current = String(input);
		for (let hop = 0; ; hop++) {
			let res: Response;
			try {
				res = await requestPublicUrl(current, { method, headers, signal }, net);
			} catch (err) {
				if (err instanceof PublicUrlRefused) {
					const refusal = new Error(REFUSED[err.because]);
					if (err.because !== "unresolved") refused = refusal;
					throw refusal;
				}
				throw err;
			}
			const location = REDIRECT_STATUSES.has(res.status) ? res.headers.get("location") : null;
			if (!location) return res;
			await res.body?.cancel().catch(() => {});
			if (hop >= MAX_REDIRECTS) {
				throw new TypeError("fetch failed", { cause: new Error("redirect count exceeded") });
			}
			try {
				current = new URL(location, current).href;
			} catch (err) {
				// fetch fails the same way on a Location it cannot read.
				throw new TypeError("fetch failed", { cause: err });
			}
		}
	}) as typeof fetch;
}

/**
 * Drive's download endpoint answers larger files with an HTML virus-scan
 * interstitial instead of bytes. Normalizing a share link and then trusting it
 * would quietly reintroduce exactly the HTML-as-video bug this module exists to
 * prevent, so the Drive case gets its own wording.
 */
function htmlRejectionFor(
	c: MediaLinkClassification,
	verdictReason: string,
): string {
	if (c.source === "google-drive") {
		return mediaLinkRejection({
			...c,
			ingestible: false,
			reason:
				"Google Drive returned its download warning page instead of the file — that happens when the file is large, or is not shared as 'Anyone with the link'.",
			guidance: `Set the file's sharing to "Anyone with the link", or ${UPLOAD_LINK_GUIDANCE.toLowerCase()}`,
		});
	}
	return mediaLinkRejection({
		...c,
		ingestible: false,
		reason: verdictReason,
		guidance: `If this is a share or player page rather than the file itself, open it and copy the direct media URL — or ${UPLOAD_LINK_GUIDANCE.toLowerCase()}`,
	});
}

export interface VerifiedMediaLink {
	classification: MediaLinkClassification;
	probe: MediaProbe;
	/** The URL to store and fetch from here on. */
	url: string;
	contentType: string | null;
	sizeBytes: number | null;
	/** Media kind confirmed by the content type, when it reported one. */
	mediaType?: MediaKind;
}

/**
 * Classify, then confirm over the network. Throws with the reason and the next
 * action on any rejection; the caller decides what error type that becomes. A
 * link that is not a public address, or that redirects to one that is not, is
 * rejected as unreachable, and nothing is sent to that address.
 */
export async function verifyMediaLink(
	rawUrl: string,
	opts: {
		expected?: MediaKind;
		timeoutMs?: number;
		/** Stand-ins for the resolver and the socket. Tests only. */
		net?: PublicRequestDeps;
	} = {},
): Promise<VerifiedMediaLink> {
	const classification = classifyMediaLink(rawUrl);
	if (!classification.ingestible) {
		throw new Error(mediaLinkRejection(classification));
	}
	if (classification.source === "inline") {
		return {
			classification,
			probe: {
				ok: true,
				status: 200,
				contentType: null,
				sizeBytes: null,
				finalUrl: classification.fetchUrl,
				method: "HEAD",
			},
			url: classification.fetchUrl,
			contentType: null,
			sizeBytes: null,
		};
	}

	const probe = await probeMediaUrl(classification.fetchUrl, {
		timeoutMs: opts.timeoutMs,
		fetchImpl: publicProbeFetch(opts.net),
	});

	if (!probe.ok) {
		const detail = probe.error
			? `could not be reached (${probe.error})`
			: `answered ${probe.status}`;
		throw new Error(
			mediaLinkRejection({
				...classification,
				ingestible: false,
				reason: `The URL ${detail}, so the file cannot be fetched. It has to be publicly reachable — anything behind a login or an allow-list will fail here and again at render time.`,
				guidance: UPLOAD_LINK_GUIDANCE,
			}),
		);
	}

	const verdict = contentTypeVerdict(probe.contentType, opts.expected);
	if (!verdict.ok) {
		throw new Error(
			isPageContentType(probe.contentType)
				? htmlRejectionFor(classification, verdict.reason)
				: mediaLinkRejection({
						...classification,
						ingestible: false,
						reason: verdict.reason,
						guidance: UPLOAD_LINK_GUIDANCE,
					}),
		);
	}

	return {
		classification,
		probe,
		// The normalized URL, not `probe.finalUrl`: a redirect target is often a
		// short-lived signed URL (Drive hands out one per request), so storing it
		// would work now and 404 later.
		url: classification.fetchUrl,
		contentType: probe.contentType,
		sizeBytes: probe.sizeBytes,
		mediaType: verdict.mediaType ?? classification.mediaType,
	};
}
