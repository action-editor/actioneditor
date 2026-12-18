"use client";

/**
 * A picture or video field of a page: its address, and where the site's files
 * can be chosen (/admin → Pages, SiteFilesContext) a small picture of it,
 * "Choose file", and a file dropped or pasted on the field. Without the
 * context (members' and visitors' pages) it is the address alone.
 */

import { createContext, useContext, useState } from "react";
import { safeImageSrc } from "@/lib/pages/fields";
import { type SiteFileAccept, type SiteFileType, siteFileType } from "@/lib/pages/site-file-types";

export interface ChosenFile {
	/** A name to show for it, from its filename. */
	name: string;
	url: string;
	type: SiteFileType;
}

/**
 * Opens the picker; `onChoose` is called once with one to `max` files, or never.
 * `files`: ones to upload at once (dropped or pasted on a field).
 */
export type ChooseFiles = (ask: { accept: SiteFileAccept; max: number; files?: File[] }, onChoose: (files: ChosenFile[]) => void) => void;

export const SiteFilesContext = createContext<ChooseFiles | null>(null);

const CHOOSE =
	"shrink-0 rounded-md border border-gray-a5 px-3 py-1.5 text-2 text-gray-12 hover:bg-gray-a3 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-9";

export function FileField({
	id,
	className,
	label,
	accept,
	value,
	onChange,
}: {
	id: string;
	/** The text box's. */
	className: string;
	label: string;
	accept: SiteFileAccept;
	value: string;
	onChange: (value: string) => void;
}) {
	const choose = useContext(SiteFilesContext);
	const [over, setOver] = useState(false);
	const input = (
		<input
			id={id}
			className={className}
			inputMode="url"
			value={value}
			onChange={(e) => onChange(e.target.value)}
			onPaste={(e) => {
				if (!choose || e.clipboardData.files.length === 0) return;
				e.preventDefault();
				open([...e.clipboardData.files]);
			}}
		/>
	);
	if (!choose) return input;

	function open(files?: File[]) {
		choose?.({ accept, max: 1, files: files?.slice(0, 1) }, ([file]) => file && onChange(file.url));
	}

	return (
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions: dropping a file is an extra way; the button does the same
		// biome-ignore lint/a11y/noStaticElementInteractions: as above
		<div
			className={`flex items-center gap-2 rounded-md ${over ? "outline outline-2 outline-accent-9" : ""}`}
			onDragOver={(e) => {
				if (!e.dataTransfer.types.includes("Files")) return;
				e.preventDefault();
				setOver(true);
			}}
			onDragLeave={() => setOver(false)}
			onDrop={(e) => {
				setOver(false);
				if (e.dataTransfer.files.length === 0) return;
				e.preventDefault();
				open([...e.dataTransfer.files]);
			}}
		>
			<Thumbnail key={value} url={value} />
			<div className="min-w-0 flex-1">{input}</div>
			<button type="button" className={CHOOSE} aria-label={`Choose file: ${label}`} onClick={() => open()}>
				Choose file
			</button>
		</div>
	);
}

function Thumbnail({ url }: { url: string }) {
	const [broken, setBroken] = useState(false);
	const type = siteFileType(url);
	if (!url || broken || !safeImageSrc(url)) return null;
	const look = "h-9 w-12 shrink-0 rounded border border-gray-a4 bg-gray-a3 object-contain";
	// An address without an ending may be a picture too: it is tried, and left out when it isn't one.
	return type === "video" ? (
		<video className={look} src={url} muted preload="metadata" tabIndex={-1} onError={() => setBroken(true)} />
	) : (
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions: not a user's action: a picture that can't be read is left out
		<img className={look} src={url} alt="" onError={() => setBroken(true)} />
	);
}
