"use client";

/**
 * Export → Account Data… and the toolbar's Import: everything this browser
 * keeps for the person (templates, media, This computer files, pipelines,
 * avatars, voices, settings…), out to one zip file and back in. It is
 * how work moves between the site, another browser, the desktop app and the
 * Claude artifact, whose storage nothing else can reach.
 *
 * The groups are services/account-data/catalog.ts; the reading and writing is
 * services/account-data/browser-store.ts, loaded when the window opens.
 * Signed in, the export also carries what is saved under the account on our
 * server (services/account-data/server-data.ts), and the import can write
 * that back to the signed-in account. The account menu's "Export my data"
 * opens this window with only that ticked (`preset="server"`).
 */

import { Button, Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@actioneditor/ui";
import { Database, FileUp, Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { ACCOUNT_DATA_CATEGORIES, type AccountDataCategoryId } from "../services/account-data/catalog";
import { ACCOUNT_DATA_ACCEPT, ACCOUNT_DATA_EXTENSION, AccountDataFileError } from "../services/account-data/file-format";
import type { AccountDataPreview, ImportReport } from "../services/account-data/browser-store";
import { saveBlobToComputer } from "../services/save-to-computer";
import { toast } from "../stores/notification-store";

export type AccountDataMode = "export" | "import";
/** "server": Choose items with only the account's data on our server ticked; a group's id: only that group. */
export type AccountDataPreset = "server" | AccountDataCategoryId;

type Scope = "all" | "noVideo" | "pick";

const loadStore = () => import("../services/account-data/browser-store");

const ALL_IDS = ACCOUNT_DATA_CATEGORIES.map((c) => c.id);

export function AccountDataDialog({
	mode,
	open,
	onOpenChange,
	preset,
}: {
	mode: AccountDataMode;
	open: boolean;
	onOpenChange: (open: boolean) => void;
	preset?: AccountDataPreset;
}) {
	const t = useTranslations("exportMenu.accountData");
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent className="max-w-lg max-h-[85vh] flex flex-col" data-account-data-dialog={mode}>
				<DialogHeader>
					<div className="flex items-center gap-3">
						<div className="w-10 h-10 rounded-lg bg-primary/10 flex items-center justify-center shrink-0">
							{mode === "export" ? (
								<Database size={20} className="text-primary" />
							) : (
								<FileUp size={20} className="text-primary" />
							)}
						</div>
						<div>
							<DialogTitle>{mode === "export" ? t("exportTitle") : t("importTitle")}</DialogTitle>
							<DialogDescription className="mt-1">
								{mode === "export" ? t("exportIntro") : t("importIntro")}
							</DialogDescription>
						</div>
					</div>
				</DialogHeader>
				{open && mode === "export" && <ExportBody preset={preset} onClose={() => onOpenChange(false)} />}
				{open && mode === "import" && <ImportBody onClose={() => onOpenChange(false)} />}
			</DialogContent>
		</Dialog>
	);
}

function CategoryRows({
	ids,
	counts,
	picked,
	onToggle,
	disabled,
}: {
	ids: AccountDataCategoryId[];
	counts: Partial<Record<AccountDataCategoryId, number>> | null;
	picked: Set<AccountDataCategoryId>;
	onToggle: (id: AccountDataCategoryId) => void;
	disabled?: boolean;
}) {
	const t = useTranslations("exportMenu.accountData");
	return (
		<div className="space-y-1" data-account-data-items>
			{ids.map((id) => {
				const count = counts?.[id];
				return (
					<label
						key={id}
						className="flex items-start gap-3 p-2 rounded-lg hover:bg-background-tertiary cursor-pointer"
						data-account-data-item={id}
					>
						<input
							type="checkbox"
							className="mt-1 accent-[var(--brand)]"
							checked={picked.has(id)}
							disabled={disabled}
							onChange={() => onToggle(id)}
						/>
						<span className="flex-1 min-w-0">
							<span className="block text-2 font-medium text-text-primary">{t(`categories.${id}.label`)}</span>
							<span className="block text-1 text-text-muted">{t(`categories.${id}.desc`)}</span>
						</span>
						<span className="text-1 text-text-muted whitespace-nowrap mt-0.5">
							{count === undefined ? (counts ? "" : t("counting")) : t("items", { count })}
						</span>
					</label>
				);
			})}
		</div>
	);
}

function useToggleSet<T>(initial: Iterable<T>) {
	const [set, setSet] = useState(() => new Set(initial));
	const toggle = (value: T) =>
		setSet((prev) => {
			const next = new Set(prev);
			if (next.has(value)) next.delete(value);
			else next.add(value);
			return next;
		});
	return [set, toggle, setSet] as const;
}

function ExportBody({ preset, onClose }: { preset?: AccountDataPreset; onClose: () => void }) {
	const t = useTranslations("exportMenu.accountData");
	const [scope, setScope] = useState<Scope>(preset ? "pick" : "noVideo");
	const [includeVideo, setIncludeVideo] = useState(false);
	const [counts, setCounts] = useState<Record<AccountDataCategoryId, number> | null>(null);
	const [picked, toggle] = useToggleSet<AccountDataCategoryId>(preset === "server" ? [] : preset ? [preset] : ALL_IDS);
	const [busy, setBusy] = useState<string | null>(null);
	// A guest, the desktop app and the Claude artifact have nothing on our server.
	const signedIn = getEditorHost().storage.account;
	const [pickServer, setPickServer] = useState(!preset || preset === "server");

	useEffect(() => {
		let live = true;
		void loadStore()
			.then((m) => m.countAccountData())
			.then((c) => live && setCounts(c))
			.catch(() => live && setCounts({} as Record<AccountDataCategoryId, number>));
		return () => {
			live = false;
		};
	}, []);

	const run = async () => {
		const categories = scope === "pick" ? ALL_IDS.filter((id) => picked.has(id)) : ALL_IDS;
		const includeServer = signedIn && (scope !== "pick" || pickServer);
		if (categories.length === 0 && !includeServer) {
			toast.error(t("nothingPicked"));
			return;
		}
		const withVideo = scope === "all" || (scope === "pick" && includeVideo);
		setBusy(t("exporting", { item: categories.length ? t(`categories.${categories[0]}.label`) : t("server.label") }));
		try {
			const { exportAccountData } = await loadStore();
			const { file, manifest } = await exportAccountData({ categories, includeVideo: withVideo, includeServer }, (step) =>
				setBusy(
					"packed" in step
						? t("packing", { percent: step.packed })
						: "server" in step
							? t("exportingServer", { item: step.server || t("server.label") })
							: t("exporting", { item: t(`categories.${step.category}.label`) }),
				),
			);
			const now = new Date();
			const stamp = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
			const saved = await saveBlobToComputer(file, `action-editor-data-${stamp}.${ACCOUNT_DATA_EXTENSION}`, { ask: true });
			if (saved === "cancelled") return;
			const notes = [
				manifest.leftOut.videos ? t("leftOutVideos", { count: manifest.leftOut.videos }) : "",
				manifest.leftOut.unreadableFiles ? t("leftOutUnreadable", { count: manifest.leftOut.unreadableFiles }) : "",
				manifest.leftOut.browserOnly ? t("leftOutBrowser", { count: manifest.leftOut.browserOnly }) : "",
				manifest.server?.error ? t("serverFailed") : "",
			].filter(Boolean);
			toast.success(t("saved"), notes.join(" ") || undefined);
			onClose();
		} catch (err) {
			console.error("[AccountData] export failed:", err);
			toast.error(t("exportFailed"), err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	const scopes: { id: Scope; label: string; desc: string }[] = [
		{ id: "all", label: t("scopeAll"), desc: t("scopeAllDesc") },
		{ id: "noVideo", label: t("scopeNoVideo"), desc: t("scopeNoVideoDesc") },
		{ id: "pick", label: t("scopePick"), desc: t("scopePickDesc") },
	];

	return (
		<>
			<div className="space-y-3 py-2 min-h-0 overflow-y-auto overscroll-contain">
				<div className="space-y-1" role="radiogroup">
					{scopes.map((s) => (
						<label
							key={s.id}
							className={`flex items-start gap-3 p-3 rounded-lg border cursor-pointer ${
								scope === s.id ? "border-primary/40 bg-primary/10" : "border-border hover:bg-background-tertiary"
							}`}
							data-account-data-scope={s.id}
						>
							<input
								type="radio"
								name="account-data-scope"
								className="mt-1 accent-[var(--brand)]"
								checked={scope === s.id}
								disabled={!!busy}
								onChange={() => setScope(s.id)}
							/>
							<span>
								<span className="block text-2 font-medium text-text-primary">{s.label}</span>
								<span className="block text-1 text-text-muted">{s.desc}</span>
							</span>
						</label>
					))}
				</div>
				{scope === "pick" && (
					<div className="space-y-2 pl-1">
						<label className="flex items-center gap-3 p-2 rounded-lg bg-background-tertiary cursor-pointer">
							<input
								type="checkbox"
								className="accent-[var(--brand)]"
								checked={includeVideo}
								disabled={!!busy}
								onChange={(e) => setIncludeVideo(e.target.checked)}
							/>
							<span className="text-2 text-text-primary">{t("includeVideo")}</span>
						</label>
						{signedIn && (
							<label
								className="flex items-start gap-3 p-2 rounded-lg hover:bg-background-tertiary cursor-pointer"
								data-account-data-item="server"
							>
								<input
									type="checkbox"
									className="mt-1 accent-[var(--brand)]"
									checked={pickServer}
									disabled={!!busy}
									onChange={(e) => setPickServer(e.target.checked)}
								/>
								<span className="flex-1 min-w-0">
									<span className="block text-2 font-medium text-text-primary">{t("server.label")}</span>
									<span className="block text-1 text-text-muted">{t("server.desc")}</span>
								</span>
							</label>
						)}
						<CategoryRows ids={ALL_IDS} counts={counts} picked={picked} onToggle={toggle} disabled={!!busy} />
					</div>
				)}
			</div>
			<div className="flex items-center gap-3 pt-2">
				{busy && (
					<span className="flex-1 flex items-center gap-2 text-1 text-text-muted min-w-0">
						<Loader2 size={14} className="animate-spin shrink-0" />
						<span className="truncate">{busy}</span>
					</span>
				)}
				<div className={`flex gap-3 ${busy ? "" : "flex-1 justify-end"}`}>
					<Button variant="outline" onClick={onClose} disabled={!!busy}>
						{t("cancel")}
					</Button>
					<Button onClick={() => void run()} disabled={!!busy} data-account-data-run>
						{t("export")}
					</Button>
				</div>
			</div>
		</>
	);
}

function ImportBody({ onClose }: { onClose: () => void }) {
	const t = useTranslations("exportMenu.accountData");
	const inputRef = useRef<HTMLInputElement>(null);
	const [preview, setPreview] = useState<AccountDataPreview | null>(null);
	const [picked, toggle, setPicked] = useToggleSet<AccountDataCategoryId>([]);
	const [busy, setBusy] = useState<string | null>(null);
	const [report, setReport] = useState<ImportReport | null>(null);
	const signedIn = getEditorHost().storage.account;
	const [pickServer, setPickServer] = useState(true);

	const choose = async (file: File | undefined) => {
		if (!file) return;
		setReport(null);
		try {
			const { previewAccountData } = await loadStore();
			const next = await previewAccountData(file);
			setPreview(next);
			setPicked(new Set(ALL_IDS.filter((id) => (next.counts[id] ?? 0) > 0)));
		} catch (err) {
			setPreview(null);
			// The format's own reasons are in English: the title says it in the person's language.
			if (!(err instanceof AccountDataFileError)) console.error("[AccountData] reading the file failed:", err);
			toast.error(t("notAFile"));
		}
	};

	const run = async () => {
		if (!preview) return;
		const categories = ALL_IDS.filter((id) => picked.has(id));
		const server = signedIn && pickServer && preview.serverRecords > 0;
		if (categories.length === 0 && !server) {
			toast.error(t("nothingPicked"));
			return;
		}
		setBusy(t("importing", { item: categories.length ? t(`categories.${categories[0]}.label`) : t("server.label") }));
		try {
			const { importAccountData } = await loadStore();
			const result = await importAccountData(
				preview,
				categories,
				(step) =>
					setBusy(
						"server" in step
							? t("importingServer", { item: step.server })
							: t("importing", { item: t(`categories.${step.category}.label`) }),
					),
				{ server },
			);
			setReport(result);
		} catch (err) {
			console.error("[AccountData] import failed:", err);
			toast.error(t("importFailed"), err instanceof Error ? err.message : String(err));
		} finally {
			setBusy(null);
		}
	};

	if (report) {
		const total = Object.values(report.imported).reduce((n, c) => n + (c ?? 0), 0);
		return (
			<>
				<div className="space-y-2 py-2" data-account-data-report>
					<p className="text-2 text-text-primary">{t("importDone", { count: total })}</p>
					{report.failed > 0 && <p className="text-1 text-amber-11">{t("importFailedRows", { count: report.failed })}</p>}
					{report.skippedStores.length > 0 && (
						<p className="text-1 text-amber-11">{t("importSkipped", { stores: report.skippedStores.join(", ") })}</p>
					)}
					{report.server && (
						<p className="text-2 text-text-primary" data-account-data-server-report>
							{t("serverImported", { count: report.server.imported })}
						</p>
					)}
					{report.server && report.server.skipped > 0 && (
						<p className="text-1 text-amber-11">{t("serverSkipped", { count: report.server.skipped })}</p>
					)}
					{report.server && report.server.failed > 0 && (
						<p className="text-1 text-amber-11">{t("serverFailedRows", { count: report.server.failed })}</p>
					)}
					{report.serverError && (
						<p className="text-1 text-amber-11">
							{report.serverError === "signedOut" ? t("serverSignedOut") : t("serverImportFailed")}
						</p>
					)}
					<p className="text-1 text-text-muted">{t("reloadHint")}</p>
				</div>
				<div className="flex justify-end gap-3 pt-2">
					<Button variant="outline" onClick={onClose}>
						{t("close")}
					</Button>
					<Button onClick={() => window.location.reload()}>{t("reload")}</Button>
				</div>
			</>
		);
	}

	// Only what the file holds: an exported group that was empty has nothing to bring in.
	const ids = preview ? ALL_IDS.filter((id) => (preview.counts[id] ?? 0) > 0) : [];
	return (
		<>
			<div className="space-y-3 py-2 min-h-0 overflow-y-auto overscroll-contain">
				<input
					ref={inputRef}
					type="file"
					accept={ACCOUNT_DATA_ACCEPT}
					className="hidden"
					data-account-data-file
					onChange={(e) => {
						void choose(e.target.files?.[0]);
						e.target.value = "";
					}}
				/>
				<Button variant="outline" className="w-full" disabled={!!busy} onClick={() => inputRef.current?.click()}>
					<FileUp size={14} className="mr-2" />
					{t("chooseFile")}
				</Button>
				{preview && (
					<>
						{!preview.manifest.includesVideo && <p className="text-1 text-text-muted">{t("noVideoInFile")}</p>}
						{preview.serverRecords > 0 && !signedIn && (
							<p className="text-1 text-text-muted" data-account-data-server-note>
								{t("serverNeedsSignIn", { count: preview.serverRecords })}
							</p>
						)}
						{preview.serverRecords > 0 && signedIn && (
							<label
								className="flex items-start gap-3 p-2 rounded-lg hover:bg-background-tertiary cursor-pointer"
								data-account-data-item="server"
							>
								<input
									type="checkbox"
									className="mt-1 accent-[var(--brand)]"
									checked={pickServer}
									disabled={!!busy}
									onChange={(e) => setPickServer(e.target.checked)}
								/>
								<span className="flex-1 min-w-0">
									<span className="block text-2 font-medium text-text-primary">{t("server.importLabel")}</span>
									<span className="block text-1 text-text-muted">{t("server.importDesc")}</span>
								</span>
								<span className="text-1 text-text-muted whitespace-nowrap mt-0.5">
									{t("items", { count: preview.serverRecords })}
								</span>
							</label>
						)}
						<CategoryRows ids={ids} counts={preview.counts} picked={picked} onToggle={toggle} disabled={!!busy} />
					</>
				)}
			</div>
			<div className="flex items-center gap-3 pt-2">
				{busy && (
					<span className="flex-1 flex items-center gap-2 text-1 text-text-muted min-w-0">
						<Loader2 size={14} className="animate-spin shrink-0" />
						<span className="truncate">{busy}</span>
					</span>
				)}
				<div className={`flex gap-3 ${busy ? "" : "flex-1 justify-end"}`}>
					<Button variant="outline" onClick={onClose} disabled={!!busy}>
						{t("cancel")}
					</Button>
					<Button onClick={() => void run()} disabled={!preview || !!busy} data-account-data-run>
						{t("import")}
					</Button>
				</div>
			</div>
		</>
	);
}
