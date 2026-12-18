import { Link2, RefreshCw, Trash2 } from "lucide-react";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { addGuestShareFiles, checkGuestShareLink, type GuestManifest } from "../services/guest-share-links";
import { type ConnectOffer, type ConnectOfferProvider, connectOffer } from "@/lib/storage/connect-offer";
import { onStorageChanged, openConnectTab } from "@/lib/storage/connect-tab";

/**
 * Paste a Google Drive, Dropbox or S3 shared link and add its media.
 * Two steps, like source_add_folder: Check reads the link and says what would
 * be added; Add adds it.
 *
 * - Signed in: POST /api/share-links links the files in place (they stay in
 *   the owner's folder, nothing counts against storage), and the saved links
 *   are listed underneath with Remove. A link only its owner's account can
 *   read (needs_connection) offers that provider's Connect, or Settings for
 *   keys (lib/storage/connect-offer.ts), in a new tab. When that sign-in
 *   connects, the link is checked again by itself.
 * - Guest: this tab or the desktop app reads the link and puts the files on
 *   This computer (services/guest-share-links.ts); nothing reaches our server.
 */

/** Fired on window after files are added or removed, so open library lists reload. */
export const LIBRARY_MEDIA_CHANGED = "ae:library-media-changed";

interface Manifest {
	providerLabel: string;
	title: string;
	fileCount: number;
	totalBytes: number;
	alreadyInLibrary: number;
	truncated: boolean;
	skipped: Array<{ name: string; reason: string }>;
	/** Read from the provider's public pages, not its API: the list may be incomplete. */
	bestEffort?: boolean;
}

interface SavedLink {
	id: string;
	providerLabel: string;
	title: string | null;
	url: string;
	fileCount: number;
	lastError: string | null;
}

function formatBytes(n: number): string {
	if (n >= 1e9) return `${(n / 1e9).toFixed(1)} GB`;
	if (n >= 1e6) return `${(n / 1e6).toFixed(1)} MB`;
	if (n >= 1e3) return `${Math.round(n / 1e3)} KB`;
	return `${n} B`;
}

export const ShareLinkAdd: React.FC<{ guest?: boolean }> = ({ guest = false }) => {
	const t = useTranslations("pipelineSources.shareLinkAdd");
	const [url, setUrl] = useState("");
	const [password, setPassword] = useState("");
	const [needsPassword, setNeedsPassword] = useState(false);
	const [recursive, setRecursive] = useState(true);
	const [busy, setBusy] = useState(false);
	const [progress, setProgress] = useState<string | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [manifest, setManifest] = useState<Manifest | null>(null);
	const [guestManifest, setGuestManifest] = useState<GuestManifest | null>(null);
	const [done, setDone] = useState<string | null>(null);
	const [saved, setSaved] = useState<SavedLink[] | null>(null);
	const [removing, setRemoving] = useState<string | null>(null);
	const [offer, setOffer] = useState<ConnectOffer | null>(null);

	const loadSaved = useCallback(async () => {
		if (guest) return;
		try {
			const res = await fetch("/api/share-links", { credentials: "same-origin" });
			if (!res.ok) return;
			const data = (await res.json()) as { links?: SavedLink[] };
			setSaved(data.links ?? []);
		} catch {
			// The list is a convenience; adding still works without it.
		}
	}, [guest]);

	useEffect(() => {
		void loadSaved();
	}, [loadSaved]);

	// After a Connect offered here succeeds (in its own tab), check the link again.
	const offerRef = useRef<ConnectOffer | null>(null);
	offerRef.current = offer;
	const recheckRef = useRef<() => void>(() => {});
	useEffect(
		() =>
			onStorageChanged(
				() => {},
				(r) => {
					if (r.result === "connected" && offerRef.current?.kind === "sign_in") recheckRef.current();
				},
			),
		[],
	);

	function reset() {
		setManifest(null);
		setGuestManifest(null);
		setError(null);
		setOffer(null);
	}

	/** After a needs_connection error: what this site lets the person connect for that provider. */
	async function loadOffer(provider: string | undefined) {
		try {
			const res = await fetch("/api/storage/connections", { credentials: "same-origin" });
			if (!res.ok) return;
			const data = (await res.json()) as { providers?: ConnectOfferProvider[] };
			setOffer(connectOffer(data.providers ?? [], provider));
		} catch {
			// The error text still says to connect; the button is a shortcut.
		}
	}

	async function checkGuest() {
		const m = await checkGuestShareLink(url.trim(), { recursive });
		setGuestManifest(m);
		setManifest({
			providerLabel: m.providerLabel,
			title: m.title,
			fileCount: m.files.length,
			totalBytes: m.totalBytes,
			alreadyInLibrary: 0,
			truncated: m.truncated,
			skipped: m.skipped,
			bestEffort: m.bestEffort,
		});
	}

	async function addGuest() {
		if (!guestManifest) return;
		const r = await addGuestShareFiles(url.trim(), guestManifest, (n, total) => setProgress(t("progress", { n, total })));
		setManifest(null);
		setGuestManifest(null);
		setDone(r.via === "desktop" ? t("guestSavedDesktop", { count: r.added }) : t("guestAddedThisComputer", { count: r.added }));
		if (r.failed.length) {
			setError(
				t("notAdded", {
					count: r.failed.length,
					list: `${r.failed
						.slice(0, 3)
						.map((f) => `${f.name} (${f.reason})`)
						.join(", ")}${r.failed.length > 3 ? "…" : ""}`,
				}),
			);
		} else setUrl("");
	}

	async function send(confirm: boolean) {
		if (!url.trim()) return;
		setBusy(true);
		setError(null);
		setDone(null);
		setOffer(null);
		try {
			if (guest) {
				if (confirm) await addGuest();
				else await checkGuest();
				return;
			}
			const res = await fetch("/api/share-links", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ url: url.trim(), password: password || undefined, recursive, confirm }),
			});
			const data = (await res.json().catch(() => ({}))) as Manifest & {
				error?: string;
				code?: string;
				provider?: string;
				added?: unknown[];
			};
			if (!res.ok) {
				if (data.code === "password") setNeedsPassword(true);
				if (data.code === "needs_connection") void loadOffer(data.provider);
				setManifest(null);
				setError(data.error || `HTTP ${res.status}`);
				return;
			}
			if (confirm) {
				setManifest(null);
				setDone(t("linked", { count: data.added?.length ?? 0, title: data.title }));
				setUrl("");
				setPassword("");
				setNeedsPassword(false);
				window.dispatchEvent(new CustomEvent(LIBRARY_MEDIA_CHANGED));
				void loadSaved();
			} else {
				setManifest(data);
			}
		} catch (e) {
			setError(e instanceof Error ? e.message : t("couldNotRead"));
		} finally {
			setBusy(false);
			setProgress(null);
		}
	}

	recheckRef.current = () => void send(false);

	async function remove(link: SavedLink) {
		setRemoving(link.id);
		setError(null);
		try {
			const res = await fetch(`/api/share-links?id=${encodeURIComponent(link.id)}`, { method: "DELETE", credentials: "same-origin" });
			const data = (await res.json().catch(() => ({}))) as { error?: string; removedFiles?: number };
			if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
			setDone(
				link.title
					? t("removed", { title: link.title, count: data.removedFiles ?? 0 })
					: t("removedUntitled", { count: data.removedFiles ?? 0 }),
			);
			window.dispatchEvent(new CustomEvent(LIBRARY_MEDIA_CHANGED));
			await loadSaved();
		} catch (e) {
			setError(e instanceof Error ? e.message : t("couldNotRemove"));
		} finally {
			setRemoving(null);
		}
	}

	return (
		<div className="space-y-1.5" data-tour="share-link-add">
			<div className="flex gap-1.5">
				<input
					type="url"
					value={url}
					onChange={(e) => {
						setUrl(e.target.value);
						reset();
					}}
					onKeyDown={(e) => {
						if (e.key === "Enter") void send(false);
					}}
					placeholder={guest ? t("placeholderGuest") : t("placeholder")}
					className="min-w-0 flex-1 rounded-md border border-border bg-background-tertiary px-2 py-1.5 text-11px text-text-primary placeholder:text-text-muted focus:outline-none focus:border-accent-8/60"
				/>
				<button
					type="button"
					onClick={() => void send(false)}
					disabled={busy || !url.trim()}
					className="inline-flex items-center gap-1 rounded-md border border-border bg-background-tertiary px-2.5 py-1.5 text-11px text-text-secondary hover:text-text-primary disabled:opacity-60"
				>
					{busy && !manifest ? <RefreshCw size={12} className="animate-spin" /> : <Link2 size={12} />}
					{t("check")}
				</button>
			</div>
			{needsPassword && !guest && (
				<input
					type="password"
					value={password}
					onChange={(e) => setPassword(e.target.value)}
					placeholder={t("linkPassword")}
					className="w-full rounded-md border border-border bg-background-tertiary px-2 py-1.5 text-11px text-text-primary"
				/>
			)}
			<label className="flex items-center gap-1.5 text-10px text-text-muted">
				<input type="checkbox" checked={recursive} onChange={(e) => setRecursive(e.target.checked)} />
				{t("includeSubfolders")}
			</label>
			{error && <p className="text-10px text-red-11">{error}</p>}
			{offer && !guest && (
				<div className="flex flex-wrap items-center gap-x-2 gap-y-1" data-share-link-connect>
					<a
						href={offer.href}
						target="_blank"
						rel="noopener"
						onClick={(e) => {
							if (offer.kind === "sign_in" && openConnectTab(offer.href)) e.preventDefault();
						}}
						className="inline-flex items-center gap-1 rounded-md bg-accent-9 px-2.5 py-1 text-11px text-white hover:bg-accent-10"
					>
						{offer.kind === "sign_in" ? t("connectProvider", { provider: offer.label }) : t("addKeysInSettings", { provider: offer.label })}
					</a>
					<span className="text-10px text-text-muted">{t("connectThenCheck")}</span>
				</div>
			)}
			{done && <p className="text-10px text-emerald-11">{done}</p>}
			{manifest && (
				<div className="rounded-md border border-border bg-background-tertiary p-2 space-y-1.5">
					<p className="text-11px text-text-secondary">
						{t.rich("manifestOn", {
							title: manifest.title,
							provider: manifest.providerLabel,
							strong: (chunks) => <span className="text-text-primary">{chunks}</span>,
						})}{" "}
						{t("mediaFiles", { count: manifest.fileCount })}
						{manifest.totalBytes > 0 ? ` (${formatBytes(manifest.totalBytes)})` : ""}
						{manifest.alreadyInLibrary > 0 ? t("alreadyAdded", { count: manifest.alreadyInLibrary }) : ""}
						{manifest.truncated ? t("morePastBatch") : ""}.
					</p>
					{manifest.skipped.length > 0 && (
						<p className="text-10px text-text-muted">
							{t("skipped", { count: manifest.skipped.length })}{" "}
							{manifest.skipped
								.slice(0, 3)
								.map((s) => `${s.name} (${s.reason})`)
								.join(", ")}
							{manifest.skipped.length > 3 ? "…" : ""}
						</p>
					)}
					{manifest.bestEffort && <p className="text-10px text-amber-11">{t("bestEffortNote")}</p>}
					<p className="text-10px text-text-muted">
						{guest
							? t("guestNote")
							: t("signedInNote")}
					</p>
					<button
						type="button"
						onClick={() => void send(true)}
						disabled={busy || manifest.fileCount === 0}
						className="inline-flex items-center gap-1 rounded-md bg-accent-9 px-2.5 py-1 text-11px text-white hover:bg-accent-10 disabled:opacity-60"
					>
						{busy ? <RefreshCw size={12} className="animate-spin" /> : null}
						{progress ? t("adding", { progress }) : t("addFiles", { count: manifest.fileCount })}
					</button>
				</div>
			)}
			{!guest && saved && saved.length > 0 && (
				<div className="space-y-1 pt-1" data-share-links-saved>
					<p className="text-10px font-semibold text-text-muted uppercase tracking-wider">{t("sharedLinks")}</p>
					{saved.map((l) => (
						<div key={l.id} className="flex items-center gap-1.5 rounded-md border border-border bg-background-tertiary px-2 py-1">
							<div className="min-w-0 flex-1">
								<p className="truncate text-11px text-text-primary" title={l.url}>
									{l.title || l.url}
								</p>
								<p className="text-10px text-text-muted">
									{l.providerLabel} · {t("files", { count: l.fileCount })}
									{l.lastError ? <span className="text-amber-11"> · {t("lastReadFailed")}</span> : null}
								</p>
							</div>
							<button
								type="button"
								onClick={() => void remove(l)}
								disabled={removing === l.id}
								title={t("removeTitle")}
								className="shrink-0 rounded p-1 text-text-muted hover:text-red-11 disabled:opacity-60"
							>
								{removing === l.id ? <RefreshCw size={12} className="animate-spin" /> : <Trash2 size={12} />}
							</button>
						</div>
					))}
				</div>
			)}
		</div>
	);
};
