"use client";

/**
 * Blocks visitors add below a page: only the types the site's owner allows, none by default.
 * - A promotion plan: anyone with the plan's link may add one, or take one
 *   away, like everything else on the plan (D1).
 * - A member page: signed-in visitors add one under their account's name;
 *   the page's member, or whoever added it, takes it away.
 */

import { useTranslations } from "use-intl";
import { useId, useState } from "react";
import { GUEST_LANDING_CSS } from "@/components/guest-editor/guest-landing-css";
import type { PageKind } from "@/lib/pages/kinds";
import type { PageEntryView } from "@/lib/pages/sections";
import type { PageBlock } from "@/lib/pages/types";
import { BlockView } from "./block-views";
import { PageEditor } from "./page-editor";
import { usePageEditorLabels } from "./page-editor-labels";

export function VisitorBlocks({
	kind,
	page,
	allowed,
	initial,
	review = false,
	owner = false,
	signedIn = true,
	canRemove = true,
	signInHref = "/login",
}: {
	kind: "promotion" | "member";
	page: string;
	allowed: string[];
	initial: PageEntryView[];
	/** New blocks wait for the site owner's approval before they show. */
	review?: boolean;
	/** Member pages: the viewer is the page's member and may take any block away. */
	owner?: boolean;
	/** Member pages: only signed-in visitors add blocks. */
	signedIn?: boolean;
	signInHref?: string;
	/** A plan its maker keeps to themselves: nobody else takes blocks away. */
	canRemove?: boolean;
}) {
	const member = kind === "member";
	// Both namespaces hold the same keys; a member page's say "this page" and add signIn.
	const t = useTranslations((member ? "publicPages.memberPage.visitors" : "publicPages.planClient.visitors") as never) as unknown as (
		key: string,
		values?: Record<string, string>,
	) => string;
	const { labels, translate } = usePageEditorLabels();
	const [entries, setEntries] = useState(initial);
	const [draft, setDraft] = useState<PageBlock[]>([]);
	const [name, setName] = useState("");
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState("");
	const [notice, setNotice] = useState("");
	const nameId = useId();
	const draftKind: PageKind = { id: "visitor", name: t("blockName"), blockTypes: allowed, required: [], maxBlocks: 1 };

	async function send(method: "POST" | "DELETE", body: Record<string, unknown>): Promise<Record<string, unknown> | null> {
		setBusy(true);
		setError("");
		try {
			const resp = await fetch("/api/pages/entries", {
				method,
				headers: { "content-type": "application/json" },
				credentials: "same-origin",
				body: JSON.stringify({ kind, page, ...body }),
			});
			const out = (await resp.json().catch(() => ({}))) as Record<string, unknown>;
			if (!resp.ok) {
				setError(typeof out.error === "string" ? out.error : t("failed"));
				return null;
			}
			return out;
		} catch {
			setError(t("failed"));
			return null;
		} finally {
			setBusy(false);
		}
	}

	async function add() {
		const block = draft[0];
		if (!block) return;
		const out = await send("POST", { block: { type: block.type, props: block.props }, author_name: name });
		if (out?.entry) {
			const entry = out.entry as PageEntryView & { pending?: boolean };
			if (entry.pending) setNotice(t("pending"));
			else setEntries([...entries, entry]);
			setDraft([]);
		}
	}

	async function remove(id: string) {
		if (await send("DELETE", { id })) setEntries(entries.filter((e) => e.id !== id));
	}

	return (
		<section className="bg-gray-1 rounded-2xl shadow-sm border border-gray-6 p-6 space-y-4" aria-labelledby={`${nameId}-title`}>
			<style>{GUEST_LANDING_CSS}</style>
			<div>
				<h2 id={`${nameId}-title`} className="text-4 font-bold text-gray-12">
					{t("title")}
				</h2>
				{allowed.length ? <p className="text-2 text-gray-11">{t("intro")}</p> : null}
				{allowed.length && review ? <p className="text-2 text-gray-11">{t("reviewNote")}</p> : null}
			</div>
			{entries.map((entry) => (
				<div key={entry.id} className="rounded-xl border border-gray-6 overflow-hidden">
					{/* The blocks' own styles are the light homepage's. */}
					<div className="ael-c" style={{ background: "#fff", colorScheme: "light" }}>
						<BlockView block={entry.block as PageBlock} context={{ signUpHref: "/login", mcpUrl: "" }} />
					</div>
					<div className="flex items-center justify-between gap-3 border-t border-gray-6 px-4 py-2 text-1 text-gray-11">
						<span>{t("by", { name: entry.authorName || t("guest") })}</span>
						{(member ? owner || entry.mine : canRemove) ? (
							<button type="button" className="underline hover:text-gray-12 disabled:opacity-50" disabled={busy} onClick={() => remove(entry.id)}>
								{t("remove")}
							</button>
						) : null}
					</div>
				</div>
			))}
			{allowed.length && member && !signedIn ? (
				<p className="text-2 text-gray-11">
					<a className="underline hover:text-gray-12" href={signInHref} rel="nofollow">
						{t("signIn")}
					</a>
				</p>
			) : null}
			{allowed.length && (!member || signedIn) ? (
				<div className="space-y-3">
					<PageEditor kind={draftKind} blocks={draft} onChange={setDraft} labels={{ ...labels, empty: t("choose") }} translate={translate} />
					{draft.length ? (
						<div className="flex flex-wrap items-end gap-3">
							{member ? null : (
								<div className="flex flex-col gap-1 text-2">
									<label htmlFor={nameId}>{t("name")}</label>
									<input
										id={nameId}
										className="rounded-md border border-gray-a5 bg-gray-1 px-3 py-1.5 text-3"
										maxLength={80}
										value={name}
										onChange={(e) => setName(e.target.value)}
									/>
								</div>
							)}
							<button
								type="button"
								className="rounded-lg bg-emerald-700 hover:bg-emerald-800 text-white px-4 py-2 text-2 font-semibold disabled:opacity-50"
								disabled={busy}
								onClick={add}
							>
								{busy ? t("adding") : t("add")}
							</button>
						</div>
					) : null}
				</div>
			) : null}
			{notice ? (
				<p role="status" className="text-2 text-gray-12">
					{notice}
				</p>
			) : null}
			{error ? (
				<p role="alert" className="text-2 text-red-11">
					{error}
				</p>
			) : null}
		</section>
	);
}
