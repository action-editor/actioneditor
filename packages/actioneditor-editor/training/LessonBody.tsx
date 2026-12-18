"use client";

/**
 * A lesson's text, drawn from lib/training/markdown.ts blocks as React
 * elements: no HTML from the lesson ever reaches the page.
 */

import React, { useMemo } from "react";
import { type Block, embedSrc, type Inline, parseLessonMarkdown } from "@/lib/training/markdown";

function InlineNodes({ nodes }: { nodes: Inline[] }) {
	return (
		<>
			{nodes.map((n, i) => {
				const key = i;
				switch (n.t) {
					case "text":
						return <React.Fragment key={key}>{n.v}</React.Fragment>;
					case "strong":
						return (
							<strong key={key} className="font-semibold text-text-primary">
								<InlineNodes nodes={n.c} />
							</strong>
						);
					case "em":
						return (
							<em key={key}>
								<InlineNodes nodes={n.c} />
							</em>
						);
					case "code":
						return (
							<code key={key} className="rounded bg-background-tertiary px-1 py-0.5 font-mono text-[0.9em]">
								{n.v}
							</code>
						);
					case "link": {
						const external = /^https?:|^mailto:/.test(n.href);
						return (
							<a
								key={key}
								href={n.href}
								className="text-primary underline underline-offset-2 hover:opacity-80"
								{...(external ? { target: "_blank", rel: "noopener noreferrer nofollow" } : {})}
							>
								<InlineNodes nodes={n.c} />
							</a>
						);
					}
				}
			})}
		</>
	);
}

function BlockNode({ block, title }: { block: Block; title: string }) {
	switch (block.t) {
		case "heading": {
			const cls =
				block.level === 1
					? "text-5 font-bold text-text-primary mt-6"
					: block.level === 2
						? "text-4 font-semibold text-text-primary mt-5"
						: "text-3 font-semibold text-text-primary mt-4";
			// The lesson's own title is the page's h1: its headings start one level down.
			const Tag = (`h${Math.min(block.level + 1, 4)}` as "h2" | "h3" | "h4");
			return (
				<Tag className={cls}>
					<InlineNodes nodes={block.c} />
				</Tag>
			);
		}
		case "p":
			return (
				<p>
					<InlineNodes nodes={block.c} />
				</p>
			);
		case "list": {
			const Tag = block.ordered ? "ol" : "ul";
			return (
				<Tag className={`${block.ordered ? "list-decimal" : "list-disc"} flex flex-col gap-1 pl-6`}>
					{block.items.map((item, i) => (
						<li key={i}>
							<InlineNodes nodes={item} />
						</li>
					))}
				</Tag>
			);
		}
		case "quote":
			return (
				<blockquote className="border-l-2 border-primary/50 pl-4 text-text-secondary italic">
					<InlineNodes nodes={block.c} />
				</blockquote>
			);
		case "code":
			return (
				<pre className="overflow-x-auto rounded-lg bg-background-tertiary p-3 font-mono text-2">
					<code>{block.v}</code>
				</pre>
			);
		case "rule":
			return <hr className="border-border" />;
		case "image":
			return (
				// biome-ignore lint/performance/noImgElement: a lesson's image can be on any host
				<img src={block.src} alt={block.alt} loading="lazy" className="max-w-full rounded-lg border border-border" />
			);
		case "embed":
			if (block.embed.kind === "file") {
				return (
					// biome-ignore lint/a11y/useMediaCaption: the lesson's author supplies the video
					<video src={block.embed.url} controls preload="metadata" className="w-full rounded-lg bg-black" />
				);
			}
			return (
				<div className="aspect-video w-full overflow-hidden rounded-lg bg-black">
					<iframe
						src={embedSrc(block.embed)}
						title={title}
						className="h-full w-full"
						allow="autoplay; encrypted-media; picture-in-picture; fullscreen"
						allowFullScreen
						referrerPolicy="strict-origin-when-cross-origin"
						sandbox="allow-scripts allow-same-origin allow-presentation allow-popups"
					/>
				</div>
			);
	}
}

export function LessonBody({ markdown, title }: { markdown: string; title: string }) {
	const blocks = useMemo(() => parseLessonMarkdown(markdown), [markdown]);
	return (
		<div className="flex flex-col gap-3 text-3 leading-relaxed text-text-secondary">
			{blocks.map((b, i) => (
				<BlockNode key={i} block={b} title={title} />
			))}
		</div>
	);
}
