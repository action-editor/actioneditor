/**
 * The emails around a claim (./claims.ts): the owner's notice that one came
 * in, and the buyer's answer. Pure. In English, like the app's other emails.
 */

import { STANDALONE_FONT, STANDALONE_LIGHT as L } from "@/lib/theme/standalone-page";

export interface Message {
	subject: string;
	text: string;
	html: string;
}

const escapeHtml = (v: string) =>
	v.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/** An email in plain words, with at most one link. */
export function message(subject: string, lines: string[], link: { label: string; url: string } | null): Message {
	return {
		subject,
		text: [...lines, ...(link ? [`${link.label}: ${link.url}`] : [])].join("\n\n"),
		html: [
			`<div style="font-family:${STANDALONE_FONT};font-size:16px;line-height:1.5;color:${L.text};max-width:520px;margin:0 auto;padding:24px">`,
			...lines.map((l) => `<p>${escapeHtml(l)}</p>`),
			...(link ? [`<p><a href="${escapeHtml(link.url)}">${escapeHtml(link.label)}</a></p>`] : []),
			"</div>",
		].join(""),
	};
}

export const oneLine = (v: string) => v.replace(/[\r\n]+/g, " ").slice(0, 80);

/** To the site's owners: a claim came in. At most one an hour per product, so it does not count them. Without `reviewUrl` (no address is known to be the site's) it says where to look. */
export function buildClaimNotice(opts: { productName: string; open: boolean; reviewUrl: string | null }): Message {
	const name = oneLine(opts.productName);
	return message(
		`Proof of purchase to check: ${name}`,
		[
			`Someone sent proof of purchase for ${name}.`,
			opts.open ? "They have access already. If you can't verify it, reject it and the access ends." : "They get access once you approve it.",
			...(opts.reviewUrl ? [] : ["To check it, open Admin on your site, then Access."]),
		],
		opts.reviewUrl ? { label: "Open Admin, then Access", url: opts.reviewUrl } : null,
	);
}

/** To the buyer: what the owner decided. */
export function buildClaimEmail(opts: { productName: string; approved: boolean; reason: string; url: string }): Message {
	const name = oneLine(opts.productName);
	return opts.approved
		? message(`${name} is open`, [`Your proof of purchase was accepted, and ${name} is now open on your account.`], { label: "Open it", url: opts.url })
		: message(
				`About your claim for ${name}`,
				[
					`We couldn't verify your purchase of ${name}, so it isn't open on your account.`,
					...(opts.reason ? [opts.reason] : []),
				],
				{ label: "See your claim", url: opts.url },
			);
}
