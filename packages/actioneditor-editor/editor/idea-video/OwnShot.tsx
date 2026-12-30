"use client";

/** What a shot shows when it is not a drawn picture: the person's own photo or clip, chosen from their files or from the websites on the pipeline. */
import { Button } from "@actioneditor/ui";
import { Loader2 } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { aboutSeconds, clipLasts, type Own, type Ratio, type Shot, spareSide } from "@/lib/business/idea-video";
import { shownFileName } from "../library-file-kind";
import { LibraryFilePicker } from "../LibraryFilePicker";
import { copySitePicture, NotCopied, openOwn, readSite, type Site, type SitePicture, UnreadableFile } from "./own-file";

const LABEL = "text-1 font-medium text-text-secondary";

/** `focus` as a place on the side that is cropped. */
export const shownAt = (own: Own, ratio: Ratio): string => {
	const side = spareSide(own, ratio);
	const at = `${Math.round(own.focus * 100)}%`;
	return side === "x" ? `${at} 50%` : side === "y" ? `50% ${at}` : "50% 50%";
};

/** The chosen photo or clip as the video shows it. */
export function OwnPreview({ own, ratio }: { own: Own; ratio: Ratio }) {
	const video = useRef<HTMLVideoElement>(null);
	const from = own.from ?? 0;
	useEffect(() => {
		if (video.current) video.current.currentTime = from;
	}, [from]);
	const look = { style: { aspectRatio: ratio.replace(":", "/"), objectPosition: shownAt(own, ratio) }, className: "max-h-56 w-full rounded-md object-cover" };
	return own.kind === "clip" ? (
		<video ref={video} src={own.url} aria-label={own.name} muted playsInline preload="metadata" onLoadedMetadata={(e) => (e.currentTarget.currentTime = from)} {...look} />
	) : (
		<img src={own.url} alt={own.name} {...look} />
	);
}

export function OwnShot({ n, kind, shot, ratio, sites, onSites, onOwn }: { n: number; kind: Own["kind"]; shot: Shot; ratio: Ratio; /** Null: still loading. */ sites: Site[] | null; onSites: () => Promise<void>; onOwn: (own: Own) => void }) {
	const t = useTranslations("clientPlans.video.own");
	const id = useId();
	const [open, setOpen] = useState<"files" | "site" | null>(null);
	const [busy, setBusy] = useState(false);
	const [problem, setProblem] = useState("");
	const own = shot.own?.kind === kind ? shot.own : undefined;

	async function choose(get: () => Promise<{ url: string; name: string }>) {
		setBusy(true);
		setProblem("");
		try {
			onOwn(await openOwn(kind, await get()));
			setOpen(null);
		} catch (err) {
			console.warn("[idea-video] own file:", err);
			setProblem(err instanceof UnreadableFile ? t("unreadable", { name: err.message }) : err instanceof NotCopied ? t("notCopied") : t("failed", { problem: err instanceof Error ? err.message : String(err) }));
		} finally {
			setBusy(false);
		}
	}

	const side = own ? spareSide(own, ratio) : null;
	const need = aboutSeconds(shot.line);
	const last = own?.seconds ? Math.max(0, own.seconds - 0.5) : 0;
	return (
		<div className="flex flex-col gap-2">
			<div className="flex flex-wrap gap-2">
				<Button size="sm" variant="outline" disabled={busy} aria-expanded={open === "files"} aria-label={t(kind === "clip" ? "chooseClipFor" : "choosePhotoFor", { n })} onClick={() => setOpen(open === "files" ? null : "files")}>
					{t(kind === "clip" ? "chooseClip" : "choosePhoto")}
				</Button>
				{kind === "photo" ? (
					<Button size="sm" variant="outline" disabled={busy} aria-expanded={open === "site"} aria-label={t("fromSiteFor", { n })} onClick={() => setOpen(open === "site" ? null : "site")}>
						{t("fromSite")}
					</Button>
				) : null}
			</div>
			{open === "files" ? (
				<LibraryFilePicker embedded multiple={false} title={t(kind === "clip" ? "chooseClip" : "choosePhoto")} accept={[kind === "clip" ? "video" : "image"]} onClose={() => setOpen(null)} onPick={([file]) => (file ? choose(async () => ({ url: file.url, name: shownFileName(file.name) })) : undefined)} />
			) : null}
			{open === "site" ? <SitePictures sites={sites} busy={busy} onSites={onSites} onPick={(site, picture) => void choose(() => copySitePicture(site, picture))} /> : null}
			<div role="status" className="text-1 text-text-secondary empty:hidden">
				{busy ? (
					<span className="flex items-center gap-2">
						<Loader2 size={14} aria-hidden className="animate-spin" />
						{t("opening")}
					</span>
				) : own ? null : (
					t("untilChosen")
				)}
			</div>
			{problem ? (
				<p role="alert" className="text-1 text-red-11">
					{problem}
				</p>
			) : null}
			{own ? (
				<>
					<p className="break-words text-1 text-text-primary">{own.name}</p>
					{own.kind === "clip" && last > 0 ? (
						<div className="flex flex-col gap-1">
							<label htmlFor={`${id}-from`} className={LABEL}>
								{t("startsAt", { at: (own.from ?? 0).toFixed(1), of: (own.seconds ?? 0).toFixed(1) })}
							</label>
							<input id={`${id}-from`} type="range" min={0} max={last} step={0.1} value={own.from ?? 0} onChange={(e) => onOwn({ ...own, from: Number(e.target.value) })} className="w-full" />
						</div>
					) : null}
					{side ? (
						<div className="flex flex-col gap-1">
							<label htmlFor={`${id}-focus`} className={LABEL}>
								{t(side === "x" ? "partAcross" : "partDown")}
							</label>
							<input id={`${id}-focus`} type="range" min={0} max={1} step={0.01} value={own.focus} onChange={(e) => onOwn({ ...own, focus: Number(e.target.value) })} className="w-full" />
						</div>
					) : null}
					{own.kind === "clip" ? (
						<p className={`text-1 ${clipLasts(own, need) ? "text-text-secondary" : "text-amber-11"}`} role={clipLasts(own, need) ? undefined : "status"}>
							{clipLasts(own, need) ? t("silent") : t("maybeShort", { need: need.toFixed(1), left: ((own.seconds ?? 0) - (own.from ?? 0)).toFixed(1) })}
						</p>
					) : null}
				</>
			) : null}
		</div>
	);
}

function SitePictures({ sites, busy, onSites, onPick }: { sites: Site[] | null; busy: boolean; onSites: () => Promise<void>; onPick: (site: string, picture: SitePicture) => void }) {
	const t = useTranslations("clientPlans.video.own");
	const [reading, setReading] = useState<string | null>(null);
	const [problem, setProblem] = useState("");
	const [gone, setGone] = useState<ReadonlySet<string>>(new Set());

	async function read(site: Site) {
		setReading(site.id);
		setProblem("");
		try {
			await readSite(site.id);
		} catch (err) {
			setProblem(err instanceof Error ? err.message : String(err));
		}
		await onSites().catch(() => {});
		setReading(null);
	}

	if (!sites) return <p role="status" className="text-1 text-text-secondary">{t("loadingSites")}</p>;
	if (!sites.length) return <p className="text-1 text-text-secondary">{t("noSite")}</p>;
	return (
		<div className="flex flex-col gap-3 rounded-md border border-border p-2">
			{sites.map((site) => {
				const pictures = site.pictures.filter((p) => !gone.has(p.url));
				return (
					<section key={site.id} className="flex flex-col gap-2" aria-label={site.url}>
						<p className="break-all text-1 font-medium text-text-primary">{site.url}</p>
						{pictures.length ? (
							<ul className="grid max-h-64 grid-cols-3 gap-2 overflow-y-auto sm:grid-cols-4">
								{pictures.map((p, i) => (
									<li key={p.url}>
										<button type="button" disabled={busy} aria-label={t("usePicture", { n: i + 1, page: p.page })} onClick={() => onPick(site.id, p)} className="block w-full overflow-hidden rounded-md border border-border hover:border-primary disabled:opacity-60">
											{/* biome-ignore lint/a11y/noNoninteractiveElementInteractions: onError only takes out a picture that does not load */}
											<img src={p.hosted ?? p.url} alt="" loading="lazy" referrerPolicy="no-referrer" onError={() => setGone((was) => new Set([...was, p.url]))} className="aspect-square w-full object-cover" />
										</button>
									</li>
								))}
							</ul>
						) : (
							<p className="text-1 text-text-secondary">{t(site.read ? "noPictures" : "notRead")}</p>
						)}
						<div>
							<Button size="sm" variant="outline" disabled={busy || reading !== null} onClick={() => void read(site)}>
								{reading === site.id ? <Loader2 size={14} aria-hidden className="animate-spin" /> : null}
								{t(site.read ? "readAgain" : "read")}
							</Button>
						</div>
						<p role="status" className="text-1 text-text-secondary empty:hidden">
							{reading === site.id ? t("reading") : ""}
						</p>
						{reading === null && (problem || site.error) ? (
							<p role="alert" className="break-words text-1 text-red-11">
								{problem || site.error}
							</p>
						) : null}
					</section>
				);
			})}
		</div>
	);
}
