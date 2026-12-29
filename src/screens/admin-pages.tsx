/**
 * /admin → Pages: the site owner edits the
 * homepage, one per language, as a list of blocks (stage 1), makes pages of
 * their own such as /press (src/screens/admin-site-pages.tsx), and looks after
 * members' pages at /u/<handle>: the switch, reserved names, every page with
 * Hide / Show, and "Report this page" reports (stage 2), and sets each kind
 * of page's starting layout, locked blocks and permissions (stage 3, Page
 * kinds). Saving the homepage
 * publishes at once (/api/pages/admin). In English, like the Site and
 * Training panels.
 */

import { PROJECT_HOME_HOST } from "@/lib/site/project-home";
import { useCallback, useEffect, useId, useMemo, useState } from "react";
import { HomepageBlocks, HomepageChrome } from "@/components/pages/block-views";
import { FileField } from "@/components/pages/file-field";
import { HomepagePage } from "@/components/pages/homepage-page";
import { PageEditor } from "@/components/pages/page-editor";
import { GUEST_LANDING_CSS } from "@/components/guest-editor/guest-landing-css";
import { guestSignInHref } from "@/lib/editor/session";
import { type Locale, LOCALE_NAMES, LOCALES } from "@/lib/i18n/locales";
import { blockType, isAppBlock } from "@/lib/pages/blocks";
import type { KindSettings, LapsedRule } from "@/lib/pages/kind-settings";
import { NO_DETAILS, type PageDetails } from "@/lib/pages/details";
import { type HomepageIdentity, type HomepageSite, homepageIdentity } from "@/lib/pages/homepage-identity";
import { HOMEPAGE_KIND, homepageHasEditor, PAGE_KINDS } from "@/lib/pages/kinds";
import { type SectionArea, type SectionDef, VISITOR_BLOCK_TYPES, type VisitorRules } from "@/lib/pages/sections";
import type { PageBlock } from "@/lib/pages/types";
import { SiteFilesProvider } from "@/src/screens/admin-site-files";
import { SitePages } from "@/src/screens/admin-site-pages";
import { PuckPageEditor, useVisualEditorChoice, VisualOrForm, VisualSwitch } from "@/src/screens/admin-visual-editor";
import { CARD, INPUT, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

interface AdminHomepage {
	language: Locale;
	saved: PageBlock[] | null;
	details: PageDetails;
	updatedAt: string | null;
	seed: PageBlock[];
	savedLanguages: Locale[];
	/** The homepage "Go back to the starter page" set aside here, or null. */
	setAside: { updatedAt: string } | null;
	site: HomepageSite;
	defaults: HomepageIdentity;
}

interface MemberPageRow {
	handle: string;
	userId: string;
	name: string;
	email: string;
	status: "active" | "hidden";
	hiddenReason: string | null;
	published: boolean;
	updatedAt: string | null;
	/** A guest's page (no account behind it). */
	guest?: boolean;
}

interface ReportRow {
	id: string;
	handle: string;
	reason: string;
	createdAt: string;
	reporter: string;
}

interface AdminKind {
	id: string;
	name: string;
	blockTypes: string[];
	maxBlocks: number;
	sections: SectionDef[] | null;
	settings: KindSettings;
	defaults: KindSettings;
	saved: boolean;
	updatedAt: string | null;
}

interface ProductChoice {
	id: string;
	name: string;
	onSale: boolean;
}

const ENDPOINT = "/api/pages/admin";

async function postJson(url: string, body: unknown, method = "POST"): Promise<{ ok: boolean; body: Record<string, unknown> }> {
	const resp = await fetch(url, {
		method,
		credentials: "same-origin",
		headers: { "content-type": "application/json" },
		body: JSON.stringify(body),
	});
	const out = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
	if (!resp.ok && typeof out.error !== "string") out.error = `HTTP ${resp.status}`;
	return { ok: resp.ok, body: out };
}

export function PagesSection() {
	return (
		<SiteFilesProvider>
			<HomepageEditor />
			<SitePages />
			<MemberPages />
			<PageKinds />
			<SharedPageKinds />
		</SiteFilesProvider>
	);
}

function HomepageEditor() {
	const [language, setLanguage] = useState<Locale>("en");
	const [data, setData] = useState<AdminHomepage | null>(null);
	const [blocks, setBlocks] = useState<PageBlock[]>([]);
	const [details, setDetails] = useState<PageDetails>(NO_DETAILS);
	const [dirty, setDirty] = useState(false);
	const [preview, setPreview] = useState(false);
	const [visual, setVisual] = useVisualEditorChoice();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const languageId = useId();
	const mcpUrl = data ? homepageIdentity(data.site, details).mcpUrl : "/api/mcp";
	const canvasContext = useMemo(() => ({ signUpHref: guestSignInHref(), mcpUrl }), [mcpUrl]);
	const builtIn = useMemo(
		() => (data ? { header: data.seed.find((b) => b.type === "header") ?? null, footer: data.seed.find((b) => b.type === "footer") ?? null } : undefined),
		[data],
	);
	const headingId = useId();

	const load = useCallback(async (lang: Locale) => {
		setError("");
		const resp = await fetch(`${ENDPOINT}?language=${lang}`, { credentials: "same-origin" });
		const body = (await resp.json().catch(() => ({}))) as AdminHomepage & { error?: string };
		if (!resp.ok) {
			setData(null);
			setError(body.error ?? `HTTP ${resp.status}`);
			return;
		}
		setData(body);
		setBlocks(body.saved ?? body.seed);
		setDetails(body.details ?? NO_DETAILS);
		setDirty(false);
	}, []);

	useEffect(() => {
		void load(language);
	}, [load, language]);

	async function post(body: Record<string, unknown>): Promise<boolean> {
		setBusy(true);
		setError("");
		try {
			const out = await postJson(ENDPOINT, { language, ...body });
			if (!out.ok) setError(String(out.body.error));
			return out.ok;
		} finally {
			setBusy(false);
		}
	}

	async function save() {
		if (await post({ action: "save", blocks, details })) {
			await load(language);
			setNotice(`Saved. The ${LOCALE_NAMES[language]} homepage shows this now (other servers within a minute).`);
		}
	}

	function changeBlocks(next: PageBlock[]) {
		setBlocks(next);
		setDirty(true);
		setNotice("");
	}

	async function reset() {
		if (await post({ action: "reset" })) {
			await load(language);
			setNotice(`The ${LOCALE_NAMES[language]} homepage is the starter page again. Your homepage is kept: Bring back my homepage shows it again.`);
		}
	}

	async function restore() {
		if (dirty && !window.confirm("Bring back your saved homepage? The changes you have not saved are lost.")) return;
		if (await post({ action: "restore" })) {
			await load(language);
			setNotice(`Your ${LOCALE_NAMES[language]} homepage is back, as it was.`);
		}
	}

	return (
		<section className="mt-6" aria-labelledby={headingId}>
			<h2 id={headingId} className="text-4 font-semibold">
				Homepage
			</h2>
			<p className={`mt-1 ${MUTED}`}>
				The front page of this site, one for each language, as a list of blocks. Visitors see the one in their language; a language with nothing
				saved shows a short starter page with your site's name.
			</p>
			<p className={`mt-1 ${MUTED}`}>
				The Live editor block runs the editor inside the page: move it to choose which blocks are above it. Hide or delete it to make the homepage an
				ordinary page: its Open the editor buttons then open the editor on its own, in the whole window (or sign-in, when guests can't use the
				editor), and the editor is not loaded on the homepage at all.
			</p>

			<div className="mt-4 flex flex-wrap items-end gap-3">
				<label htmlFor={languageId} className="flex flex-col gap-1 text-2">
					Language
					<select
						id={languageId}
						className={INPUT}
						value={language}
						onChange={(e) => {
							if (dirty && !window.confirm("Leave this language without saving your changes?")) return;
							setNotice("");
							setLanguage(e.target.value as Locale);
						}}
					>
						{LOCALES.map((l) => (
							<option key={l} value={l}>
								{LOCALE_NAMES[l]}
								{data?.savedLanguages.includes(l) ? " (saved)" : ""}
							</option>
						))}
					</select>
				</label>
				<button type="button" className={SECONDARY} onClick={() => setPreview((p) => !p)} aria-pressed={preview}>
					{preview ? "Hide preview" : "Preview"}
				</button>
				<a className={SECONDARY} href="/" target="_blank" rel="noopener">
					Open the live homepage
				</a>
			</div>

			{data && (
				<p className={`mt-3 ${MUTED}`}>
					{data.saved
						? `Saved ${data.updatedAt ? new Date(data.updatedAt).toLocaleString() : ""}.`
						: "Nothing saved for this language: visitors see the starter page. Saving makes it this site's own."}
					{dirty ? " You have changes that are not saved." : ""}
				</p>
			)}
			{data && !data.saved && data.setAside && (
				<p className="mt-2 flex flex-wrap items-center gap-2 text-2">
					<span className={MUTED}>
						Your homepage from {new Date(data.setAside.updatedAt).toLocaleString()} is set aside. Saving a new homepage replaces it.
					</span>
					<button type="button" className={SECONDARY} disabled={busy} onClick={() => void restore()}>
						Bring back my homepage
					</button>
				</p>
			)}
			{error && (
				<p role="alert" className="mt-3 text-2 text-red-11">
					{error}
				</p>
			)}
			{notice && <output className="mt-3 block text-2 text-green-11">{notice}</output>}

			{data && (
				<>
					<HomepageDetails
						details={details}
						defaults={data.defaults}
						onChange={(next) => {
							setDetails(next);
							setDirty(true);
							setNotice("");
						}}
					/>
					<p className={`mt-4 ${MUTED}`}>
						{homepageHasEditor(blocks)
							? "This homepage runs the live editor."
							: "This homepage has no live editor: it is an ordinary page, and its Open the editor buttons open the editor on its own."}
					</p>
					<div className="mt-2">
						<VisualSwitch on={visual} onChange={setVisual} />
					</div>
					<div className="mt-2">
						<VisualOrForm
							on={visual}
							visual={
								<PuckPageEditor
									kind={HOMEPAGE_KIND}
									blocks={blocks}
									context={canvasContext}
									fallback={builtIn}
									label={`Homepage (${LOCALE_NAMES[language]})`}
									save={{ actions: [{ label: "Save and publish", primary: true, disabled: busy || !dirty, onClick: () => void save() }], busy, dirty, error, notice }}
									onChange={changeBlocks}
								/>
							}
							form={<PageEditor kind={HOMEPAGE_KIND} blocks={blocks} onChange={changeBlocks} />}
						/>
					</div>
					<div className="mt-6 flex flex-wrap items-center gap-3">
						<button type="button" className={PRIMARY} disabled={busy || !dirty} onClick={() => void save()}>
							Save and publish
						</button>
						{dirty && (
							<button type="button" className={SECONDARY} disabled={busy} onClick={() => void load(language)}>
								Discard changes
							</button>
						)}
						{data.saved && <ResetButton disabled={busy} onReset={() => void reset()} />}
					</div>
					{preview && <HomepagePreview blocks={blocks} site={data.site} identity={homepageIdentity(data.site, details)} />}
				</>
			)}
		</section>
	);
}

/** Going back to the starter page sets this language's saved homepage aside, to bring back until the next save. */
function ResetButton({ disabled, onReset }: { disabled: boolean; onReset: () => void }) {
	const [asking, setAsking] = useState(false);
	return asking ? (
		<span className="flex flex-wrap items-center gap-2 text-2">
			Go back to the short starter page? Your saved homepage for this language is set aside with its text, title, description and share picture: you can
			bring it back until you save a new one.
			<button type="button" className={`${SECONDARY} text-red-11`} disabled={disabled} onClick={onReset}>
				Go back
			</button>
			<button type="button" className={SECONDARY} onClick={() => setAsking(false)}>
				Keep mine
			</button>
		</span>
	) : (
		<button type="button" className={SECONDARY} disabled={disabled} onClick={() => setAsking(true)}>
			Go back to the starter page
		</button>
	);
}

/**
 * The homepage's title, description and share picture for this language, kept
 * with its blocks. Empty fields keep what the site shows without them (shown
 * under each field).
 */
function HomepageDetails({ details, defaults, onChange }: { details: PageDetails; defaults: HomepageIdentity; onChange: (details: PageDetails) => void }) {
	const titleId = useId();
	const descriptionId = useId();
	const imageId = useId();
	return (
		<div className={`mt-4 flex flex-col gap-3 ${CARD}`}>
			<p className="text-3 font-medium">Search results and link previews</p>
			<label htmlFor={titleId} className="flex flex-col gap-1 text-2">
				Title
				<input id={titleId} className={INPUT} maxLength={120} value={details.title} onChange={(e) => onChange({ ...details, title: e.target.value })} />
				<span className={MUTED}>The browser tab and the name in search results. Empty: {defaults.title}</span>
			</label>
			<label htmlFor={descriptionId} className="flex flex-col gap-1 text-2">
				Description
				<textarea
					id={descriptionId}
					className={INPUT}
					rows={2}
					maxLength={300}
					value={details.description}
					onChange={(e) => onChange({ ...details, description: e.target.value })}
				/>
				<span className={MUTED}>One or two sentences for search results and link previews. Not shown on the page. Empty: {defaults.description}</span>
			</label>
			<div className="flex flex-col gap-1 text-2">
				<label htmlFor={imageId}>Share picture</label>
				<FileField id={imageId} className={INPUT} label="Share picture" accept="image" value={details.image} onChange={(image) => onChange({ ...details, image })} />
				<span className={MUTED}>
					Shown when someone shares the link, best at 1200 × 630. A file on this site or an https:// address.{" "}
					{defaults.image ? "Empty: a screenshot of the editor." : "Empty: none."}
				</span>
			</div>
		</div>
	);
}

/** The page as visitors will see it: with a placeholder where the live editor runs, or, without one, as the ordinary page it then is. */
export function HomepagePreview({ blocks, site, identity }: { blocks: PageBlock[]; site: HomepageSite; identity: HomepageIdentity }) {
	const shown = blocks.filter((b) => !b.hidden);
	if (!homepageHasEditor(blocks)) {
		return (
			<section className="mt-6 overflow-hidden rounded-lg border border-gray-a5" aria-label="Preview">
				<HomepagePage blocks={blocks} identity={identity} editorHref={site.editorHref} preview />
			</section>
		);
	}
	const previewContext = { signUpHref: guestSignInHref(), mcpUrl: identity.mcpUrl };
	return (
		<section className="mt-6 overflow-hidden rounded-lg border border-gray-a5" aria-label="Preview">
			{/* biome-ignore lint/security/noDangerouslySetInnerHtml: the homepage's own constant stylesheet, scoped to .ael */}
			<style dangerouslySetInnerHTML={{ __html: GUEST_LANDING_CSS }} />
			<div className="ael">
				<HomepageChrome type="header" blocks={shown} context={previewContext} />
				<HomepageBlocks
					blocks={shown}
					context={previewContext}
					editor={<div className="flex h-full min-h-60 items-center justify-center bg-gray-a3 text-3 text-gray-11">The live editor runs here.</div>}
				/>
				<HomepageChrome type="footer" blocks={shown} context={previewContext} />
			</div>
		</section>
	);
}

/** Frees a member's page names: anyone may take them, and the member chooses again. */
function ReleaseButton({ handle, onRelease }: { handle: string; onRelease: () => void }) {
	const [asking, setAsking] = useState(false);
	return asking ? (
		<span className="flex flex-wrap items-center gap-2">
			Free /u/{handle} and the member's old names? Their page stays, unseen until they choose a new name.
			<button type="button" className={`${SECONDARY} text-red-11`} onClick={onRelease}>
				Release
			</button>
			<button type="button" className={SECONDARY} onClick={() => setAsking(false)}>
				Keep
			</button>
		</span>
	) : (
		<button type="button" className={SECONDARY} onClick={() => setAsking(true)}>
			Release name
		</button>
	);
}

function DeleteGuestButton({ handle, onDelete }: { handle: string; onDelete: () => void }) {
	const [asking, setAsking] = useState(false);
	return asking ? (
		<span className="flex flex-wrap items-center gap-2">
			Delete this guest page and /u/{handle} for good? Its edit link stops working.
			<button type="button" className={`${SECONDARY} text-red-11`} onClick={onDelete}>
				Delete
			</button>
			<button type="button" className={SECONDARY} onClick={() => setAsking(false)}>
				Keep
			</button>
		</span>
	) : (
		<button type="button" className={SECONDARY} onClick={() => setAsking(true)}>
			Delete page
		</button>
	);
}

interface PendingEntryRow {
	id: string;
	kind: string;
	page: string;
	block: { type: string; props: Record<string, unknown> };
	authorName: string;
	createdAt: string;
	/** /plan/<name> or /u/<handle>; null: a member page with no name now. */
	href: string | null;
}

/** A short line of a block's own words, for the approval list. */
function blockSummary(block: PendingEntryRow["block"]): string {
	const words: string[] = [];
	const walk = (v: unknown) => {
		if (words.join(" ").length > 160) return;
		if (typeof v === "string" && v.trim() && !/^https?:\/\//.test(v)) words.push(v.trim());
		else if (Array.isArray(v)) v.forEach(walk);
		else if (v && typeof v === "object") Object.values(v).forEach(walk);
	};
	walk(block.props);
	const text = words.join(" · ");
	return text.length > 160 ? `${text.slice(0, 157)}…` : text;
}

/** Visitors' blocks waiting for the owner's approval (promotion plans and member pages with "wait for my approval" on), of one kind. */
function PendingVisitorBlocks({ kind }: { kind: "promotion" | "member" }) {
	const [rows, setRows] = useState<PendingEntryRow[] | null>(null);
	const [error, setError] = useState("");
	const load = useCallback(async () => {
		const res = await fetch(`${ENDPOINT}?section=pending`, { credentials: "same-origin" }).catch(() => null);
		const body = (await res?.json().catch(() => null)) as { entries?: PendingEntryRow[]; error?: string } | null;
		if (!res?.ok) return setError(body?.error ?? "Couldn't load the blocks waiting for approval.");
		setRows((body?.entries ?? []).filter((r) => r.kind === kind));
	}, []);
	useEffect(() => {
		void load();
	}, [load]);
	const answer = async (id: string, approve: boolean) => {
		setError("");
		const res = await fetch(ENDPOINT, {
			method: "POST",
			credentials: "same-origin",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ action: approve ? "approve-entry" : "reject-entry", id }),
		}).catch(() => null);
		if (!res?.ok) setError("Not saved. Try again.");
		await load();
	};
	if (rows === null && !error) return null;
	return (
		<div className="flex flex-col gap-2 text-2">
			<p className="font-medium">Waiting for your approval</p>
			{error && (
				<p role="alert" className="text-red-11">
					{error}
				</p>
			)}
			{rows && rows.length === 0 && <p className={MUTED}>Nothing is waiting.</p>}
			<ul className="flex flex-col gap-2">
				{rows?.map((r) => (
					<li key={r.id} className={`${CARD} flex flex-wrap items-center gap-2`}>
						{r.href ? (
							<a className="underline" href={r.href} target="_blank" rel="noopener">
								{r.href}
							</a>
						) : (
							<span className={MUTED}>A page with no name now</span>
						)}
						<span className="flex-1 text-gray-11">
							{blockType(r.block.type)?.label ?? r.block.type} by {r.authorName || (r.kind === "member" ? "a member with no name set" : "Guest")}: {blockSummary(r.block) || "(no words)"}
						</span>
						<button type="button" className={SECONDARY} onClick={() => void answer(r.id, true)}>
							Approve
						</button>
						<button type="button" className={`${SECONDARY} text-red-11`} onClick={() => void answer(r.id, false)}>
							Remove
						</button>
					</li>
				))}
			</ul>
		</div>
	);
}

/** Members' own pages: the switch, reserved names, every page, and reports. */
function MemberPages() {
	const [pages, setPages] = useState<MemberPageRow[] | null>(null);
	const [reports, setReports] = useState<ReportRow[]>([]);
	const [on, setOn] = useState<boolean | null>(null);
	const [reserved, setReserved] = useState("");
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const [hiding, setHiding] = useState<string | null>(null);
	const [reason, setReason] = useState("");
	const headingId = useId();
	const reservedId = useId();
	const reasonId = useId();

	const load = useCallback(async () => {
		setError("");
		const [listResp, settingsResp] = await Promise.all([
			fetch(`${ENDPOINT}?section=members`, { credentials: "same-origin" }),
			fetch("/api/site/settings", { credentials: "same-origin" }),
		]);
		const list = (await listResp.json().catch(() => ({}))) as { pages?: MemberPageRow[]; reports?: ReportRow[]; error?: string };
		if (listResp.ok) {
			setPages(list.pages ?? []);
			setReports(list.reports ?? []);
		} else {
			setError(list.error ?? `HTTP ${listResp.status}`);
		}
		const site = (await settingsResp.json().catch(() => ({}))) as { settings?: { memberPages?: boolean; reservedHandles?: string[] } };
		if (settingsResp.ok && site.settings) {
			setOn(site.settings.memberPages !== false);
			setReserved((site.settings.reservedHandles ?? []).join(", "));
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	async function saveSettings(patch: Record<string, unknown>, done: string) {
		setError("");
		const out = await postJson("/api/site/settings", patch, "PUT");
		if (!out.ok) {
			setError(String(out.body.error));
			return;
		}
		setNotice(done);
		await load();
	}

	async function act(body: Record<string, unknown>, done: string) {
		setError("");
		const out = await postJson(ENDPOINT, body);
		if (!out.ok) {
			setError(String(out.body.error));
			return;
		}
		setNotice(done);
		setHiding(null);
		setReason("");
		await load();
	}

	return (
		<section className="mt-10" aria-labelledby={headingId}>
			<h2 id={headingId} className="text-4 font-semibold">
				Member pages
			</h2>
			<p className={`mt-1 ${MUTED}`}>
				Signed-in members can make their own page at /u/their-name in Settings → My page, from text, pictures, links, cards and questions. Visitors
				can report a page; hiding one shows "This page isn't available" and tells the member why. Nothing is deleted.
			</p>
			{error && (
				<p role="alert" className="mt-3 text-2 text-red-11">
					{error}
				</p>
			)}
			{notice && <output className="mt-3 block text-2 text-green-11">{notice}</output>}

			{on !== null && (
				<div className={`mt-4 flex flex-col gap-3 ${CARD}`}>
					<label className="flex items-center gap-2 text-3">
						<input
							type="checkbox"
							checked={on}
							onChange={(e) =>
								void saveSettings(
									{ memberPages: e.target.checked },
									e.target.checked ? "Members can make pages." : "Member pages are off: none is shown and no new one can be made.",
								)
							}
						/>
						Members can make their own page
					</label>
					<label htmlFor={reservedId} className="flex flex-col gap-1 text-2">
						Names no member may take, besides the built-in ones (admin, support, your brand…)
						<span className="flex gap-2">
							<input id={reservedId} className={INPUT} value={reserved} placeholder="pricing, careers" onChange={(e) => setReserved(e.target.value)} />
							<button
								type="button"
								className={SECONDARY}
								onClick={() =>
									void saveSettings(
										{
											reservedHandles: reserved
												.split(/[\s,]+/)
												.map((w) => w.trim().toLowerCase())
												.filter(Boolean),
										},
										"Reserved names saved. Pages that already use one keep it.",
									)
								}
							>
								Save
							</button>
						</span>
					</label>
				</div>
			)}

			<h3 className="mt-6 text-3 font-semibold">Reports</h3>
			{reports.length === 0 ? (
				<p className={`mt-1 ${MUTED}`}>No open reports.</p>
			) : (
				<ul className="mt-2 flex flex-col gap-2">
					{reports.map((r) => (
						<li key={r.id} className={`${CARD} text-2`}>
							<p>
								<a className="font-medium underline" href={`/u/${r.handle}`} target="_blank" rel="noopener">
									/u/{r.handle}
								</a>{" "}
								<span className="text-gray-11">
									· {r.reporter} · {new Date(r.createdAt).toLocaleString()}
								</span>
							</p>
							<p className="mt-1 whitespace-pre-line">{r.reason}</p>
							<div className="mt-2 flex gap-2">
								<button type="button" className={SECONDARY} onClick={() => setHiding(r.handle)}>
									Hide the page
								</button>
								<button type="button" className={SECONDARY} onClick={() => void act({ action: "dismiss", id: r.id }, "Report dismissed.")}>
									Dismiss
								</button>
							</div>
						</li>
					))}
				</ul>
			)}

			{hiding && (
				<div className={`mt-4 flex flex-col gap-2 ${CARD}`}>
					<label htmlFor={reasonId} className="text-2">
						Why is /u/{hiding} hidden? The member sees this.
					</label>
					<textarea id={reasonId} className={INPUT} rows={2} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
					<div className="flex gap-2">
						<button
							type="button"
							className={`${SECONDARY} text-red-11`}
							disabled={!reason.trim()}
							onClick={() => void act({ action: "hide", handle: hiding, reason }, `/u/${hiding} is hidden.`)}
						>
							Hide
						</button>
						<button type="button" className={SECONDARY} onClick={() => setHiding(null)}>
							Cancel
						</button>
					</div>
				</div>
			)}

			<h3 className="mt-6 text-3 font-semibold">Pages</h3>
			{pages === null ? null : pages.length === 0 ? (
				<p className={`mt-1 ${MUTED}`}>No member has chosen a page name yet.</p>
			) : (
				<ul className="mt-2 flex flex-col gap-2">
					{pages.map((p) => (
						<li key={p.handle} className={`${CARD} flex flex-wrap items-center gap-2 text-2`}>
							<a className="font-medium underline" href={`/u/${p.handle}`} target="_blank" rel="noopener">
								/u/{p.handle}
							</a>
							<span className="flex-1 text-gray-11">
								{p.name || p.email} · {p.status === "hidden" ? `hidden: ${p.hiddenReason ?? ""}` : p.published ? "published" : "draft"}
							</span>
							<ReleaseButton handle={p.handle} onRelease={() => void act({ action: "release", handle: p.handle }, `/u/${p.handle} is free again; the member chooses a new name.`)} />
							{p.guest && <DeleteGuestButton handle={p.handle} onDelete={() => void act({ action: "delete-guest", handle: p.handle }, `The guest page at /u/${p.handle} is deleted.`)} />}
							{p.status === "hidden" ? (
								<button type="button" className={SECONDARY} onClick={() => void act({ action: "unhide", handle: p.handle }, `/u/${p.handle} is shown again.`)}>
									Show
								</button>
							) : (
								<button type="button" className={SECONDARY} onClick={() => setHiding(p.handle)}>
									Hide
								</button>
							)}
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

/** Page kinds (stage 3): for each kind members make, its starting layout, locked blocks and permissions. */
function PageKinds() {
	const [kinds, setKinds] = useState<AdminKind[] | null>(null);
	const [products, setProducts] = useState<ProductChoice[]>([]);
	const [error, setError] = useState("");
	const headingId = useId();

	const load = useCallback(async () => {
		setError("");
		const resp = await fetch(`${ENDPOINT}?section=kinds`, { credentials: "same-origin" });
		const out = (await resp.json().catch(() => ({}))) as { kinds?: AdminKind[]; products?: ProductChoice[]; error?: string };
		if (!resp.ok) return setError(out.error ?? `HTTP ${resp.status}`);
		setKinds(out.kinds ?? []);
		setProducts(out.products ?? []);
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	return (
		<section className="mt-10" aria-labelledby={headingId}>
			<h2 id={headingId} className="text-4 font-semibold">
				Page kinds
			</h2>
			<p className={`mt-1 ${MUTED}`}>
				What a new page of each kind starts with, the blocks you put on every one, who may make one and what its owner may change. The homepage and
				site pages are yours alone and edited above.
			</p>
			{error && (
				<p role="alert" className="mt-3 text-2 text-red-11">
					{error}
				</p>
			)}
			{kinds?.map((k) => (
				k.sections ? (
					<SectionKindEditor key={`${k.id}:${k.updatedAt ?? ""}`} kind={k} sections={k.sections} onSaved={load} />
				) : (
					<KindEditor key={`${k.id}:${k.updatedAt ?? ""}`} kind={k} products={products} onSaved={load} />
				)
			))}
		</section>
	);
}

interface SharedItemRow {
	id: string;
	source: string;
	key: string;
	kindName: string;
	class: "security" | "feature";
	status: "new" | "accepted" | "skipped" | "applied";
	updatedAt: string | null;
	fetchedAt: string;
	answeredAt: string | null;
	changedHere: boolean;
	settings: KindSettings;
}

interface SharedState {
	follow: string | null;
	followSetting: string | null;
	share: boolean;
	security: string[];
	lastCheck: { at: string | null; error: string | null } | null;
	items: SharedItemRow[];
}

const SHARED_STATUS: Record<SharedItemRow["status"], string> = {
	new: "Waiting for you",
	accepted: "Accepted",
	skipped: "Skipped",
	applied: "Applied on its own (a security fix to a kind you never changed)",
};

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");

/**
 * Shared page kinds (lib/pages/shared-feed.ts): the install this one follows,
 * whether this one shares its own, the items waiting for Accept or Skip, and
 * export / import as a file.
 */
function SharedPageKinds() {
	const [state, setState] = useState<SharedState | null>(null);
	const [follow, setFollow] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const headingId = useId();
	const followId = useId();
	const fileId = useId();

	const take = useCallback((next: SharedState) => {
		setState(next);
		setFollow(next.followSetting ?? "");
	}, []);

	const load = useCallback(async () => {
		setError("");
		const resp = await fetch(`${ENDPOINT}?section=shared`, { credentials: "same-origin" });
		const out = (await resp.json().catch(() => ({}))) as SharedState & { error?: string };
		if (!resp.ok) return setError(out.error ?? `HTTP ${resp.status}`);
		take(out);
	}, [take]);

	useEffect(() => {
		void load();
	}, [load]);

	async function run(body: Record<string, unknown>, done?: (out: Record<string, unknown>) => void) {
		setBusy(true);
		setError("");
		setNotice("");
		const { ok, body: out } = await postJson(ENDPOINT, body);
		setBusy(false);
		if (!ok) return setError(String(out.error));
		done?.(out);
	}

	const saveSettings = (patch: Record<string, unknown>) => run({ action: "shared-settings", ...patch }, (out) => take(out as unknown as SharedState));

	async function importFile(file: File | undefined) {
		if (!file) return;
		let parsed: unknown;
		try {
			parsed = JSON.parse(await file.text());
		} catch {
			return setError("That file isn't a file of shared page kinds.");
		}
		await run({ action: "shared-import", file: parsed }, (out) => {
			setNotice(`${out.items} page kinds from the file wait below.${out.dropped ? ` ${out.dropped} left out: they don't pass this site's checks.` : ""}`);
			void load();
		});
	}

	const waiting = state?.items.filter((i) => i.status === "new") ?? [];
	const answered = state?.items.filter((i) => i.status !== "new") ?? [];

	return (
		<section className="mt-10" aria-labelledby={headingId}>
			<h2 id={headingId} className="text-4 font-semibold">
				Shared page kinds
			</h2>
			<p className={`mt-1 ${MUTED}`}>
				Another install&apos;s page kinds (layouts and permissions), checked about once an hour and each time you open this page. You choose which to
				take. One marked a security fix applies on its own to a kind you never changed; if you did change it, it waits here in red. Products are never
				shared: a kind made for products arrives as one for every signed-in member.
			</p>
			{error && (
				<p role="alert" className="mt-3 text-2 text-red-11">
					{error}
				</p>
			)}
			{notice && (
				<p role="status" className="mt-3 text-2">
					{notice}
				</p>
			)}
			{state && (
				<div className={`${CARD} mt-4 space-y-4`}>
					<div>
						<label htmlFor={followId} className="block text-2 font-medium">
							Follow
						</label>
						<div className="mt-1 flex flex-wrap items-center gap-2">
							<input
								id={followId}
								className={INPUT}
								value={follow}
								onChange={(e) => setFollow(e.target.value)}
								placeholder={PROJECT_HOME_HOST}
								aria-describedby={`${followId}-help`}
							/>
							<button type="button" className={SECONDARY} disabled={busy} onClick={() => void saveSettings({ follow: follow.trim() })}>
								Save
							</button>
							<button
								type="button"
								className={SECONDARY}
								disabled={busy || !state.follow}
								onClick={() =>
									void run({ action: "shared-check" }, (out) => {
										const r = out.result as { checked: boolean; fresh: number; applied: number; error: string | null };
										take(out.shared as SharedState);
										setNotice(
											r.error
												? ""
												: r.checked
													? `Checked. ${r.fresh} new or changed, ${r.applied} applied on their own.`
													: "Nothing to check: this site follows no other install.",
										);
									})
								}
							>
								Check now
							</button>
						</div>
						<p id={`${followId}-help`} className={`mt-1 ${MUTED}`}>
							An install&apos;s address, &quot;none&quot; to follow nobody, or empty for {PROJECT_HOME_HOST}.
							{state.lastCheck && ` Last checked: ${when(state.lastCheck.at)}.`}
						</p>
						{state.lastCheck?.error && (
							<p role="alert" className="mt-1 text-2 text-red-11">
								The last check failed: {state.lastCheck.error}
							</p>
						)}
					</div>
					<label className="flex items-start gap-2 text-2">
						<input type="checkbox" checked={state.share} disabled={busy} onChange={(e) => void saveSettings({ share: e.target.checked })} />
						<span>Share this site&apos;s saved page kinds, so installs that follow it can take them.</span>
					</label>
					{state.share && (
						<fieldset>
							<legend className="text-2 font-medium">Mark as a security fix</legend>
							<p className={MUTED}>Installs that follow this one apply these on their own, unless their owner changed that kind.</p>
							{["member", "promotion", "ugc"].map((k) => (
								<label key={k} className="mr-4 inline-flex items-center gap-2 text-2">
									<input
										type="checkbox"
										checked={state.security.includes(k)}
										disabled={busy}
										onChange={(e) =>
											void saveSettings({ security: e.target.checked ? [...state.security, k] : state.security.filter((x) => x !== k) })
										}
									/>
									{k === "member" ? "Member page" : k === "promotion" ? "Promotion plan" : "UGC plan"}
								</label>
							))}
						</fieldset>
					)}
					<div className="flex flex-wrap items-center gap-2">
						<a className={SECONDARY} href={`${ENDPOINT}?section=shared-export`} download>
							Export this site&apos;s page kinds
						</a>
						<label htmlFor={fileId} className={SECONDARY}>
							Import a file…
						</label>
						<input
							id={fileId}
							type="file"
							accept="application/json,.json"
							className="sr-only"
							onChange={(e) => {
								void importFile(e.target.files?.[0]);
								e.target.value = "";
							}}
						/>
					</div>
				</div>
			)}
			{waiting.length > 0 && (
				<div className="mt-4 space-y-3">
					<h3 className="text-3 font-semibold">Waiting for you</h3>
					{waiting.map((i) => (
						<div key={i.id} className={`${CARD} ${i.class === "security" && i.changedHere ? "border-red-9" : ""}`}>
							<p className="text-2 font-medium">
								{i.kindName} <span className={MUTED}>from {i.source === "file" ? "a file" : i.source}</span>
							</p>
							{i.class === "security" && (
								<p className={`text-2 ${i.changedHere ? "text-red-11" : ""}`}>
									A security fix.{i.changedHere ? " You changed this kind, so it did not apply on its own." : ""}
								</p>
							)}
							<p className={MUTED}>
								{i.key === "member"
									? `${i.settings.layout.length} blocks to start with · made by ${i.settings.permissions.create === "anyone" ? "anyone, guests too" : "signed-in members"}`
									: `${i.settings.layout.length} sections, their order and which are shown`}
								{i.updatedAt ? ` · changed ${when(i.updatedAt)}` : ""}
							</p>
							<div className="mt-2 flex gap-2">
								<button type="button" className={PRIMARY} disabled={busy} onClick={() => void run({ action: "shared-answer", id: i.id, accept: true }, () => void load())}>
									Accept
								</button>
								<button type="button" className={SECONDARY} disabled={busy} onClick={() => void run({ action: "shared-answer", id: i.id, accept: false }, () => void load())}>
									Skip
								</button>
							</div>
						</div>
					))}
				</div>
			)}
			{answered.length > 0 && (
				<details className="mt-4">
					<summary className="text-2">Answered lately</summary>
					<ul className="mt-2 space-y-1 text-2">
						{answered.map((i) => (
							<li key={i.id}>
								{i.kindName} from {i.source === "file" ? "a file" : i.source}: {SHARED_STATUS[i.status]}, {when(i.answeredAt)}
							</li>
						))}
					</ul>
				</details>
			)}
		</section>
	);
}

const AREA_TEXT: { area: SectionArea; label: string }[] = [
	{ area: "main", label: "Wide column" },
	{ area: "side", label: "Narrow column beside it" },
	{ area: "full", label: "Full width, below both" },
];

/** Who makes and edits each kind of page with sections: as before stage 5 (decision D1), not a setting. */
const SECTION_KIND_RULES: Record<string, { create: string; edit: string }> = {
	promotion: {
		create: "Anyone, by opening an address no plan has yet.",
		edit: "Anyone with the plan's link, as before.",
	},
	ugc: {
		create: "Every signed-in member.",
		edit: "The member who made it. Anyone with the link can read it.",
	},
};

/**
 * A page drawn by its own code (stage 5): its sections, which the owner moves
 * within their column and hides, and for promotion plans what visitors may add.
 */
function SectionKindEditor({ kind, sections, onSaved }: { kind: AdminKind; sections: SectionDef[]; onSaved: () => Promise<void> }) {
	const [settings, setSettings] = useState<KindSettings>(kind.settings);
	const [dirty, setDirty] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const visitors = settings.permissions.visitors;
	const rules = SECTION_KIND_RULES[kind.id];

	const change = (next: KindSettings) => {
		setSettings(next);
		setDirty(true);
		setNotice("");
	};
	const setVisitors = (patch: Partial<VisitorRules>) => change({ ...settings, permissions: { ...settings.permissions, visitors: { ...visitors, ...patch } } });
	const areaOf = (type: string) => sections.find((s) => s.type === type)?.area;

	/** Swaps a section with the one before or after it in the same column. */
	function move(type: string, by: -1 | 1) {
		const layout = [...settings.layout];
		const area = areaOf(type);
		const same = layout.map((b, i) => ({ b, i })).filter(({ b }) => areaOf(b.type) === area);
		const at = same.findIndex(({ b }) => b.type === type);
		const other = same[at + by];
		if (!other) return;
		const from = same[at].i;
		[layout[from], layout[other.i]] = [layout[other.i], layout[from]];
		change({ ...settings, layout });
	}

	function toggle(type: string, shown: boolean) {
		change({ ...settings, layout: settings.layout.map((b) => (b.type === type ? { ...b, hidden: shown ? undefined : true } : b)) });
	}

	async function save() {
		setBusy(true);
		setError("");
		const out = await postJson(ENDPOINT, { action: "kind", kind: kind.id, settings });
		setBusy(false);
		if (!out.ok) return setError(String(out.body.error));
		setDirty(false);
		setNotice("Saved. Every page of this kind shows it within half a minute.");
		await onSaved();
	}

	async function reset() {
		setBusy(true);
		setError("");
		const out = await postJson(ENDPOINT, { action: "kind-reset", kind: kind.id });
		setBusy(false);
		if (!out.ok) return setError(String(out.body.error));
		await onSaved();
	}

	return (
		<div className={`mt-4 flex flex-col gap-4 ${CARD}`}>
			<h3 className="text-3 font-semibold">
				{kind.name} <span className={`font-normal ${MUTED}`}>· {kind.saved ? "your settings" : "the defaults"}</span>
			</h3>

			{rules && (
				<div className="flex flex-col gap-1 text-2">
					<p>
						<span className="font-medium">Who may make one: </span>
						{rules.create}
					</p>
					<p>
						<span className="font-medium">Who may edit one: </span>
						{rules.edit}
					</p>
				</div>
			)}

			<div className="flex flex-col gap-3 text-2">
				<p className="font-medium">Sections</p>
				<p className={MUTED}>Each section stays in its column. Move it up or down there, or hide it on every page of this kind; nothing in it is deleted.</p>
				{AREA_TEXT.map(({ area, label }) => {
					const inArea = settings.layout.filter((b) => areaOf(b.type) === area);
					if (!inArea.length) return null;
					return (
						<div key={area} className="flex flex-col gap-1">
							<p className={MUTED}>{label}</p>
							<ol className="flex flex-col gap-1">
								{inArea.map((b, i) => {
									const label = sections.find((s) => s.type === b.type)?.label ?? b.type;
									return (
										<li key={b.type} className="flex flex-wrap items-center gap-2">
											<label className="flex min-w-60 items-center gap-2">
												<input type="checkbox" checked={!b.hidden} onChange={(e) => toggle(b.type, e.target.checked)} />
												{label}
												{b.hidden ? <span className={MUTED}>(hidden)</span> : null}
											</label>
											<button type="button" className={SECONDARY} disabled={i === 0} aria-label={`Move ${label} up`} onClick={() => move(b.type, -1)}>
												↑
											</button>
											<button
												type="button"
												className={SECONDARY}
												disabled={i === inArea.length - 1}
												aria-label={`Move ${label} down`}
												onClick={() => move(b.type, 1)}
											>
												↓
											</button>
										</li>
									);
								})}
							</ol>
						</div>
					);
				})}
			</div>

			{kind.id === "promotion" && (
				<fieldset className="flex flex-col gap-2 text-2">
					<legend className="mb-1 font-medium">What visitors may add</legend>
					<label className="flex items-center gap-2">
						<input type="checkbox" checked={visitors.comments} onChange={(e) => setVisitors({ comments: e.target.checked })} />
						Comments on the plan and on each post or ad
					</label>
					<label className="flex items-center gap-2">
						<input type="checkbox" checked={visitors.contentRows} onChange={(e) => setVisitors({ contentRows: e.target.checked })} />
						New posts and ads under a platform
					</label>
					<p className="mt-2">Blocks of their own, below the sections</p>
					<div className="flex flex-wrap gap-x-4 gap-y-1">
						{VISITOR_BLOCK_TYPES.map((type) => (
							<label key={type} className="flex items-center gap-2">
								<input
									type="checkbox"
									checked={visitors.blocks.includes(type)}
									onChange={(e) => setVisitors({ blocks: e.target.checked ? [...visitors.blocks, type] : visitors.blocks.filter((t) => t !== type) })}
								/>
								{blockType(type)?.label ?? type}
							</label>
						))}
					</div>
					<p className={MUTED}>
						Anyone with a plan's link can add these, and take them away, like everything else on a plan. Switching one off keeps what was already
						added. A plan's editors can also turn comments, posts and ads, or blocks off on their own plan.
					</p>
					<label className="mt-2 flex items-center gap-2">
						<input type="checkbox" checked={visitors.review === true} onChange={(e) => setVisitors({ review: e.target.checked })} />
						Visitors' blocks wait for my approval before they show
					</label>
					<label className="flex items-center gap-2">
						<input type="checkbox" checked={visitors.build !== false} onChange={(e) => setVisitors({ build: e.target.checked })} />
						People who are not signed in can lay out a plan's page with blocks
					</label>
				</fieldset>
			)}
			{kind.id === "promotion" && <PendingVisitorBlocks kind="promotion" />}

			{error && (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			)}
			{notice && <output className="block text-2 text-green-11">{notice}</output>}
			<div className="flex flex-wrap gap-2">
				<button type="button" className={PRIMARY} disabled={busy || !dirty} onClick={() => void save()}>
					Save
				</button>
				{kind.saved && (
					<button type="button" className={SECONDARY} disabled={busy} onClick={() => void reset()}>
						Back to the defaults
					</button>
				)}
			</div>
		</div>
	);
}

const PERMISSION_TEXT: { key: "remove" | "reorder" | "hide"; label: string }[] = [
	{ key: "remove", label: "Delete blocks their page already has" },
	{ key: "reorder", label: "Move the blocks their page already has" },
	{ key: "hide", label: "Hide blocks" },
];

const LAPSED_TEXT: { value: LapsedRule; label: string }[] = [
	{ value: "keep", label: "Their page stays up as it is; they can take it down but not change it" },
	{ value: "edit", label: "Their page stays up and they can keep changing it" },
	{ value: "hide", label: "Visitors stop seeing their page until they hold one again" },
];

function KindEditor({ kind, products, onSaved }: { kind: AdminKind; products: ProductChoice[]; onSaved: () => Promise<void> }) {
	const definition = PAGE_KINDS.find((k) => k.id === kind.id);
	const [settings, setSettings] = useState<KindSettings>(kind.settings);
	const [dirty, setDirty] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const createName = useId();
	const lapsedName = useId();
	if (!definition) return null;
	const p = settings.permissions;

	const change = (next: KindSettings) => {
		setSettings(next);
		setDirty(true);
		setNotice("");
	};
	const permit = (patch: Partial<KindSettings["permissions"]>) => change({ ...settings, permissions: { ...p, ...patch } });

	async function save() {
		setBusy(true);
		setError("");
		const out = await postJson(ENDPOINT, { action: "kind", kind: kind.id, settings });
		setBusy(false);
		if (!out.ok) return setError(String(out.body.error));
		setDirty(false);
		setNotice("Saved. Locked blocks show on every page now; starting blocks are for pages made from now on.");
		await onSaved();
	}

	async function reset() {
		setBusy(true);
		setError("");
		const out = await postJson(ENDPOINT, { action: "kind-reset", kind: kind.id });
		setBusy(false);
		if (!out.ok) return setError(String(out.body.error));
		await onSaved();
	}

	const addable = kind.blockTypes.filter((t) => !definition.required.includes(t));
	// App blocks show one member's own things: never part of every page.
	const layoutKind = { ...definition, blockTypes: definition.blockTypes.filter((t) => !isAppBlock(t)) };

	return (
		<div className={`mt-4 flex flex-col gap-4 ${CARD}`}>
			<h3 className="text-3 font-semibold">
				{kind.name} <span className={`font-normal ${MUTED}`}>· {kind.saved ? "your settings" : "the defaults"}</span>
			</h3>

			<fieldset className="flex flex-col gap-2 text-2">
				<legend className="mb-1 font-medium">Who may make one</legend>
				{kind.id === "member" && (
					<label className="flex items-center gap-2">
						<input type="radio" name={createName} checked={p.create === "anyone"} onChange={() => permit({ create: "anyone" })} />
						Anyone, guests too
					</label>
				)}
				{kind.id === "member" && p.create === "anyone" && (
					<p className={`ml-6 ${MUTED}`}>
						A guest makes their page from Settings → My page in the guest editor and gets a private edit link; the page moves to their account when
						they sign up. Guest pages take no clips, finished videos, templates or storylines, and one address may make 3 a day. Each shows Report
						this page, and you can hide one above.
					</p>
				)}
				<label className="flex items-center gap-2">
					<input type="radio" name={createName} checked={p.create === "signed-in"} onChange={() => permit({ create: "signed-in" })} />
					Every signed-in member
				</label>
				<label className="flex items-center gap-2">
					<input
						type="radio"
						name={createName}
						checked={p.create === "products"}
						disabled={products.length === 0}
						onChange={() => permit({ create: "products" })}
					/>
					Members holding one of these products (and you)
				</label>
				{products.length === 0 ? (
					<p className={`ml-6 ${MUTED}`}>Make a product in Access first.</p>
				) : (
					<div className="ml-6 flex flex-col gap-1">
						{products.map((pr) => (
							<label key={pr.id} className="flex items-center gap-2">
								<input
									type="checkbox"
									disabled={p.create !== "products"}
									checked={p.products.includes(pr.id)}
									onChange={(e) =>
										permit({ products: e.target.checked ? [...p.products, pr.id] : p.products.filter((id) => id !== pr.id) })
									}
								/>
								{pr.name}
								{pr.onSale ? "" : <span className={MUTED}> (not on sale)</span>}
							</label>
						))}
					</div>
				)}
			</fieldset>

			{p.create === "products" && (
				<fieldset className="flex flex-col gap-2 text-2">
					<legend className="mb-1 font-medium">When a member no longer holds one of these products</legend>
					{LAPSED_TEXT.map(({ value, label }) => (
						<label key={value} className="flex items-center gap-2">
							<input type="radio" name={lapsedName} checked={p.lapsed === value} onChange={() => permit({ lapsed: value })} />
							{label}
						</label>
					))}
					<p className={MUTED}>Nothing is deleted either way, and a first page always needs one of the products.</p>
				</fieldset>
			)}

			<div className="text-2">
				<p className="font-medium">Who may edit one</p>
				<p className={MUTED}>
					The member whose page it is{p.create === "anyone" ? ", or for a guest's page whoever has its edit link" : ""}. You can always hide a page above.
				</p>
			</div>

			<fieldset className="flex flex-col gap-2 text-2">
				<legend className="mb-1 font-medium">What members may do</legend>
				{PERMISSION_TEXT.map(({ key, label }) => (
					<label key={key} className="flex items-center gap-2">
						<input type="checkbox" checked={p[key]} onChange={(e) => permit({ [key]: e.target.checked })} />
						{label}
					</label>
				))}
				<p className="mt-2">Blocks they may add</p>
				<div className="flex flex-wrap gap-x-4 gap-y-1">
					{addable.map((type) => (
						<label key={type} className="flex items-center gap-2">
							<input
								type="checkbox"
								checked={p.add.includes(type)}
								onChange={(e) => permit({ add: e.target.checked ? [...p.add, type] : p.add.filter((t) => t !== type) })}
							/>
							{blockType(type)?.label ?? type}
						</label>
					))}
				</div>
			</fieldset>

			<div className="flex flex-col gap-2 text-2">
				<p className="font-medium">Starting layout</p>
				<p className={MUTED}>
					A new page starts with these blocks, and its member can change them as allowed above. A locked block is on every page, above or below the
					member's own blocks, and only you change it: a footer, a notice, a sign-up button.
				</p>
				<PageEditor
					kind={layoutKind}
					blocks={settings.layout}
					onChange={(layout) => change({ ...settings, layout })}
					blockControls={(block, update) => (
						<select
							className={INPUT}
							aria-label={`Where the ${blockType(block.type)?.label ?? block.type} block goes`}
							value={block.locked ?? ""}
							onChange={(e) => update({ locked: e.target.value === "top" || e.target.value === "bottom" ? e.target.value : undefined })}
						>
							<option value="">Starting block</option>
							<option value="top">Locked, above</option>
							<option value="bottom">Locked, below</option>
						</select>
					)}
				/>
			</div>

			{kind.id === "member" && (
				<fieldset className="flex flex-col gap-2 text-2">
					<legend className="mb-1 font-medium">What visitors may add</legend>
					<p>Blocks of their own, below a member's page</p>
					<div className="flex flex-wrap gap-x-4 gap-y-1">
						{VISITOR_BLOCK_TYPES.map((type) => (
							<label key={type} className="flex items-center gap-2">
								<input
									type="checkbox"
									checked={p.visitors.blocks.includes(type)}
									onChange={(e) =>
										permit({
											visitors: {
												...p.visitors,
												blocks: e.target.checked ? [...p.visitors.blocks, type] : p.visitors.blocks.filter((t) => t !== type),
											},
										})
									}
								/>
								{blockType(type)?.label ?? type}
							</label>
						))}
					</div>
					<p className={MUTED}>
						Only signed-in visitors, and only on pages whose member switches it on in Settings → My page; never on guest pages. The member, or
						whoever added a block, can take it away. Switching a type off keeps what was already added.
					</p>
					<label className="mt-2 flex items-center gap-2">
						<input type="checkbox" checked={p.visitors.review === true} onChange={(e) => permit({ visitors: { ...p.visitors, review: e.target.checked } })} />
						Visitors' blocks wait for my approval before they show
					</label>
				</fieldset>
			)}
			{kind.id === "member" && <PendingVisitorBlocks kind="member" />}

			{error && (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			)}
			{notice && <output className="block text-2 text-green-11">{notice}</output>}
			<div className="flex flex-wrap gap-2">
				<button type="button" className={PRIMARY} disabled={busy || !dirty} onClick={() => void save()}>
					Save
				</button>
				{kind.saved && (
					<button type="button" className={SECONDARY} disabled={busy} onClick={() => void reset()}>
						Back to the defaults
					</button>
				)}
			</div>
		</div>
	);
}
