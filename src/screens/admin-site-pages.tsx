/**
 * /admin → Pages → Site pages: the site owner's own pages at any free address,
 * such as /press or /about (lib/pages/site.ts). Each has an address, a title,
 * what search results and link previews show, and the homepage's blocks. A
 * new page is a draft until it is published; only the site's owners open a
 * draft. In English, like the rest of /admin.
 */

import { type ReactNode, useCallback, useEffect, useId, useMemo, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { FileField } from "@/components/pages/file-field";
import { PageEditor } from "@/components/pages/page-editor";
import { SitePage } from "@/components/pages/site-page";
import { SAMPLE_ON_PAGE, SAMPLE_PLAN } from "@/lib/business/client-plan-sample";
import { guestSignInHref } from "@/lib/editor/session";
import { clientPlanSeed } from "@/lib/pages/client-plan-seed";
import { SITE_KIND } from "@/lib/pages/kinds";
import { PLAN_STAGES, type PlanStage } from "@/lib/pages/plan-stage";
import { layoutStage, normalizeSitePath, openSitePath, PLAN_LAYOUT_PATHS, sitePathProblem } from "@/lib/pages/site-paths";
import type { PageBlock } from "@/lib/pages/types";
import { PuckPageEditor, useVisualEditorChoice, VisualOrForm, VisualSwitch } from "@/src/screens/admin-visual-editor";
import { CARD, INPUT, MUTED, PRIMARY, SECONDARY } from "@/src/screens/install-setup";

const ENDPOINT = "/api/pages/admin";

interface SitePageRow {
	id: string;
	path: string;
	title: string;
	description: string;
	image: string;
	published: boolean;
	updatedAt: string;
}

interface Chrome {
	header: PageBlock | null;
	footer: PageBlock | null;
	/** Where the page's Open the editor buttons lead, and its MCP address (lib/pages/site.ts SiteLinks). */
	links?: { openHref: string | null; mcpUrl: string };
}

/** The page being edited. `id` null: new, not saved yet. */
interface Draft {
	id: string | null;
	path: string;
	title: string;
	description: string;
	image: string;
	published: boolean;
	blocks: PageBlock[];
}

const NEW_PAGE: Draft = { id: null, path: "", title: "", description: "", image: "", published: false, blocks: [] };

async function ask<T>(input: string, body?: unknown): Promise<{ ok: true; body: T } | { ok: false; error: string }> {
	try {
		const resp = await fetch(input, {
			credentials: "same-origin",
			...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
		});
		const out = (await resp.json().catch(() => ({}))) as T & { error?: string };
		return resp.ok ? { ok: true, body: out } : { ok: false, error: out.error ?? `HTTP ${resp.status}` };
	} catch {
		return { ok: false, error: "The site didn't answer. Try again." };
	}
}

export function SitePages() {
	const [pages, setPages] = useState<SitePageRow[] | null>(null);
	const [chrome, setChrome] = useState<Chrome>({ header: null, footer: null });
	const [draft, setDraft] = useState<Draft | null>(null);
	const [dirty, setDirty] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const headingId = useId();
	const plan = useTranslations("clientPlans.page");

	/** A layout of plans, from the starter they have until one is saved. */
	const planDraft = (stage: PlanStage): Draft => ({ ...NEW_PAGE, path: PLAN_LAYOUT_PATHS[stage], title: plan("title", { name: "{name}" }), blocks: clientPlanSeed((key, values) => plan(key as never, values as never), { stage }) });

	const load = useCallback(async () => {
		const out = await ask<{ pages: SitePageRow[]; chrome: Chrome }>(`${ENDPOINT}?section=site`);
		if (!out.ok) return setError(out.error);
		setPages(out.body.pages);
		setChrome(out.body.chrome);
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	/** Opens `next` (null: the list), asking first when there are changes to lose. */
	function open(next: Draft | null) {
		if (dirty && !window.confirm("Leave this page without saving your changes?")) return;
		setDraft(next);
		setDirty(false);
		setError("");
		setNotice("");
	}

	async function edit(row: SitePageRow) {
		setBusy(true);
		setError("");
		const out = await ask<{ page: Draft }>(`${ENDPOINT}?section=site-page&id=${row.id}`);
		setBusy(false);
		if (out.ok) open({ ...out.body.page, path: out.body.page.path.slice(1) });
		else setError(out.error);
	}

	async function save(publish: boolean) {
		if (!draft) return;
		setBusy(true);
		setError("");
		setNotice("");
		const { published, id, ...values } = draft;
		const out = await ask<{ page: SitePageRow }>(ENDPOINT, { action: "site-save", ...(id ? { id } : {}), ...values, publish });
		setBusy(false);
		if (!out.ok) return setError(out.error);
		const { page } = out.body;
		setDraft({ ...draft, id: page.id, path: page.path.slice(1), title: page.title, description: page.description, image: page.image, published: page.published });
		setDirty(false);
		setNotice(
			page.published ? `Saved. ${page.path} is live.` : published ? `${page.path} is a draft again: visitors no longer see it.` : `Draft saved. Only this site's owners can open ${page.path}.`,
		);
		await load();
	}

	async function remove(row: SitePageRow) {
		setBusy(true);
		setError("");
		setNotice("");
		const out = await ask(ENDPOINT, { action: "site-delete", id: row.id });
		setBusy(false);
		if (!out.ok) return setError(out.error);
		setNotice(`${row.path} is deleted.`);
		await load();
	}

	return (
		<section className="mt-10" aria-labelledby={headingId}>
			<h2 id={headingId} className="text-4 font-semibold">
				Site pages
			</h2>
			<p className={`mt-1 ${MUTED}`}>
				Your own pages at any free address, such as /press or /about, from the homepage's blocks. Only you make and edit them. Link to one from the
				homepage's header or footer, or from any button.
			</p>
			{error && (
				<p role="alert" className="mt-3 text-2 text-red-11">
					{error}
				</p>
			)}
			{notice && <output className="mt-3 block text-2 text-green-11">{notice}</output>}

			{draft ? (
				<SitePageForm
					key={draft.id ?? "new"}
					draft={draft}
					chrome={chrome}
					dirty={dirty}
					busy={busy}
					error={error}
					notice={notice}
					onChange={(patch) => {
						setDraft({ ...draft, ...patch });
						setDirty(true);
						setNotice("");
					}}
					onSave={(publish) => void save(publish)}
					onClose={() => open(null)}
				/>
			) : (
				<>
					{pages && pages.length === 0 && <p className={`mt-3 ${MUTED}`}>No pages yet.</p>}
					{pages && pages.length > 0 && (
						<ul className="mt-4 flex flex-col gap-2">
							{pages.map((p) => (
								<li key={p.id} className={`${CARD} flex flex-wrap items-center gap-2 text-2`}>
									<a className="font-medium underline" href={openSitePath(p.path.slice(1))} target="_blank" rel="noopener">
										{p.path}
									</a>
									<span className="flex-1 text-gray-11">
										{p.title} · {p.published ? "published" : "draft"} · saved {new Date(p.updatedAt).toLocaleString()}
									</span>
									<button type="button" className={SECONDARY} disabled={busy} aria-label={`Edit ${p.path}`} onClick={() => void edit(p)}>
										Edit
									</button>
									<DeletePage path={p.path} disabled={busy} onDelete={() => void remove(p)} />
								</li>
							))}
						</ul>
					)}
					{pages && (
						<div className="mt-4 flex flex-wrap items-center gap-2">
							<button type="button" className={SECONDARY} onClick={() => open(NEW_PAGE)}>
								New page
							</button>
							{PLAN_STAGES.map((stage) =>
								pages.some((p) => p.path === `/${PLAN_LAYOUT_PATHS[stage]}`) ? null : (
									<button key={stage} type="button" className={SECONDARY} onClick={() => open(planDraft(stage))}>
										{PLAN_LAYOUTS[stage].edit}
									</button>
								),
							)}
						</div>
					)}
				</>
			)}
		</section>
	);
}

function DeletePage({ path, disabled, onDelete }: { path: string; disabled: boolean; onDelete: () => void }) {
	const [asking, setAsking] = useState(false);
	return asking ? (
		<span className="flex flex-wrap items-center gap-2">
			Delete {path} for good?
			<button type="button" className={`${SECONDARY} text-red-11`} disabled={disabled} onClick={onDelete}>
				Delete
			</button>
			<button type="button" className={SECONDARY} onClick={() => setAsking(false)}>
				Keep
			</button>
		</span>
	) : (
		<button type="button" className={SECONDARY} aria-label={`Delete ${path}`} onClick={() => setAsking(true)}>
			Delete
		</button>
	);
}

function Field({ label, help, children }: { label: string; help: ReactNode; children: (id: string) => ReactNode }) {
	const id = useId();
	return (
		<div className="flex flex-col gap-1 text-2">
			<label htmlFor={id}>{label}</label>
			{children(id)}
			<span className={MUTED}>{help}</span>
		</div>
	);
}

const SAMPLE = { clientPlan: SAMPLE_PLAN, plan: SAMPLE_ON_PAGE };

const IN_IT = "with that person's videos, posts and ideas in its blocks, unless a plan was given blocks of its own. {name} and {date} in any text become the plan's title and the day its research was made.";
/** The two layouts of the plans of the owner's own pipelines (lib/pages/plan-stage.ts). */
const PLAN_LAYOUTS: Record<PlanStage, { edit: string; help: string }> = {
	new: {
		edit: "Edit how plans look to someone new",
		help: `The plan pages of your own pipelines (Plan link, in a pipeline) look like this page while they are for someone new, ${IN_IT} A plan is for a client once something was bought from it or its pipeline posts, or when you say so on the plan under Who it is for. /plan itself is where people start and find plans.`,
	},
	client: {
		edit: "Edit how plans look to clients",
		help: `The plan pages of your own pipelines look like this page once they are for someone you work with: something was bought from the plan, its pipeline posts, or you said so on the plan under Who it is for. They look like it ${IN_IT} Without this page they look like the one at /plan.`,
	},
};

function SitePageForm({
	draft,
	chrome,
	dirty,
	busy,
	error,
	notice,
	onChange,
	onSave,
	onClose,
}: {
	draft: Draft;
	chrome: Chrome;
	dirty: boolean;
	busy: boolean;
	/** What the list above says of the last save, repeated above the visual editor's top bar. */
	error: string;
	notice: string;
	onChange: (patch: Partial<Draft>) => void;
	onSave: (publish: boolean) => void;
	onClose: () => void;
}) {
	const [preview, setPreview] = useState(false);
	const [visual, setVisual] = useVisualEditorChoice();
	// A layout of plans is edited with a made-up plan in it.
	const plans = layoutStage(normalizeSitePath(draft.path));
	const sample = plans ? SAMPLE : undefined;
	const canvasContext = useMemo(() => {
		const signUpHref = guestSignInHref();
		return { signUpHref, mcpUrl: chrome.links?.mcpUrl ?? "/api/mcp", openHref: chrome.links?.openHref ?? signUpHref, homeHref: "/", ...sample };
	}, [chrome, sample]);
	const homepageChrome = useMemo(() => ({ header: chrome.header, footer: chrome.footer }), [chrome]);
	// The address the page has now: leaving it breaks links already given out.
	const savedPath = useRef(draft.path);
	if (!dirty) savedPath.current = draft.path;
	const path = normalizeSitePath(draft.path);
	const problem = draft.path ? sitePathProblem(path) : null;
	const moving = draft.id !== null && draft.published && path !== savedPath.current;
	const ready = !busy && Boolean(path) && !problem && Boolean(draft.title.trim());
	const own = (type: "header" | "footer") => {
		const block = draft.blocks.find((b) => b.type === type);
		return block ? (block.hidden ? null : block) : chrome[type];
	};
	return (
		<div className="mt-4 flex flex-col gap-4">
			<div className={`${CARD} flex flex-col gap-3`}>
				<Field
					label="Address"
					help={
						problem ? (
							<span className="text-red-11">{problem}</span>
						) : moving ? (
							`The page moves to /${path}. Links to /${savedPath.current} stop working.`
						) : plans ? (
							PLAN_LAYOUTS[plans].help
						) : path ? (
							`The page is at /${path}.`
						) : (
							"The part after your domain: press, about, or company/team."
						)
					}
				>
					{(id) => (
						<span className="flex items-center gap-1">
							<span aria-hidden="true">/</span>
							<input id={id} className={`${INPUT} flex-1`} value={draft.path} placeholder="press" autoCapitalize="none" spellCheck={false} onChange={(e) => onChange({ path: e.target.value })} />
						</span>
					)}
				</Field>
				<Field label="Title" help="The page's heading, its browser tab and its name in search results. A Hero block's headline takes the heading's place.">
					{(id) => <input id={id} className={INPUT} maxLength={120} value={draft.title} onChange={(e) => onChange({ title: e.target.value })} />}
				</Field>
				<Field label="Description" help="One or two sentences for search results and link previews. Not shown on the page.">
					{(id) => <textarea id={id} className={INPUT} rows={2} maxLength={300} value={draft.description} onChange={(e) => onChange({ description: e.target.value })} />}
				</Field>
				<Field label="Share picture" help="Shown when someone shares the link. A file on this site (/landing/og.jpg) or an https:// address.">
					{(id) => <FileField id={id} className={INPUT} label="Share picture" accept="image" value={draft.image} onChange={(image) => onChange({ image })} />}
				</Field>
			</div>

			<p className={MUTED}>The page has the homepage's header and footer unless you add its own. Hide an added one to show none.</p>
			<VisualSwitch on={visual} onChange={setVisual} />
			<VisualOrForm
				on={visual}
				visual={
					<PuckPageEditor
						kind={SITE_KIND}
						site
						blocks={draft.blocks}
						title={draft.title}
						context={canvasContext}
						fallback={homepageChrome}
						label={draft.path ? `/${normalizeSitePath(draft.path)}` : "New page"}
						save={{
							actions: draft.published
								? [
										{ label: "Save and publish", primary: true, disabled: !ready || !dirty, onClick: () => onSave(true) },
										{ label: "Unpublish", disabled: !ready, onClick: () => onSave(false) },
									]
								: [
										{ label: "Publish", primary: true, disabled: !ready, onClick: () => onSave(true) },
										{ label: "Save draft", disabled: !ready || !dirty, onClick: () => onSave(false) },
									],
							busy,
							dirty,
							error: error || (!ready && !busy ? (problem ?? (!path ? "Give the page an address above." : !draft.title.trim() ? "Give the page a title above." : "")) : ""),
							notice,
						}}
						onChange={(blocks) => onChange({ blocks })}
					/>
				}
				form={<PageEditor kind={SITE_KIND} blocks={draft.blocks} onChange={(blocks) => onChange({ blocks })} />}
			/>

			<div className="flex flex-wrap items-center gap-3">
				{draft.published ? (
					<>
						<button type="button" className={PRIMARY} disabled={!ready || !dirty} onClick={() => onSave(true)}>
							Save and publish
						</button>
						<button type="button" className={SECONDARY} disabled={!ready} onClick={() => onSave(false)}>
							Unpublish
						</button>
					</>
				) : (
					<>
						<button type="button" className={PRIMARY} disabled={!ready} onClick={() => onSave(true)}>
							Publish
						</button>
						<button type="button" className={SECONDARY} disabled={!ready || !dirty} onClick={() => onSave(false)}>
							Save draft
						</button>
					</>
				)}
				<button type="button" className={SECONDARY} aria-pressed={preview} onClick={() => setPreview((p) => !p)}>
					{preview ? "Hide preview" : "Preview"}
				</button>
				{draft.id && (
					<a className={SECONDARY} href={openSitePath(savedPath.current)} target="_blank" rel="noopener">
						Open the saved page
					</a>
				)}
				<button type="button" className={SECONDARY} disabled={busy} onClick={onClose}>
					Back to the list
				</button>
				{dirty && <span className={MUTED}>You have changes that are not saved.</span>}
			</div>

			{preview && (
				<section className="overflow-hidden rounded-lg border border-gray-a5" aria-label="Preview">
					<SitePage
						title={draft.title}
						blocks={draft.blocks.filter((b) => !b.hidden && b.type !== "header" && b.type !== "footer")}
						header={own("header")}
						footer={own("footer")}
						openHref={chrome.links?.openHref}
						mcpUrl={chrome.links?.mcpUrl}
						{...sample}
					/>
				</section>
			)}
		</div>
	);
}
