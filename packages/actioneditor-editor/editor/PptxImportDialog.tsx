"use client";

/**
 * Open a PowerPoint as a video.
 *
 * Mounted once by the editor host. It opens when something asks for an import
 * (requestPptxImport: the template menu, a deck's button in Sources, a deck in
 * the address), reads the deck, asks which slides, what size and how long per
 * slide, builds the template with every item its own clip, says what did not
 * come in as itself, and opens the new template.
 *
 * Files the deck draws are kept where the person's files go: uploaded to their
 * storage when signed in, kept on this computer for a guest (under the new
 * template's id, so its save and the sweeps know them).
 */

import { Dialog, DialogContent, DialogTitle } from "@actioneditor/ui";
import { FileUp, Loader2, Presentation } from "lucide-react";
import { useTranslations } from "use-intl";
import type React from "react";
import { useCallback, useEffect, useRef, useState } from "react";
import type { PptxScenes } from "@/lib/doc-parse/pptx-scene";
import { getEditorHost } from "@/packages/editor-host";
import {
	convertPptxDeck,
	isPptxFile,
	markPptxImportReady,
	PPTX_IMPORT_EVENT,
	type PptxImportProgress,
	type PptxImportRequest,
	type PptxSizeChoice,
	type PptxSourceRef,
	pptxVideoSize,
	readPptxDeck,
	templateNameForDeck,
} from "@/lib/template/pptx-import";
import { defaultVideoSize, type PptxImportResult } from "@/lib/template/pptx-to-template";
import type { LocalLibraryEntry } from "../services/local-projects";
import { pptxImportStore } from "../services/pptx-import-store";

type T = ReturnType<typeof useTranslations<"pptxImport">>;

type SizeChoice = PptxSizeChoice;

type Stage =
	| { kind: "closed" }
	| { kind: "pick" }
	| { kind: "loading"; line: string }
	| { kind: "options"; deck: PptxScenes; fileName: string }
	| { kind: "converting"; line: string }
	| {
			kind: "done";
			result: PptxImportResult;
			name: string;
			local: { id: string; media: LocalLibraryEntry[] } | null;
	  }
	| { kind: "opening" };

type ImportAsNew = (
	edit: Record<string, unknown>,
	name?: string,
	local?: { id: string; media: LocalLibraryEntry[] },
) => Promise<void>;
type UploadBlob = (blob: Blob, filename: string, contentType: string) => Promise<string>;

function hostHook<F>(name: string): F | undefined {
	if (typeof window === "undefined") return undefined;
	return (window as unknown as Record<string, unknown>)[name] as F | undefined;
}

function progressLine(p: PptxImportProgress, t: T): string {
	if (p.phase === "reading") return t("reading", { slide: p.slide, total: p.total });
	if (p.phase === "building") return t("building", { slide: p.slide, total: p.total });
	return t("storing", { count: p.stored });
}

const NOTE_CODES = new Set([
	"chart_picture",
	"chart_left_out",
	"diagram_picture",
	"diagram_left_out",
	"object_left_out",
	"picture_format",
	"shape_unread",
	"table_style",
	"linked_media",
	"animations",
	"shape_approximated",
	"picture_frame_shape",
	"media_missing",
]);

/** The report as short lines: one per note, same notes on one slide said once. */
function reportLines(result: PptxImportResult, t: T): string[] {
	const seen = new Set<string>();
	const lines: string[] = [];
	for (const n of result.notes) {
		if (!NOTE_CODES.has(n.code)) continue;
		const key = `${n.slide}|${n.item ?? ""}|${n.code}`;
		if (seen.has(key)) continue;
		seen.add(key);
		lines.push(t(`notes.${n.code}` as never, { slide: n.slide, item: n.item ?? "" } as never));
	}
	for (const f of result.fontsReplaced) lines.push(t("fontReplaced", { from: f.from, to: f.to }));
	if (result.hiddenSkipped > 0) lines.push(t("hiddenSkipped", { count: result.hiddenSkipped }));
	return lines;
}

const MAX_LINES = 40;

export const PptxImportDialog: React.FC<{
	/** A deck the editor's address asked for. */
	initialSource?: PptxSourceRef | null;
	/** Fetches a deck from HighLevel or app storage (the host's; the editor package cannot reach it). */
	fetchRemote?: (source: PptxSourceRef) => Promise<File>;
}> = ({ initialSource, fetchRemote }) => {
	const t = useTranslations("pptxImport");
	const [stage, setStage] = useState<Stage>({ kind: "closed" });
	const [error, setError] = useState<string | null>(null);
	const [from, setFrom] = useState(1);
	const [to, setTo] = useState(1);
	const [includeHidden, setIncludeHidden] = useState(false);
	const [size, setSize] = useState<SizeChoice>("deck");
	const [seconds, setSeconds] = useState(5);
	const inputRef = useRef<HTMLInputElement>(null);
	const busyRef = useRef(false);

	const loadFile = useCallback(
		async (file: File) => {
			setError(null);
			if (!isPptxFile(file.name, file.type)) {
				setStage({ kind: "pick" });
				setError(t("notPptx"));
				return;
			}
			setStage({ kind: "loading", line: t("opening", { name: file.name }) });
			try {
				const deck = await readPptxDeck(await file.arrayBuffer(), (p) =>
					setStage({ kind: "loading", line: progressLine(p, t) }),
				);
				if (deck.slides.length === 0) throw new Error(t("noSlides"));
				setFrom(1);
				setTo(deck.slides.length);
				setIncludeHidden(false);
				setSize("deck");
				setSeconds(5);
				setStage({ kind: "options", deck, fileName: file.name });
			} catch (err) {
				setStage({ kind: "pick" });
				setError(t("readFailed", { message: err instanceof Error ? err.message : String(err) }));
			}
		},
		[t],
	);

	const loadSource = useCallback(
		async (source: PptxSourceRef) => {
			setError(null);
			setStage({ kind: "loading", line: t("downloading", { name: source.name }) });
			try {
				let file: File | null = null;
				if (source.provider === "Local" && source.fileId) {
					const { getLocalFile } = await import("../services/local-sources");
					file = await getLocalFile(source.fileId);
				} else if (fetchRemote) {
					file = await fetchRemote(source);
				}
				if (!file) throw new Error(t("fileGone"));
				await loadFile(file);
			} catch (err) {
				setStage({ kind: "pick" });
				setError(t("readFailed", { message: err instanceof Error ? err.message : String(err) }));
			}
		},
		[fetchRemote, loadFile, t],
	);

	// Listen for requests while mounted; a page without this dialog links into the editor instead.
	useEffect(() => {
		const onRequest = (event: Event) => {
			if (busyRef.current) return;
			const req = (event as CustomEvent<PptxImportRequest>).detail ?? {};
			if (req.file) void loadFile(req.file);
			else if (req.source) void loadSource(req.source);
			else {
				setError(null);
				setStage({ kind: "pick" });
			}
		};
		window.addEventListener(PPTX_IMPORT_EVENT, onRequest);
		markPptxImportReady(true);
		return () => {
			window.removeEventListener(PPTX_IMPORT_EVENT, onRequest);
			markPptxImportReady(false);
		};
	}, [loadFile, loadSource]);

	useEffect(() => {
		if (initialSource) void loadSource(initialSource);
	}, [initialSource, loadSource]);

	const busy = stage.kind === "loading" || stage.kind === "converting" || stage.kind === "opening";
	busyRef.current = busy;

	const convert = async (deck: PptxScenes, fileName: string) => {
		setError(null);
		const { store, local } = pptxImportStore({
			guest: !getEditorHost().storage.account,
			upload: hostHook<UploadBlob>("__mediaEditorUploadBlob"),
		});
		const dims = pptxVideoSize(deck, size);
		setStage({ kind: "converting", line: t("starting") });
		try {
			const result = await convertPptxDeck(deck, {
				width: dims.width,
				height: dims.height,
				slideSeconds: seconds,
				slides: { from: Math.min(from, to), to: Math.max(from, to) },
				includeHidden,
				store,
				onProgress: (p) => setStage({ kind: "converting", line: progressLine(p, t) }),
			});
			if (result.scenes.length === 0) throw new Error(t("noSlidesChosen"));
			setStage({ kind: "done", result, name: templateNameForDeck(fileName), local });
		} catch (err) {
			setStage({ kind: "options", deck, fileName });
			setError(t("buildFailed", { message: err instanceof Error ? err.message : String(err) }));
		}
	};

	const open = async (done: Extract<Stage, { kind: "done" }>) => {
		const importAsNew = hostHook<ImportAsNew>("__mediaEditorImportAsNewTemplate");
		if (!importAsNew) {
			setError(t("cannotOpen"));
			return;
		}
		setStage({ kind: "opening" });
		try {
			await importAsNew(done.result.edit, done.name, done.local ?? undefined);
		} catch (err) {
			setStage(done);
			setError(t("openFailed", { message: err instanceof Error ? err.message : String(err) }));
		}
	};

	const close = () => {
		if (busy) return;
		setStage({ kind: "closed" });
		setError(null);
	};

	if (stage.kind === "closed") return null;

	const buttonClass =
		"flex items-center gap-1.5 px-2.5 py-1.5 rounded-md bg-primary text-primary-foreground text-11px font-medium hover:bg-primary/90 disabled:opacity-60 disabled:cursor-not-allowed";
	const quietClass =
		"px-2.5 py-1.5 rounded-md text-11px text-text-secondary hover:text-text-primary hover:bg-background-tertiary disabled:opacity-60";
	const inputClass =
		"w-16 px-1.5 py-1 rounded border border-border bg-background-secondary text-11px text-text-primary disabled:opacity-60";

	return (
		<Dialog open onOpenChange={(o) => !o && close()}>
			<DialogContent className="max-w-md p-4 space-y-3">
				<DialogTitle className="flex items-center gap-2 text-2 font-bold text-text-primary tracking-tight">
					<Presentation size={16} className="text-primary shrink-0" />
					{t("title")}
				</DialogTitle>

				{stage.kind === "pick" ? (
					<>
						<p className="text-11px text-text-secondary">{t("intro")}</p>
						<input
							ref={inputRef}
							type="file"
							accept=".pptx,application/vnd.openxmlformats-officedocument.presentationml.presentation"
							className="hidden"
							onChange={(e) => {
								const file = e.target.files?.[0];
								e.target.value = "";
								if (file) void loadFile(file);
							}}
						/>
						<button type="button" onClick={() => inputRef.current?.click()} className={buttonClass}>
							<FileUp size={12} />
							{t("chooseFile")}
						</button>
					</>
				) : null}

				{stage.kind === "loading" || stage.kind === "converting" || stage.kind === "opening" ? (
					<p className="flex items-center gap-2 text-11px text-text-secondary" aria-live="polite">
						<Loader2 size={12} className="animate-spin shrink-0" />
						{stage.kind === "opening" ? t("openingTemplate") : stage.line}
					</p>
				) : null}

				{stage.kind === "options" ? (
					<OptionsForm
						t={t}
						deck={stage.deck}
						fileName={stage.fileName}
						from={from}
						to={to}
						includeHidden={includeHidden}
						size={size}
						seconds={seconds}
						inputClass={inputClass}
						onFrom={setFrom}
						onTo={setTo}
						onIncludeHidden={setIncludeHidden}
						onSize={setSize}
						onSeconds={setSeconds}
					/>
				) : null}

				{stage.kind === "done" ? <Report t={t} result={stage.result} /> : null}

				{error ? (
					<p className="text-10px text-red-11" role="alert">
						{error}
					</p>
				) : null}

				<div className="flex items-center justify-end gap-1.5 pt-1">
					<button type="button" disabled={busy} onClick={close} className={quietClass}>
						{t("cancel")}
					</button>
					{stage.kind === "options" ? (
						<button type="button" onClick={() => void convert(stage.deck, stage.fileName)} className={buttonClass}>
							{t("convert")}
						</button>
					) : null}
					{stage.kind === "done" ? (
						<button type="button" onClick={() => void open(stage)} className={buttonClass}>
							{t("open")}
						</button>
					) : null}
				</div>
			</DialogContent>
		</Dialog>
	);
};

const OptionsForm: React.FC<{
	t: T;
	deck: PptxScenes;
	fileName: string;
	from: number;
	to: number;
	includeHidden: boolean;
	size: SizeChoice;
	seconds: number;
	inputClass: string;
	onFrom: (n: number) => void;
	onTo: (n: number) => void;
	onIncludeHidden: (v: boolean) => void;
	onSize: (s: SizeChoice) => void;
	onSeconds: (n: number) => void;
}> = ({ t, deck, fileName, from, to, includeHidden, size, seconds, inputClass, ...on }) => {
	const total = deck.slides.length;
	const hidden = deck.slides.filter((s) => s.hidden).length;
	const deckSize = defaultVideoSize(deck);
	const clamp = (n: number) => Math.min(total, Math.max(1, Math.round(n) || 1));
	return (
		<div className="space-y-3">
			<p className="text-11px text-text-secondary truncate">
				{t("deckSummary", { name: fileName, count: total, hidden })}
			</p>
			<fieldset className="space-y-1">
				<legend className="text-11px font-medium text-text-primary">{t("slides")}</legend>
				<div className="flex items-center gap-2 text-11px text-text-secondary">
					<label className="flex items-center gap-1">
						{t("from")}
						<input
							type="number"
							min={1}
							max={total}
							value={from}
							onChange={(e) => on.onFrom(clamp(Number(e.target.value)))}
							className={inputClass}
						/>
					</label>
					<label className="flex items-center gap-1">
						{t("to")}
						<input
							type="number"
							min={1}
							max={total}
							value={to}
							onChange={(e) => on.onTo(clamp(Number(e.target.value)))}
							className={inputClass}
						/>
					</label>
				</div>
				{hidden > 0 ? (
					<label className="flex items-center gap-2 text-11px text-text-primary cursor-pointer">
						<input type="checkbox" checked={includeHidden} onChange={(e) => on.onIncludeHidden(e.target.checked)} />
						{t("includeHidden", { count: hidden })}
					</label>
				) : null}
			</fieldset>
			<label className="block space-y-1">
				<span className="block text-11px font-medium text-text-primary">{t("size")}</span>
				<select
					value={size}
					onChange={(e) => on.onSize(e.target.value as SizeChoice)}
					className="w-full px-1.5 py-1 rounded border border-border bg-background-secondary text-11px text-text-primary"
				>
					<option value="deck">{t("sizeDeck", deckSize)}</option>
					<option value="landscape">{t("sizeLandscape")}</option>
					<option value="vertical">{t("sizeVertical")}</option>
					<option value="square">{t("sizeSquare")}</option>
				</select>
				{size !== "deck" ? <span className="block text-10px text-text-muted">{t("letterboxHint")}</span> : null}
			</label>
			<label className="block space-y-1">
				<span className="block text-11px font-medium text-text-primary">{t("seconds")}</span>
				<input
					type="number"
					min={1}
					max={120}
					step={0.5}
					value={seconds}
					onChange={(e) => on.onSeconds(Math.min(120, Math.max(1, Number(e.target.value) || 5)))}
					className={inputClass}
				/>
				<span className="block text-10px text-text-muted">{t("secondsHint")}</span>
			</label>
		</div>
	);
};

const Report: React.FC<{ t: T; result: PptxImportResult }> = ({ t, result }) => {
	const lines = reportLines(result, t);
	const clips = result.scenes.reduce((n, s) => n + s.items.length, 0);
	return (
		<div className="space-y-2">
			<p className="text-11px text-text-primary">{t("built", { scenes: result.scenes.length, clips })}</p>
			{lines.length === 0 ? (
				<p className="text-11px text-text-secondary">{t("allClean")}</p>
			) : (
				<>
					<p className="text-11px font-medium text-text-primary">{t("reportTitle")}</p>
					<ul className="max-h-48 overflow-y-auto space-y-0.5 text-10px text-text-secondary list-disc pl-4">
						{lines.slice(0, MAX_LINES).map((line, i) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: a fixed list of lines
							<li key={i}>{line}</li>
						))}
					</ul>
					{lines.length > MAX_LINES ? (
						<p className="text-10px text-text-muted">{t("moreLines", { count: lines.length - MAX_LINES })}</p>
					) : null}
				</>
			)}
			<p className="text-10px text-text-muted">{t("directorHint")}</p>
		</div>
	);
};

export default PptxImportDialog;
