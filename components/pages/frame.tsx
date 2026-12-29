"use client";

import { useEffect, useRef, useState } from "react";
import { EMBED_ALLOW, EMBED_SANDBOX, type Embed, embedFor, isSocialEmbed } from "@/lib/pages/embeds";
import { embedMissing, SILENT_AFTER_MS } from "@/lib/pages/social-embeds";
import { SocialPost } from "./social-post";

/** A service's player in a frame of its own shape; it can never reach this site (EMBED_SANDBOX). */
export function Frame({ embed, title }: { embed: Embed; title: string }) {
	const fixed = embed.height !== undefined;
	return (
		<div
			className={`ael-frame${fixed ? " ael-frame-fixed" : ""}${!fixed && embed.aspect < 1 ? " ael-frame-tall" : ""}`}
			style={fixed ? { height: embed.height } : { aspectRatio: String(embed.aspect) }}
		>
			<iframe
				src={embed.src}
				title={title}
				loading="lazy"
				sandbox={EMBED_SANDBOX}
				allow={EMBED_ALLOW}
				allowFullScreen
				referrerPolicy="strict-origin-when-cross-origin"
			/>
		</div>
	);
}

/**
 * A YouTube video, or a link to it when YouTube says it cannot be shown here (removed, private, not
 * allowed on other sites) or its player is blocked. The player speaks only after it is spoken to.
 */
function YouTube({ embed, title }: { embed: Embed; title: string }) {
	const box = useRef<HTMLDivElement>(null);
	const [gone, setGone] = useState("");
	const { src } = embed;
	useEffect(() => {
		const frame = box.current?.querySelector("iframe");
		if (!frame) return;
		const { origin } = new URL(src);
		let spoke = false;
		let silence: ReturnType<typeof setTimeout> | undefined;
		const ask = () => frame.contentWindow?.postMessage(JSON.stringify({ event: "listening", id: 1, channel: "widget" }), origin);
		const onLoad = () => {
			ask();
			clearTimeout(silence);
			silence = setTimeout(() => !spoke && setGone(src), SILENT_AFTER_MS);
		};
		const onMessage = (e: MessageEvent) => {
			if (e.origin !== origin || e.source !== frame.contentWindow) return;
			spoke = true;
			if (embedMissing("youtube", e.data)) setGone(src);
		};
		window.addEventListener("message", onMessage);
		frame.addEventListener("load", onLoad);
		// The server's HTML has the frame, so it may have loaded before this page listened.
		ask();
		return () => {
			window.removeEventListener("message", onMessage);
			frame.removeEventListener("load", onLoad);
			clearTimeout(silence);
		};
	}, [src]);
	if (gone === src) {
		return (
			<p className="ael-post-link">
				<a href={`https://www.youtube.com/watch?v=${src.split("/").pop()}`} target="_blank" rel="noopener noreferrer">
					{title}
				</a>
			</p>
		);
	}
	return (
		<div ref={box}>
			<Frame embed={{ ...embed, src: `${src}?enablejsapi=1` }} title={title} />
		</div>
	);
}

/** A post or player in its own frame, from its link. */
export function Embedded({ embed, title }: { embed: NonNullable<ReturnType<typeof embedFor>>; title: string }) {
	if (isSocialEmbed(embed)) return <SocialPost embed={embed} title={title} />;
	return embed.provider === "youtube" ? <YouTube embed={embed} title={title} /> : <Frame embed={embed} title={title} />;
}
