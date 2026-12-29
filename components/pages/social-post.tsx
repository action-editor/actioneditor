"use client";

/**
 * A social post in its network's own frame (lib/pages/social-embeds.ts): as
 * tall as the network says the post is. A plain link to the post stands in its
 * place in the server's HTML, while a Bluesky account is looked up, and for
 * good when the account or post is not found or its frame is blocked.
 *
 * The frame is added only once this page listens: a post at the top of the
 * page can say its height before React is ready, and says it once.
 */

import { useEffect, useRef, useState } from "react";
import { EMBED_ALLOW, EMBED_SANDBOX } from "@/lib/pages/embeds";
import { blueskySrc, embedHeight, embedMissing, SILENT_AFTER_MS, type SocialEmbed, SPEAKING_EMBEDS } from "@/lib/pages/social-embeds";

/** Mastodon answers with its frame's height when that is taller than the post: once it answers, ask again with the frame this short. */
const ASKING_HEIGHT = 80;
const ANSWER_WAIT_MS = 2000;

const BLUESKY_LOOKUP = "https://public.api.bsky.app/xrpc/com.atproto.identity.resolveHandle?handle=";

/** Mastodon says its height only when asked. */
function askHeight(frame: HTMLIFrameElement | null, origin: string) {
	frame?.contentWindow?.postMessage({ type: "setHeight", id: 1 }, origin);
}

export function SocialPost({ embed, title }: { embed: SocialEmbed; title: string }) {
	const frame = useRef<HTMLIFrameElement>(null);
	const [found, setFound] = useState<{ link: string; src: string } | null>(null);
	const [told, setTold] = useState<{ src: string; height: number } | null>(null);
	const [listening, setListening] = useState(false);
	const measured = useRef("");
	/** The address whose frame has said anything at all. */
	const spoke = useRef("");
	const silence = useRef<ReturnType<typeof setTimeout>>(undefined);
	const [missing, setMissing] = useState("");
	const { provider, blueskyHandle, link } = embed;
	const src = embed.src || (found?.link === link ? found.src : "");

	useEffect(() => {
		if (!blueskyHandle) return;
		const stop = new AbortController();
		fetch(BLUESKY_LOOKUP + encodeURIComponent(blueskyHandle), { signal: stop.signal })
			.then((r) => (r.ok ? r.json() : null))
			.then((body: { did?: unknown } | null) => {
				const address = typeof body?.did === "string" ? blueskySrc(body.did, link) : null;
				if (address) setFound({ link, src: address });
				else setMissing(link);
			})
			.catch(() => {
				if (!stop.signal.aborted) setMissing(link);
			});
		return () => stop.abort();
	}, [blueskyHandle, link]);

	useEffect(() => {
		if (!src) return;
		const origin = new URL(src).origin;
		const timers: ReturnType<typeof setTimeout>[] = [];
		const onMessage = (e: MessageEvent) => {
			if (e.origin !== origin || !frame.current || e.source !== frame.current.contentWindow) return;
			spoke.current = src;
			if (embedMissing(provider, e.data)) return setMissing(link);
			const height = embedHeight(provider, e.data);
			if (!height) return;
			if (provider === "mastodon" && measured.current !== src) {
				measured.current = src;
				setTold({ src, height: ASKING_HEIGHT });
				// After the frame has been drawn at that height; with no answer, its usual height again.
				timers.push(setTimeout(() => askHeight(frame.current, origin), 100));
				timers.push(setTimeout(() => setTold((t) => (t?.src === src && t.height === ASKING_HEIGHT ? null : t)), ANSWER_WAIT_MS));
				return;
			}
			setTold({ src, height });
		};
		window.addEventListener("message", onMessage);
		setListening(true);
		return () => {
			window.removeEventListener("message", onMessage);
			for (const t of timers) clearTimeout(t);
			clearTimeout(silence.current);
		};
	}, [src, provider, link]);

	const onLoad = (e: { currentTarget: HTMLIFrameElement }) => {
		if (provider === "mastodon") askHeight(e.currentTarget, new URL(src).origin);
		if (!SPEAKING_EMBEDS.has(provider)) return;
		clearTimeout(silence.current);
		silence.current = setTimeout(() => spoke.current !== src && setMissing(link), SILENT_AFTER_MS);
	};

	const toPost = (
		<a href={link} target="_blank" rel="noopener noreferrer">
			{title}
		</a>
	);
	if (missing === link) return <p className="ael-post-link">{toPost}</p>;

	const height = embed.height === undefined ? undefined : told?.src === src ? told.height : embed.height;
	return (
		<div
			className={`ael-frame ael-post${height === undefined ? "" : " ael-frame-fixed"}`}
			style={{ maxWidth: embed.maxWidth, ...(height === undefined ? { aspectRatio: String(embed.aspect) } : { height }) }}
		>
			{src && listening ? (
				// biome-ignore lint/a11y/noNoninteractiveElementInteractions: onLoad is not an interaction; the frame is asked its height, or listened for
				<iframe
					ref={frame}
					src={src}
					title={title}
					loading="lazy"
					sandbox={EMBED_SANDBOX}
					allow={EMBED_ALLOW}
					allowFullScreen
					referrerPolicy="strict-origin-when-cross-origin"
					onLoad={onLoad}
				/>
			) : (
				<p className="ael-post-link">{toPost}</p>
			)}
		</div>
	);
}
