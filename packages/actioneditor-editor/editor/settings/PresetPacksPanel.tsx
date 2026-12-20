import type React from "react";
import { isClaudeArtifact } from "@/lib/llm/backends/claude-plan-backend";
import { useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AlertCircle, CheckCircle2, Puzzle, Trash2 } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@actioneditor/ui";
import { addPresetPack, removePresetPack, replacePresetPack } from "@/lib/presets/installed-packs";
import { listInstalledPresetPacks, onPresetPacksChanged } from "@/lib/presets/pack";
import {
	findReplacedPresetPack,
	PRESET_PACK_MAX_MEGABYTES,
	type PresetPackSummary,
	presetPackFileTooLarge,
	reviewPresetPackFile,
	summarizePresetPack,
} from "@/lib/presets/pack-review";

/** A small pack to try the screen with (third-party/assets.json, `preset-pack-sample`). */
// The Claude artifact is served under a folder of its own: the site's root is not its root.
const samplePack = () => (isClaudeArtifact() ? "samples/preset-pack-sample.json" : "/samples/preset-pack-sample.json");

const BADGE = "inline-flex items-center gap-1 rounded border border-border px-1.5 py-0.5 text-1 text-text-secondary";

/** A pack file that passed the check and waits for Install or Cancel. */
interface Review {
	/** The file's text: what is installed is parsed from it again. */
	text: string;
	summary: PresetPackSummary;
}

/** The families of a pack, each with its count and names: the first few, or all of them. */
const FamilyList: React.FC<{ summary: PresetPackSummary; all?: boolean }> = ({ summary, all = false }) => {
	const t = useTranslations("editorSettings.presetPacks");
	return (
	<ul className="space-y-1" data-preset-pack-families>
		{summary.families.map((f) => (
			<li key={f.family} className="text-1 text-text-secondary break-words" data-preset-pack-family={f.family}>
				<span className="font-medium text-text-primary">
					{t(`families.${f.family}`)} ({f.count})
				</span>{" "}
				{(all ? f.names : f.sample).join(", ")}
				{!all && f.more > 0 ? ` ${t("names.more", { count: f.more })}` : ""}
			</li>
		))}
	</ul>
	);
};

/**
 * Settings → Preset packs: add a pack file, see what is in it before it is
 * installed, and remove one. Packs are kept in this browser's (or the desktop
 * app's) own storage by lib/presets/installed-packs.ts, so the tab needs no
 * account and a guest has it too. Nothing is uploaded: the file is read here.
 *
 * A pack a plugin added is listed too, without Remove: it goes when the plugin
 * is switched off (Settings → Plugins).
 *
 * The open pickers follow by themselves: each reads its family's registry
 * through `usePresetList`, which is told when a pack goes in or out.
 */
export const PresetPacksPanel: React.FC = () => {
	const t = useTranslations("editorSettings.presetPacks");
	const packs = useSyncExternalStore(onPresetPacksChanged, listInstalledPresetPacks, listInstalledPresetPacks);
	const installed = useMemo(() => packs.map((pack) => summarizePresetPack(pack)), [packs]);

	const [review, setReview] = useState<Review | null>(null);
	const [error, setError] = useState<string | null>(null);
	const [notice, setNotice] = useState<string | null>(null);
	const [removing, setRemoving] = useState<PresetPackSummary | null>(null);
	const [dragging, setDragging] = useState(false);
	const inputId = useId();
	const hintId = useId();
	const reviewTitleId = useId();
	const reviewRef = useRef<HTMLElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);

	// Asked of the installed list as it is now: a plugin may add or take out a pack while the review is open.
	const replaces = useMemo(() => (review ? findReplacedPresetPack(review.summary, packs) : null), [review, packs]);

	// The review appears below the file control; a keyboard or screen-reader user is taken to it.
	useEffect(() => {
		if (review) reviewRef.current?.focus();
	}, [review]);

	const openFile = useCallback(
		async (file: File | undefined) => {
			if (!file) return;
			setNotice(null);
			setReview(null);
			// Before the file is read: a huge one is never loaded into memory.
			if (presetPackFileTooLarge(file.size)) {
				setError(t("errors.tooLarge", { size: PRESET_PACK_MAX_MEGABYTES }));
				return;
			}
			let text: string;
			try {
				text = await file.text();
			} catch {
				setError(t("errors.unreadable"));
				return;
			}
			const checked = reviewPresetPackFile(text, listInstalledPresetPacks());
			if (!checked.ok) {
				// The parser's own sentence: it names the field that is wrong.
				if (checked.reason === "invalid") setError(checked.error);
				else if (checked.reason === "too-large") setError(t("errors.tooLarge", { size: PRESET_PACK_MAX_MEGABYTES }));
				else setError(t("errors.pluginOwner"));
				return;
			}
			setError(null);
			setReview({ text, summary: checked.summary });
		},
		[t],
	);

	const install = useCallback(() => {
		if (!review) return;
		const replacing = findReplacedPresetPack(review.summary, listInstalledPresetPacks()) !== null;
		const done = replacing ? replacePresetPack(review.text) : addPresetPack(review.text);
		if (!done.ok) {
			setError(done.error);
			return;
		}
		setReview(null);
		setError(null);
		inputRef.current?.focus();
		const name = done.pack.name;
		setNotice(
			!done.persisted
				? t("notice.notSaved", { name })
				: replacing
					? t("notice.replaced", { name, version: done.pack.version })
					: t("notice.installed", { name }),
		);
	}, [review, t]);

	// Back to the control the review came from, which is where focus was.
	const cancelReview = useCallback(() => {
		setReview(null);
		inputRef.current?.focus();
	}, []);

	const confirmRemove = useCallback(() => {
		if (!removing) return;
		const gone = removePresetPack(removing.id);
		setRemoving(null);
		if (gone) {
			setError(null);
			setNotice(t("notice.removed", { name: removing.name }));
		} else {
			setNotice(null);
			setError(t("errors.gone"));
		}
	}, [removing, t]);

	const hasFiles = (e: React.DragEvent) => Array.from(e.dataTransfer.types).includes("Files");

	return (
		// Dropping a file is a second way in; the file control below is the labelled, keyboard one.
		// biome-ignore lint/a11y/noStaticElementInteractions: see above
		// biome-ignore lint/a11y/noNoninteractiveElementInteractions: see above
		<div
			className={`space-y-6 pb-4 rounded-md ${dragging ? "outline outline-2 outline-primary outline-offset-4" : ""}`}
			data-preset-packs-panel
			onDragOver={(e) => {
				if (!hasFiles(e)) return;
				e.preventDefault();
				e.dataTransfer.dropEffect = "copy";
				setDragging(true);
			}}
			onDragLeave={(e) => {
				if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
			}}
			onDrop={(e) => {
				if (!hasFiles(e)) return;
				e.preventDefault();
				setDragging(false);
				void openFile(e.dataTransfer.files[0]);
			}}
		>
			<div className="space-y-3">
				<div>
					<h3 className="text-2 font-medium text-text-primary">{t("title")}</h3>
					<p className="text-1 text-text-muted mt-0.5">{t("intro")}</p>
				</div>

				<div className="space-y-1.5">
					<h4 className="text-2 font-medium text-text-primary">{t("add.title")}</h4>
					<label htmlFor={inputId} className="block text-1 text-text-secondary">
						{t("add.choose")}
					</label>
					<input
						ref={inputRef}
						id={inputId}
						type="file"
						accept=".json,application/json"
						aria-describedby={hintId}
						className="block max-w-full text-1 text-text-secondary file:mr-2 file:cursor-pointer file:rounded-md file:border file:border-solid file:border-border file:bg-background file:px-2.5 file:py-1 file:text-1 file:text-text-primary"
						data-preset-packs-file
						onChange={(e) => {
							const file = e.target.files?.[0];
							// Cleared so the same file can be chosen again after a fix.
							e.target.value = "";
							void openFile(file);
						}}
					/>
					<p id={hintId} className="text-1 text-text-muted">
						{dragging ? t("add.drop") : t("add.hint", { size: PRESET_PACK_MAX_MEGABYTES })} {t("add.local")}
					</p>
					<p className="text-1">
						<a href={samplePack()} download className="text-primary underline underline-offset-2" data-preset-packs-sample>
							{t("add.sample")}
						</a>
					</p>
				</div>

				{error ? (
					<p role="alert" className="flex items-start gap-1.5 text-1 text-error break-words" data-preset-packs-error>
						<AlertCircle size={14} className="mt-0.5 shrink-0" aria-hidden="true" />
						{error}
					</p>
				) : null}
				{notice ? (
					<p role="status" className="flex items-start gap-1.5 text-1 text-text-primary break-words" data-preset-packs-notice>
						<CheckCircle2 size={14} className="mt-0.5 shrink-0 text-emerald-9" aria-hidden="true" />
						{notice}
					</p>
				) : null}

				{review ? (
					<section
						ref={reviewRef}
						tabIndex={-1}
						aria-labelledby={reviewTitleId}
						className="rounded-md border border-border bg-background-secondary p-3 space-y-3 outline-none"
						data-preset-packs-review={review.summary.id}
					>
						<h4 id={reviewTitleId} className="text-2 font-medium text-text-primary break-words">
							{t("review.title", { name: review.summary.name })}
						</h4>
						{review.summary.description ? <p className="text-1 text-text-secondary break-words">{review.summary.description}</p> : null}
						<dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-0.5 text-1">
							<dt className="text-text-muted">{t("review.id")}</dt>
							<dd className="text-text-primary break-all">{review.summary.id}</dd>
							<dt className="text-text-muted">{t("review.version")}</dt>
							<dd className="text-text-primary">{review.summary.version}</dd>
							<dt className="text-text-muted">{t("review.author")}</dt>
							<dd className="text-text-primary break-words">{review.summary.author}</dd>
						</dl>
						<div className="space-y-1.5">
							<p className="text-1 text-text-secondary">{t("review.total", { count: review.summary.total })}</p>
							<FamilyList summary={review.summary} />
						</div>
						{replaces ? (
							<p className="text-1 text-text-primary break-words" data-preset-packs-replaces>
								{t("review.replaces", { name: replaces.name, from: replaces.from, to: replaces.to })} {t("review.replaceKeeps")}
							</p>
						) : null}
						<div className="flex flex-wrap justify-end gap-2">
							<Button variant="outline" size="sm" onClick={cancelReview} data-preset-packs-cancel>
								{t("review.cancel")}
							</Button>
							<Button size="sm" onClick={install} data-preset-packs-install>
								{replaces ? t("review.replace", { from: replaces.from, to: replaces.to }) : t("review.install")}
							</Button>
						</div>
					</section>
				) : null}
			</div>

			<div className="h-px bg-border" />

			<div className="space-y-3">
				<h3 className="text-2 font-medium text-text-primary">{t("installed.title")}</h3>
				{installed.length === 0 ? (
					<p className="text-2 text-text-secondary" data-preset-packs-empty>
						{t("installed.empty")}
					</p>
				) : (
					<ul className="space-y-3" data-preset-packs-list>
						{installed.map((pack) => (
							<li
								key={pack.id}
								className="rounded-md border border-border bg-background-secondary p-3 space-y-2"
								data-preset-pack={pack.id}
								data-preset-pack-from-plugin={pack.fromPlugin ? "" : undefined}
							>
								<div className="flex flex-wrap items-start justify-between gap-2">
									<div className="min-w-0 flex-1 basis-48">
										<h4 className="text-2 font-medium text-text-primary break-words">{pack.name}</h4>
										<p className="text-1 text-text-muted mt-0.5 break-words">
											{pack.fromPlugin ? t("installed.metaPlugin", { version: pack.version }) : t("installed.meta", { version: pack.version, author: pack.author })}
											{" · "}
											{t("installed.count", { count: pack.total })}
										</p>
										<p className="text-1 text-text-muted break-all">{pack.id}</p>
									</div>
									{pack.fromPlugin ? (
										<span className={BADGE} data-preset-pack-plugin-badge>
											<Puzzle size={12} aria-hidden="true" />
											{t("installed.fromPlugin", { name: pack.name })}
										</span>
									) : (
										<Button
											variant="outline"
											size="sm"
											className="shrink-0"
											aria-label={t("installed.removeNamed", { name: pack.name })}
											onClick={() => setRemoving(pack)}
											data-preset-pack-remove
										>
											<Trash2 size={14} className="mr-1.5" aria-hidden="true" />
											{t("installed.remove")}
										</Button>
									)}
								</div>
								{pack.fromPlugin ? <p className="text-1 text-text-secondary">{t("installed.pluginHint")}</p> : null}
								{pack.description ? <p className="text-1 text-text-secondary break-words">{pack.description}</p> : null}
								<FamilyList summary={pack} />
								{pack.families.some((f) => f.more > 0) ? (
									<details className="text-1">
										<summary className="cursor-pointer text-text-secondary">{t("names.all")}</summary>
										<div className="mt-1.5">
											<FamilyList summary={pack} all />
										</div>
									</details>
								) : null}
							</li>
						))}
					</ul>
				)}
			</div>

			<Dialog open={removing !== null} onOpenChange={(open) => !open && setRemoving(null)}>
				<DialogContent className="sm:max-w-md bg-background">
					<DialogHeader>
						<DialogTitle>{t("removeDialog.title", { name: removing?.name ?? "" })}</DialogTitle>
						<DialogDescription>{t("removeDialog.body")}</DialogDescription>
					</DialogHeader>
					<DialogFooter>
						<Button variant="outline" size="sm" onClick={() => setRemoving(null)}>
							{t("removeDialog.cancel")}
						</Button>
						{/* Not the destructive variant: its red under white text is below 4.5:1 in both themes (PluginsPanel does the same). */}
						<Button size="sm" onClick={confirmRemove} data-preset-pack-remove-confirm>
							{t("removeDialog.confirm")}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
};
