"use client";

/**
 * /admin → Links (lib/site/links.ts): where to get the WordPress plugin, the
 * Claude Artifact, the desktop apps and the Hugging Face Spaces. Saved as the
 * `links` site setting through /api/site/settings and published in the site's
 * manifest; the editor's account panel (bottom-right corner) shows one icon
 * per link that is set.
 *
 * The owner's English page, like the other owner tabs.
 */

import { useEffect, useId, useState } from "react";
import { SITE_LINK_IDS, SITE_LINK_LABELS, type SiteLinkId, type SiteLinks, cleanSiteLink } from "@/lib/site/links";
import { CARD, INPUT, MUTED, PRIMARY } from "@/src/screens/install-setup";

const SETTINGS = "/api/site/settings";

type Draft = Record<SiteLinkId, string>;

function draftFrom(links: SiteLinks | null | undefined): Draft {
	return Object.fromEntries(SITE_LINK_IDS.map((id) => [id, links?.[id] ?? ""])) as Draft;
}

export function LinksSection() {
	const baseId = useId();
	const [saved, setSaved] = useState<Draft | null>(null);
	const [draft, setDraft] = useState<Draft>(() => draftFrom(null));
	const [error, setError] = useState("");
	const [status, setStatus] = useState("");
	const [busy, setBusy] = useState(false);

	useEffect(() => {
		let live = true;
		fetch(SETTINGS, { credentials: "same-origin" })
			.then(async (r) => {
				const body = (await r.json().catch(() => ({}))) as { settings?: { links?: SiteLinks | null }; error?: string };
				if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
				return draftFrom(body.settings?.links);
			})
			.then((d) => {
				if (!live) return;
				setSaved(d);
				setDraft(d);
			})
			.catch((e: unknown) => live && setError(e instanceof Error ? e.message : String(e)));
		return () => {
			live = false;
		};
	}, []);

	const bad = SITE_LINK_IDS.filter((id) => draft[id].trim() && !cleanSiteLink(draft[id]));
	const changed = saved !== null && SITE_LINK_IDS.some((id) => draft[id].trim() !== saved[id]);

	async function save() {
		setError("");
		setStatus("");
		setBusy(true);
		try {
			const links = Object.fromEntries(SITE_LINK_IDS.map((id) => [id, draft[id].trim() || null]));
			const r = await fetch(SETTINGS, {
				method: "PUT",
				credentials: "same-origin",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ links }),
			});
			const body = (await r.json().catch(() => ({}))) as { settings?: { links?: SiteLinks | null }; error?: string };
			if (!r.ok) throw new Error(body.error ?? `HTTP ${r.status}`);
			const d = draftFrom(body.settings?.links);
			setSaved(d);
			setDraft(d);
			setStatus("Saved. The account panel shows the new icons on the next page load.");
		} catch (e) {
			setError(e instanceof Error ? e.message : String(e));
		} finally {
			setBusy(false);
		}
	}

	return (
		<section className="mt-6" aria-labelledby={`${baseId}-title`}>
			<h2 id={`${baseId}-title`} className="text-4 font-semibold">
				Links
			</h2>
			<p className={`mt-1 ${MUTED}`}>
				Where people get Action Editor besides this site. Each link that is set shows as an icon in the editor's account panel (the
				button in the bottom-right corner), for guests and accounts. Leave a field empty to hide its icon. Addresses must start with
				https://.
			</p>
			<div className={`mt-4 space-y-4 ${CARD}`}>
				{SITE_LINK_IDS.map((id) => {
					const fieldId = `${baseId}-${id}`;
					const invalid = bad.includes(id);
					return (
						<div key={id}>
							<label htmlFor={fieldId} className="block text-2 font-medium">
								{SITE_LINK_LABELS[id].label}
							</label>
							<p id={`${fieldId}-hint`} className="text-1 text-gray-11">
								{SITE_LINK_LABELS[id].hint}
							</p>
							<input
								id={fieldId}
								type="url"
								inputMode="url"
								placeholder="https://"
								className={`mt-1 ${INPUT}`}
								value={draft[id]}
								disabled={saved === null}
								aria-invalid={invalid || undefined}
								aria-describedby={`${fieldId}-hint${invalid ? ` ${fieldId}-error` : ""}`}
								onChange={(e) => setDraft((d) => ({ ...d, [id]: e.target.value }))}
							/>
							{invalid && (
								<p id={`${fieldId}-error`} className="mt-1 text-1 text-red-11">
									Not an https:// address.
								</p>
							)}
						</div>
					);
				})}
			</div>
			<div className="mt-4 flex items-center gap-3">
				<button type="button" className={PRIMARY} disabled={busy || !changed || bad.length > 0} onClick={() => void save()}>
					{busy ? "Saving…" : "Save links"}
				</button>
				<output className={MUTED}>{status}</output>
			</div>
			{error && (
				<p role="alert" className="mt-3 text-2 text-red-11">
					{error}
				</p>
			)}
		</section>
	);
}
