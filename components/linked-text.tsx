"use client";

import { Fragment } from "react";
import { linkParts } from "@/lib/text/link-parts";

/**
 * Plain text with its web addresses shown as links that open in a new tab.
 * Links are marked sponsored: the ones in posting messages are affiliate links.
 */
export function LinkedText({ text }: { text: string }) {
	return (
		<>
			{linkParts(text).map((part, i) =>
				part.kind === "link" ? (
					<a key={i} href={part.href} target="_blank" rel="sponsored noopener noreferrer" className="underline break-all">
						{part.href}
					</a>
				) : (
					<Fragment key={i}>{part.text}</Fragment>
				),
			)}
		</>
	);
}
