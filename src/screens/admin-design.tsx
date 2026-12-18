"use client";

/**
 * /admin → Design: the site's colours, with the
 * homepage drawn in them beside the fields before anything is saved. Saved
 * as the `design` site setting through /api/site/settings (lib/site/design.ts
 * says what each colour does). A colour left empty keeps the built-in one.
 *
 * Text that would be hard to read (under 4.5:1) is listed as a warning; the
 * owner may still save it (their call, 2026-12-17). "Back to the built-in look" keeps
 * the replaced design as `designSetAside`, which "Bring it back" restores.
 *
 * The owner's English page, like the other owner tabs.
 */

import { type CSSProperties, useCallback, useEffect, useId, useState } from "react";
import { type HomepageIdentity, type HomepageSite, homepageIdentity } from "@/lib/pages/homepage-identity";
import { NO_DETAILS, type PageDetails } from "@/lib/pages/details";
import type { PageBlock } from "@/lib/pages/types";
import {
	BUILT_IN_COLORS,
	DESIGN_COLOR_LABELS,
	DESIGN_COLORS,
	DESIGN_VARS,
	type DesignColor,
	type DesignVar,
	designColors,
	designIsEmpty,
	designProblems,
	ICON_SIZES,
	NO_DESIGN,
	normalizeHex,
	type SiteDesign,
	type SiteIcons,
} from "@/lib/site/design";
import {
	BUNDLED_FONTS,
	type BundledFontId,
	cleanFontUrl,
	cleanGoogleFamily,
	type FontChoice,
	fontLabel,
	fontStacks,
	fontsLoadCss,
	GOOGLE_WEIGHTS,
	googleFontUrl,
	MAX_FONT_FILE_BYTES,
} from "@/lib/site/design-fonts";
import { FileField } from "@/components/pages/file-field";
import { SiteLookContext } from "@/components/pages/site-look";
import { HomepagePreview } from "@/src/screens/admin-pages";
import { SiteFilesProvider, uploadSiteBlob } from "@/src/screens/admin-site-files";
import { CARD, INPUT, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

const SETTINGS = "/api/site/settings";

interface HomepageData {
	saved: PageBlock[] | null;
	seed: PageBlock[];
	details: PageDetails | null;
	site: HomepageSite;
}

function copyDesign(d: SiteDesign | null | undefined): SiteDesign {
	return {
		colors: { ...(d ?? NO_DESIGN).colors },
		fonts: { ...NO_DESIGN.fonts, ...(d?.fonts ?? {}) },
		logo: d?.logo ?? null,
		sharePicture: d?.sharePicture ?? null,
		icons: d?.icons ? { ...d.icons } : null,
	};
}

function sameDesign(a: SiteDesign, b: SiteDesign): boolean {
	return (
		DESIGN_COLORS.every((k) => (a.colors[k] ?? null) === (b.colors[k] ?? null)) &&
		JSON.stringify([a.fonts, a.logo, a.sharePicture, a.icons]) === JSON.stringify([b.fonts, b.logo, b.sharePicture, b.icons])
	);
}

/** Every public-page variable, set: the draft's colour or the built-in one, so a colour cleared in the draft shows as built-in even when the saved design sets it. */
function previewVars(design: SiteDesign): CSSProperties {
	const set = designColors(design);
	const out: Record<string, string> = {};
	for (const [key, [variable, fallback]] of Object.entries(DESIGN_VARS)) out[variable] = set[key as DesignVar] ?? fallback;
	// The built-in font where the draft has none, even when the saved design sets one.
	const fonts = fontStacks(design.fonts);
	const builtIn = "var(--font-geist-sans,ui-sans-serif)";
	out["--ae-font"] = fonts.body ?? builtIn;
	out["--ae-heading-font"] = fonts.heading ?? fonts.body ?? builtIn;
	return out as CSSProperties;
}

export function DesignSection() {
	return (
		<SiteFilesProvider>
			<DesignEditor />
		</SiteFilesProvider>
	);
}

function DesignEditor() {
	const headingId = useId();
	const [saved, setSaved] = useState<SiteDesign>(copyDesign(null));
	const [setAside, setSetAside] = useState<SiteDesign | null>(null);
	const [draft, setDraft] = useState<SiteDesign>(copyDesign(null));
	const [home, setHome] = useState<HomepageData | null>(null);
	const [loaded, setLoaded] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");

	const load = useCallback(async () => {
		setError("");
		const [settings, page] = await Promise.all([
			fetch(SETTINGS, { credentials: "same-origin" }).then(async (r) => ({ ok: r.ok, body: (await r.json().catch(() => ({}))) as Record<string, unknown> })),
			fetch("/api/pages/admin?language=en", { credentials: "same-origin" }).then(async (r) => (r.ok ? ((await r.json().catch(() => null)) as HomepageData | null) : null)),
		]);
		if (!settings.ok) {
			setError(String(settings.body.error ?? "Couldn't read the site's settings."));
			return;
		}
		const s = (settings.body.settings ?? {}) as { design?: SiteDesign | null; designSetAside?: SiteDesign | null };
		setSaved(copyDesign(s.design));
		setDraft(copyDesign(s.design));
		setSetAside(s.designSetAside && !designIsEmpty(s.designSetAside) ? copyDesign(s.designSetAside) : null);
		setHome(page);
		setLoaded(true);
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	async function put(changes: Record<string, unknown>, done: string) {
		setBusy(true);
		setError("");
		setNotice("");
		try {
			const resp = await fetch(SETTINGS, {
				method: "PUT",
				credentials: "same-origin",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(changes),
			});
			const body = (await resp.json().catch(() => ({}))) as { error?: string };
			if (!resp.ok) {
				setError(body.error ?? `HTTP ${resp.status}`);
				return;
			}
			await load();
			setNotice(done);
		} finally {
			setBusy(false);
		}
	}

	const problems = designProblems(draft);
	const dirty = !sameDesign(draft, saved);
	const empty = designIsEmpty(draft);

	function setColor(key: DesignColor, value: string | null) {
		setDraft((d) => ({ ...d, colors: { ...d.colors, [key]: value } }));
		setNotice("");
	}

	return (
		<section className="mt-6" aria-labelledby={headingId}>
			<h2 id={headingId} className="text-4 font-semibold">
				Design
			</h2>
			<p className={`mt-1 ${MUTED}`}>
				Your site's colours, fonts, logo and icon. Your pages (the homepage, your own pages and members' pages) take all of them; the app and
				the editor take the accent and brand colours and the icon. Anything left empty keeps the built-in look. Pages show a saved change on
				their next load.
			</p>
			{error && (
				<p role="alert" className="mt-3 text-2 text-red-11">
					{error}
				</p>
			)}
			{notice && <output className="mt-3 block text-2 text-green-11">{notice}</output>}
			{!loaded && !error && <p className={`mt-3 ${MUTED}`}>Loading…</p>}

			{loaded && (
				<>
					<fieldset className={`mt-4 ${CARD}`}>
						<legend className="px-1 text-3 font-medium">Colours</legend>
						<div className="grid gap-4 sm:grid-cols-2">
							{DESIGN_COLORS.map((key) => (
								<ColorField key={key} name={key} value={draft.colors[key]} onChange={(v) => setColor(key, v)} />
							))}
						</div>
					</fieldset>

					<fieldset className={`mt-4 ${CARD}`}>
						<legend className="px-1 text-3 font-medium">Fonts</legend>
						<p className={MUTED}>
							For your pages; the app keeps its own font. A font on this site is served by your site. A Google Font is loaded from Google by each
							visitor's browser, which tells Google their address.
						</p>
						<div className="mt-3 grid gap-4 sm:grid-cols-2">
							<FontField
								label="Body text"
								value={draft.fonts.body}
								onChange={(v) => {
									setDraft((d) => ({ ...d, fonts: { ...d.fonts, body: v } }));
									setNotice("");
								}}
							/>
							<FontField
								label="Headings"
								empty="Same as body text"
								value={draft.fonts.heading}
								onChange={(v) => {
									setDraft((d) => ({ ...d, fonts: { ...d.fonts, heading: v } }));
									setNotice("");
								}}
							/>
						</div>
					</fieldset>

					<fieldset className={`mt-4 ${CARD}`}>
						<legend className="px-1 text-3 font-medium">Logo, share picture and icon</legend>
						<div className="grid gap-4 sm:grid-cols-2">
							<PictureField
								label="Logo"
								help="Headers without a logo of their own show it. Empty: your site's name as text. A wide picture, at least 328 pixels across."
								value={draft.logo}
								onChange={(logo) => setDraft((d) => ({ ...d, logo }))}
							/>
							<PictureField
								label="Share picture"
								help="What link previews show for a page without a share picture of its own. 1200 × 630 pixels reads best."
								value={draft.sharePicture}
								onChange={(sharePicture) => setDraft((d) => ({ ...d, sharePicture }))}
							/>
						</div>
						<IconField value={draft.icons} onChange={(icons) => setDraft((d) => ({ ...d, icons }))} />
					</fieldset>

					{problems.length > 0 && (
						<div role="status" className="mt-3 rounded-md border border-warning-6 bg-warning-2 p-3 text-2 text-warning-11">
							<p>These may be hard for some visitors to read (4.5 to 1 or more reads well for everyone). You can still save them:</p>
							<ul className="mt-1 list-disc pl-5">
								{problems.map((p) => (
									<li key={p.message}>
										{p.message}: {p.ratio} to 1
									</li>
								))}
							</ul>
						</div>
					)}

					<div className="mt-4 flex flex-wrap items-center gap-3">
						<button
							type="button"
							className={PRIMARY}
							disabled={busy || !dirty}
							onClick={() => void put({ design: empty ? null : draft }, "Saved. Your pages show this design on their next load.")}
						>
							Save
						</button>
						{dirty && (
							<button type="button" className={SECONDARY} disabled={busy} onClick={() => setDraft(copyDesign(saved))}>
								Discard changes
							</button>
						)}
						{!designIsEmpty(saved) && (
							<button
								type="button"
								className={SECONDARY}
								disabled={busy}
								onClick={() => void put({ design: null, designSetAside: saved }, "Back to the built-in look. Your design is kept: Bring it back restores it.")}
							>
								Back to the built-in look
							</button>
						)}
						{setAside && designIsEmpty(saved) && (
							<button type="button" className={SECONDARY} disabled={busy} onClick={() => void put({ design: setAside, designSetAside: null }, "Your design is back.")}>
								Bring it back
							</button>
						)}
						{dirty && <span className={MUTED}>You have changes that are not saved.</span>}
					</div>

					<h3 className="mt-6 text-3 font-medium">Preview</h3>
					<p className={MUTED}>Your English homepage in this design, before you save.</p>
					{home ? (
						<div style={previewVars(draft)}>
							{/* biome-ignore lint/security/noDangerouslySetInnerHtml: font rules made by fontsLoadCss from checked names */}
							<style dangerouslySetInnerHTML={{ __html: fontsLoadCss(draft.fonts) }} />
							<SiteLookContext.Provider value={{ logo: draft.logo }}>
								<HomepagePreview
									blocks={home.saved ?? home.seed}
									site={home.site}
									identity={homepageIdentity(home.site, home.details ?? NO_DETAILS) as HomepageIdentity}
								/>
							</SiteLookContext.Provider>
						</div>
					) : (
						<p className={`mt-2 ${MUTED}`}>The homepage couldn't be read, so there is no preview.</p>
					)}
				</>
			)}
		</section>
	);
}

/** One colour: a picker, its hex code, and Built-in to clear it. */
function ColorField({ name, value, onChange }: { name: DesignColor; value: string | null; onChange: (v: string | null) => void }) {
	const id = useId();
	const helpId = useId();
	const { label, help } = DESIGN_COLOR_LABELS[name];
	const [text, setText] = useState(value ?? "");
	useEffect(() => setText(value ?? ""), [value]);
	const shown = value ?? BUILT_IN_COLORS[name];
	return (
		<div className="flex flex-col gap-1 text-2">
			<label htmlFor={id} className="font-medium text-gray-12">
				{label}
			</label>
			<div className="flex items-center gap-2">
				<input
					type="color"
					aria-label={`${label}: pick a colour`}
					className="h-8 w-10 shrink-0 cursor-pointer rounded border border-gray-a5 bg-transparent p-0.5"
					value={shown}
					onChange={(e) => onChange(e.target.value)}
				/>
				<input
					id={id}
					className={INPUT}
					value={text}
					placeholder={`${BUILT_IN_COLORS[name]} (built-in)`}
					aria-describedby={helpId}
					spellCheck={false}
					onChange={(e) => {
						setText(e.target.value);
						if (!e.target.value.trim()) onChange(null);
						else {
							const hex = normalizeHex(e.target.value);
							if (hex) onChange(hex);
						}
					}}
				/>
				{value && (
					<button type="button" className={`${SECONDARY} shrink-0 whitespace-nowrap`} onClick={() => onChange(null)}>
						Built-in
					</button>
				)}
			</div>
			<p id={helpId} className="text-gray-11">
				{help}
				{text.trim() && !normalizeHex(text) ? " Not a colour code yet: write it as #1a2b3c." : ""}
			</p>
		</div>
	);
}

const GOOGLE = "google";
const OWN = "file";

/** A name for an own font from its file name or address: "Brand Sans" from ".../brand-sans.woff2". */
function familyFromName(name: string): string {
	const base = decodeURIComponent(name.split(/[?#]/)[0].split("/").pop() ?? "").replace(/\.[a-z0-9]{2,6}$/i, "");
	return cleanGoogleFamily(base.replace(/[^A-Za-z0-9 ]+/g, " ")) ?? "Own font";
}

/** Whether this browser can draw with the font at `url` (it fetches the file: never our server for an address elsewhere). */
async function fontLoads(url: string): Promise<boolean> {
	try {
		await new FontFace("ae-check", `url("${url}")`).load();
		return true;
	} catch {
		return false;
	}
}

/**
 * One font: built-in, one this site serves, or a Google Font by name. A Google
 * name is checked from this browser (never our server): the first weights Google
 * answers for (GOOGLE_WEIGHTS) are kept with it.
 */
function FontField({ label, empty = "Built-in", value, onChange }: { label: string; empty?: string; value: FontChoice | null; onChange: (v: FontChoice | null) => void }) {
	const id = useId();
	const nameId = useId();
	const modeOf = (v: FontChoice | null) => (v ? (v.source === "google" ? GOOGLE : v.source === "file" ? OWN : v.id) : "");
	const fileId = useId();
	const addressId = useId();
	const [mode, setMode] = useState<string>(modeOf(value));
	const [name, setName] = useState(value?.source === "google" ? value.family : "");
	const [address, setAddress] = useState(value?.source === "file" && value.url.startsWith("https://") ? value.url : "");
	const [checking, setChecking] = useState(false);
	const [problem, setProblem] = useState("");
	useEffect(() => {
		setMode(modeOf(value));
		if (value?.source === "google") setName(value.family);
		if (value?.source === "file" && value.url.startsWith("https://")) setAddress(value.url);
	}, [value]);

	async function upload(file: File) {
		setProblem("");
		if (file.size > MAX_FONT_FILE_BYTES) {
			setProblem("The font is larger than 500 KB. Use a .woff2 file, which is the smallest.");
			return;
		}
		setChecking(true);
		try {
			const resp = await fetch(`/api/site/font?name=${encodeURIComponent(file.name)}`, { method: "POST", credentials: "same-origin", body: file });
			const body = (await resp.json().catch(() => ({}))) as { url?: string; error?: string };
			if (!resp.ok || !body.url) {
				setProblem(body.error ?? `The upload failed (HTTP ${resp.status}).`);
				return;
			}
			if (!(await fontLoads(body.url))) {
				setProblem("The file was kept, but this browser can't draw with it. Try a .woff2 version of the font.");
				return;
			}
			onChange({ source: "file", family: familyFromName(file.name), url: body.url });
		} finally {
			setChecking(false);
		}
	}

	async function useAddress() {
		setProblem("");
		const url = cleanFontUrl(address);
		if (!url || !url.startsWith("https://")) {
			setProblem("Paste the font file's full address, starting with https://.");
			return;
		}
		setChecking(true);
		try {
			if (!(await fontLoads(url))) {
				setProblem("This browser couldn't load a font from that address. Check it opens, and that its server lets other sites use it (CORS).");
				return;
			}
			onChange({ source: "file", family: familyFromName(url), url });
		} finally {
			setChecking(false);
		}
	}

	async function check() {
		const family = cleanGoogleFamily(name);
		setProblem("");
		if (!family) {
			setProblem("Write the font's name as Google Fonts shows it, such as Playfair Display.");
			return;
		}
		setChecking(true);
		try {
			for (const weights of GOOGLE_WEIGHTS) {
				const resp = await fetch(googleFontUrl(family, weights)).catch(() => null);
				if (resp?.ok) {
					onChange({ source: "google", family, weights });
					return;
				}
			}
			setProblem(`Google Fonts has no font called ${family}. Check the spelling on fonts.google.com.`);
		} finally {
			setChecking(false);
		}
	}

	return (
		<div className="flex flex-col gap-1 text-2">
			<label htmlFor={id} className="font-medium text-gray-12">
				{label}
			</label>
			<select
				id={id}
				className={INPUT}
				value={mode}
				onChange={(e) => {
					const next = e.target.value;
					setMode(next);
					setProblem("");
					if (!next) onChange(null);
					else if (next !== GOOGLE && next !== OWN) onChange({ source: "bundled", id: next as BundledFontId });
				}}
			>
				<option value="">{empty}</option>
				<optgroup label="On this site">
					{BUNDLED_FONTS.map((f) => (
						<option key={f.id} value={f.id}>
							{f.name} ({f.kind})
						</option>
					))}
				</optgroup>
				<option value={GOOGLE}>A Google Font…</option>
				<option value={OWN}>Your own font file…</option>
			</select>
			{mode === OWN && (
				<div className="mt-1 flex flex-col gap-2">
					<div className="flex items-center gap-2">
						<label htmlFor={fileId} className={`${SECONDARY} cursor-pointer whitespace-nowrap`}>
							{checking ? "Working…" : "Upload a font file"}
						</label>
						<input
							id={fileId}
							type="file"
							accept=".woff2,.woff,.ttf,.otf,font/woff2,font/woff,font/ttf,font/otf"
							className="sr-only"
							disabled={checking}
							onChange={(e) => {
								const file = e.target.files?.[0];
								e.target.value = "";
								if (file) void upload(file);
							}}
						/>
						<span className="text-gray-11">.woff2, .woff, .ttf or .otf, up to 500 KB. Your site keeps it.</span>
					</div>
					<div className="flex items-center gap-2">
						<label htmlFor={addressId} className="sr-only">
							{label}: font file address
						</label>
						<input
							id={addressId}
							className={INPUT}
							placeholder="Or paste its address: https://…/font.woff2"
							value={address}
							onChange={(e) => setAddress(e.target.value)}
							onKeyDown={(e) => {
								if (e.key === "Enter") {
									e.preventDefault();
									void useAddress();
								}
							}}
						/>
						<button type="button" className={`${SECONDARY} shrink-0 whitespace-nowrap`} disabled={checking || !address.trim()} onClick={() => void useAddress()}>
							Use it
						</button>
					</div>
					<p className="text-gray-11">Use a font only if its licence lets you put it on a website.</p>
				</div>
			)}
			{mode === GOOGLE && (
				<div className="mt-1 flex items-center gap-2">
					<label htmlFor={nameId} className="sr-only">
						{label}: Google Font name
					</label>
					<input
						id={nameId}
						className={INPUT}
						placeholder="Google Font name, such as Playfair Display"
						value={name}
						onChange={(e) => setName(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter") {
								e.preventDefault();
								void check();
							}
						}}
					/>
					<button type="button" className={`${SECONDARY} shrink-0 whitespace-nowrap`} disabled={checking || !name.trim()} onClick={() => void check()}>
						{checking ? "Checking…" : "Use it"}
					</button>
				</div>
			)}
			<p className="text-gray-11" aria-live="polite">
				{problem ? <span className="text-red-11">{problem}</span> : `Now: ${value ? fontLabel(value) : empty}.`}
			</p>
		</div>
	);
}


/** A picture from the site's files (or pasted), with Clear. */
function PictureField({ label, help, value, onChange }: { label: string; help: string; value: string | null; onChange: (v: string | null) => void }) {
	const id = useId();
	return (
		<div className="flex flex-col gap-1 text-2">
			<label htmlFor={id} className="font-medium text-gray-12">
				{label}
			</label>
			<FileField id={id} className={INPUT} label={label} accept="image" value={value ?? ""} onChange={(v) => onChange(v.trim() ? v.trim() : null)} />
			<p className="text-gray-11">{help}</p>
		</div>
	);
}

/** One square picture drawn at `size` as a PNG, in this browser. */
async function pngAt(source: ImageBitmap, size: number): Promise<Blob> {
	const canvas = document.createElement("canvas");
	canvas.width = size;
	canvas.height = size;
	const ctx = canvas.getContext("2d");
	if (!ctx) throw new Error("This browser can't draw the icon.");
	// The middle square of a picture that isn't square.
	const side = Math.min(source.width, source.height);
	ctx.imageSmoothingQuality = "high";
	ctx.drawImage(source, (source.width - side) / 2, (source.height - side) / 2, side, side, 0, 0, size, size);
	const blob = await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png"));
	if (!blob) throw new Error("This browser couldn't make the icon.");
	return blob;
}

/**
 * The tab icon and app icons: the owner picks one square picture on their computer, this
 * browser draws it at each size (our server does no picture work) and uploads them to the
 * site's files.
 */
function IconField({ value, onChange }: { value: SiteIcons | null; onChange: (v: SiteIcons | null) => void }) {
	const id = useId();
	const [busy, setBusy] = useState("");
	const [problem, setProblem] = useState("");

	async function make(file: File) {
		setProblem("");
		let bitmap: ImageBitmap;
		try {
			bitmap = await createImageBitmap(file);
		} catch {
			setProblem(`${file.name} isn't a picture this browser can open. Use a PNG or JPG.`);
			return;
		}
		const side = Math.min(bitmap.width, bitmap.height);
		if (side < 64) {
			setProblem("The picture is too small to make an icon from: use one at least 512 pixels square.");
			return;
		}
		const urls: Partial<Record<keyof SiteIcons, string>> = {};
		try {
			for (const size of ICON_SIZES) {
				setBusy(`Making the ${size} × ${size} icon…`);
				urls[`png${size}` as keyof SiteIcons] = await uploadSiteBlob(await pngAt(bitmap, size), `site-icon-${size}.png`);
			}
			onChange(urls as SiteIcons);
			// A small picture is the owner's call: it is used, with a word about how it will look.
			if (side < 512) setProblem(`Made from a ${side} × ${side} picture: phone and app icons may look soft. A picture at least 512 pixels square is sharp everywhere.`);
		} catch (e) {
			setProblem(`The icons couldn't be uploaded: ${e instanceof Error ? e.message : String(e)}`);
		} finally {
			setBusy("");
		}
	}

	return (
		<div className="mt-4 flex flex-col gap-1 text-2">
			<span className="font-medium text-gray-12">Tab and app icon</span>
			<div className="flex flex-wrap items-center gap-3">
				{value ? (
					// biome-ignore lint/performance/noImgElement: the owner's own icon
					<img src={value.png180} alt="Your icon" width={48} height={48} className="rounded border border-gray-a4" />
				) : null}
				<label htmlFor={id} className={`${SECONDARY} cursor-pointer whitespace-nowrap`}>
					{busy || (value ? "Choose another picture" : "Choose a square picture")}
				</label>
				<input
					id={id}
					type="file"
					accept="image/png,image/jpeg,image/webp,image/svg+xml"
					className="sr-only"
					disabled={Boolean(busy)}
					onChange={(e) => {
						const file = e.target.files?.[0];
						e.target.value = "";
						if (file) void make(file);
					}}
				/>
				{value && !busy && (
					<button type="button" className={SECONDARY} onClick={() => onChange(null)}>
						Built-in icon
					</button>
				)}
			</div>
			<p className="text-gray-11" aria-live="polite">
				{problem ? (
					<span className="text-red-11">{problem}</span>
				) : (
					"One square picture, at least 512 pixels; a picture that isn't square is cut to its middle. Your browser makes the sizes for the browser tab, phones and installed apps."
				)}
			</p>
		</div>
	);
}
