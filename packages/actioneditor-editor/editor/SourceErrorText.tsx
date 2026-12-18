import { UPGRADE_PAGE_PATH } from "@/lib/rss/tab-fetch";

/** The site's upgrade page as a message writes it out: any https address ending in the upgrade path. */
const UPGRADE_ADDRESS = new RegExp(`https?://[^\\s"'<>]+${UPGRADE_PAGE_PATH}(?![\\w/-])`);

/**
 * A feed's or a website's error, with our upgrade page's address shown as a
 * link. The message is plain text everywhere else it travels (a feed's saved
 * last error, an AI Director tool's answer), so the address is written out in
 * it and only turned into a link here. In the desktop app a link to another
 * site opens in the person's browser.
 */
export function SourceErrorText({ text, className }: { text: string; className?: string }) {
	const found = UPGRADE_ADDRESS.exec(text);
	if (!found) return <p className={className}>{text}</p>;
	const url = found[0];
	return (
		<p className={className}>
			{text.slice(0, found.index)}
			<a href={url} target="_blank" rel="noreferrer" className="underline text-primary">
				{url.replace(/^https?:\/\/(www\.)?/, "")}
			</a>
			{text.slice(found.index + url.length)}
		</p>
	);
}
