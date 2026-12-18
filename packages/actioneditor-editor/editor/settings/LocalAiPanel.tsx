import React, { useCallback, useEffect, useState } from "react";
import { AlertCircle, CheckCircle2, Copy, Download, FolderOpen, HardDrive, Loader2, RefreshCw, Search, Trash2, Unlink, Wrench } from "lucide-react";
import { useTranslations } from "use-intl";
import { Button, Input, Label } from "@actioneditor/ui";
import { type DesktopLocalAiStatus, desktopBridge } from "@/lib/desktop/bridge";
import type { ChecklistRow } from "@/lib/desktop/comfy/checklist";
import { useUIStore } from "../../stores/ui-store";
import { LocalAiAccountJobs } from "./LocalAiAccountJobs";
import { LocalAiNodes } from "./LocalAiNodes";

/**
 * Settings → Local AI (desktop app only): AI images on the person's own
 * ComfyUI (the desktop ComfyUI plan, stage 1). Find or type the
 * ComfyUI, see per feature what is ready and what is missing, download the
 * missing model files, or let the app install a ComfyUI of its own (stage 2:
 * desktop/src/comfy-managed.ts). Once a row is ready the editor's Generate and Edit
 * image run on this computer (services/gpu-machine.ts localMachineFor), with
 * no nudity check (D3). Nothing here reaches our server, except the
 * signed-in switch that lets this computer take the account's own jobs
 * (LocalAiAccountJobs, stage 5).
 */

const GB = 2 ** 30;
const POLL_MS = 2000;

function gb(bytes: number): string {
	return (bytes / GB).toFixed(bytes >= 10 * GB ? 0 : 1);
}

export const LocalAiPanel: React.FC = () => {
	const t = useTranslations("gpuMachine.localAi");
	// A guest has no cloud AI pictures: the row says a free account adds them.
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const localAi = desktopBridge()?.localAi;
	const [state, setState] = useState<DesktopLocalAiStatus | null>(null);
	const [busy, setBusy] = useState(false);
	const [message, setMessage] = useState("");
	const [address, setAddress] = useState("127.0.0.1:8188");
	const [folder, setFolder] = useState("");
	const [found, setFound] = useState<{ origin: string; version: string | null }[] | null>(null);
	const [desktopFolder, setDesktopFolder] = useState<string | null>(null);
	/** Where Set up installs; null: the app's data folder (state.defaultFolder). */
	const [setupFolder, setSetupFolder] = useState<string | null>(null);
	const [confirmRemove, setConfirmRemove] = useState(false);
	const [note, setNote] = useState("");

	const refresh = useCallback(
		async (fresh = false) => {
			if (!localAi) return;
			const next = await localAi.status(fresh);
			if ("ok" in next) setMessage(next.error);
			else setState(next);
		},
		[localAi],
	);

	useEffect(() => {
		void refresh(true);
	}, [refresh]);

	// While a download, an install or a start runs, follow it.
	const managed = state?.managed ?? null;
	const downloading = Object.values(state?.downloads ?? {}).some((d) => !d.finished);
	const following = downloading || Boolean(managed?.installing || managed?.starting);
	useEffect(() => {
		if (!following) return;
		const timer = setInterval(() => void refresh(), POLL_MS);
		return () => clearInterval(timer);
	}, [following, refresh]);

	if (!localAi) {
		return <p className="text-1 text-text-muted pb-4">{t("desktopOnly")}</p>;
	}

	const run = async (work: () => Promise<unknown>) => {
		setBusy(true);
		setMessage("");
		try {
			await work();
		} finally {
			setBusy(false);
		}
	};

	const find = () =>
		run(async () => {
			const answer = await localAi.find();
			if ("ok" in answer) return setMessage(answer.error);
			setFound(answer.found);
			setDesktopFolder(answer.desktopFolder);
		});

	const connect = (origin: string) =>
		run(async () => {
			const answer = await localAi.connect(origin);
			if (!answer.ok) return setMessage(answer.error);
			setState(answer.status);
			setFound(null);
		});

	const setOn = (on: boolean) =>
		run(async () => {
			const answer = await localAi.setOn(on);
			if (!answer.ok) setMessage(answer.error);
			await refresh(true);
		});

	const disconnect = () =>
		run(async () => {
			await localAi.disconnect();
			setState(null);
			await refresh(true);
		});

	const saveFolder = () =>
		run(async () => {
			const answer = await localAi.setFolder(folder.trim());
			if (!answer.ok) return setMessage(answer.error);
			await refresh(true);
		});

	// A Mac too small for the Wan 14B (D13): the 5B here, or send those jobs elsewhere.
	const setSmallMac = (choice: "5b" | "cloud") =>
		run(async () => {
			const answer = await localAi.setSmallMac?.(choice);
			if (answer && !answer.ok) return setMessage(answer.error);
			await refresh(true);
		});

	const download = (featureId: string) =>
		run(async () => {
			const answer = await localAi.download(featureId);
			if (!answer.ok) return setMessage(answer.error);
			await refresh();
		});

	const setUp = () =>
		run(async () => {
			if (!localAi.setup) return;
			const answer = await localAi.setup(setupFolder ?? managed?.folder ?? null);
			if (!answer.ok) return setMessage(answer.error);
			await refresh(true);
		});

	const chooseFolder = () =>
		run(async () => {
			const answer = await localAi.chooseFolder?.();
			if (answer && !answer.ok) return setMessage(answer.error);
			if (answer?.folder) setSetupFolder(answer.folder);
		});

	// Two clicks, not a browser dialog: the first says what goes, the second deletes.
	const remove = () =>
		run(async () => {
			if (!confirmRemove) return setConfirmRemove(true);
			setConfirmRemove(false);
			const answer = await localAi.remove?.();
			if (answer && !answer.ok) return setMessage(answer.error);
			setState(null);
			await refresh(true);
		});

	const copyWorkflows = () =>
		run(async () => {
			setNote("");
			const answer = await localAi.copyWorkflows?.();
			if (!answer) return;
			if (!answer.ok) return setMessage(answer.error);
			const lines = [];
			if (answer.copied.length) lines.push(t("copy.done", { names: answer.copied.join(", ") }));
			for (const item of answer.skipped) lines.push(t("copy.skipped", { name: item.name, error: item.error }));
			setNote(lines.join(" "));
		});

	const stepText = (step: NonNullable<NonNullable<typeof managed>["step"]>): string =>
		step === "torch" ? t("setup.step.torch", { build: t(`setup.build.${managed?.torch ?? "cpu"}`) }) : t(`setup.step.${step}`);

	const memoryGb = state?.checklist?.memoryGb ?? null;
	const wanModel = state?.checklist?.wanModel ?? "14b";
	const rowText = (row: ChecklistRow): string => {
		switch (row.status) {
			case "ready":
				return t("status.ready");
			case "download":
				// A helper program (Upscale) is one download with no model files listed.
				return t("status.download", { gb: gb(row.downloadBytes), files: row.missingFiles.length || 1 });
			case "restart":
				return t("status.restart");
			case "update-comfy":
				return t("status.updateComfy", { nodes: row.missingNodes.slice(0, 3).join(", ") });
			case "install-nodes":
				return t("status.installNodes");
			default:
				return t(`${guest ? "reasonGuest" : "reason"}.${row.reason ?? "other"}`, { gb: memoryGb ?? 0 });
		}
	};

	// The app's own ComfyUI counts as connected while it starts, so the panel does not offer Find meanwhile.
	const connected = Boolean(state?.origin) || Boolean(managed?.starting && !managed.installing);
	const steps = ["uv", "python", "comfyui", "torch", "packages", "start"] as const;

	return (
		<div className="space-y-6 pb-4">
			<div className="space-y-2">
				<h3 className="text-2 font-medium text-text-primary flex items-center gap-2">
					<HardDrive size={14} /> {t("title")}
				</h3>
				<p className="text-1 text-text-muted">{t("intro")}</p>
			</div>

			{!connected && (
				<div className="space-y-3">
					<Button size="sm" onClick={find} disabled={busy}>
						{busy ? <Loader2 size={14} className="animate-spin" /> : <Search size={14} />} {t("find")}
					</Button>
					{found && found.length === 0 && (
						<p className="text-1 text-text-muted">{desktopFolder ? t("foundDesktopNotRunning") : t("foundNone")}</p>
					)}
					{found?.map((item) => (
						<div key={item.origin} className="flex items-center justify-between gap-2 rounded-md border border-border p-2">
							<span className="text-1">{t("foundAsk", { address: item.origin, version: item.version ?? "?" })}</span>
							<Button size="sm" onClick={() => void connect(item.origin)} disabled={busy}>
								{t("useIt")}
							</Button>
						</div>
					))}
					<div className="space-y-1">
						<Label htmlFor="local-ai-address">{t("addressLabel")}</Label>
						<div className="flex gap-2">
							<Input id="local-ai-address" value={address} onChange={(e) => setAddress(e.target.value)} placeholder="127.0.0.1:8188" />
							<Button size="sm" variant="outline" onClick={() => void connect(address)} disabled={busy || !address.trim()}>
								{t("connect")}
							</Button>
						</div>
						<p className="text-1 text-text-muted">{t("addressHint")}</p>
					</div>
					{localAi.setup && (
						<div className="space-y-2 rounded-md border border-border p-3">
							<p className="text-2 font-medium">{t("setup.title")}</p>
							<p className="text-1 text-text-muted">{t("setup.body")}</p>
							{managed?.installing ? (
								<p className="text-1 flex items-center gap-2" aria-live="polite">
									<Loader2 size={14} className="animate-spin" />
									{managed.step
										? t("setup.progress", { n: steps.indexOf(managed.step) + 1, total: steps.length, step: stepText(managed.step) })
										: t("setup.starting")}
									{managed.fraction !== null && ` ${Math.round(managed.fraction * 100)}%`}
								</p>
							) : (
								<>
									<p className="text-1 text-text-muted break-all">
										{t("setup.folder", { folder: setupFolder ?? managed?.folder ?? state?.defaultFolder ?? "" })}
									</p>
									<div className="flex flex-wrap gap-2">
										{localAi.chooseFolder && (
											<Button size="sm" variant="outline" onClick={chooseFolder} disabled={busy}>
												<FolderOpen size={14} /> {t("setup.chooseFolder")}
											</Button>
										)}
										<Button size="sm" onClick={setUp} disabled={busy}>
											<Wrench size={14} /> {managed?.error ? t("setup.retry") : t("setup.start")}
										</Button>
										{managed && localAi.remove && (
											<Button size="sm" variant="ghost" onClick={remove} disabled={busy}>
												<Trash2 size={14} /> {t("setup.remove")}
											</Button>
										)}
									</div>
									{managed?.error && <p className="text-1 text-error">{t("setup.failed", { error: managed.error })}</p>}
								</>
							)}
						</div>
					)}
				</div>
			)}

			{connected && state && (
				<div className="space-y-3">
					<div className="flex flex-wrap items-center gap-2 text-1">
						{state.up ? <CheckCircle2 size={14} className="text-success" /> : <AlertCircle size={14} className="text-warning" />}
						<span>
							{state.up
								? t("connectedTo", { address: state.origin ?? "", version: state.version ?? "?" })
								: managed?.starting
									? t("setup.starting")
									: t("notAnswering", { address: state.origin ?? "" })}
						</span>
						<Button size="sm" variant="ghost" onClick={() => void run(() => refresh(true))} disabled={busy} aria-label={t("refresh")}>
							<RefreshCw size={14} />
						</Button>
						<Button size="sm" variant="ghost" onClick={disconnect} disabled={busy}>
							<Unlink size={14} /> {t("disconnect")}
						</Button>
						{managed && !managed.installing && localAi.remove && (
							<Button size="sm" variant="ghost" onClick={remove} disabled={busy}>
								<Trash2 size={14} /> {t("setup.remove")}
							</Button>
						)}
					</div>
					{managed && <p className="text-1 text-text-muted break-all">{t("setup.managedBy", { folder: managed.folder })}</p>}
					{managed?.error && !state.up && <p className="text-1 text-error">{managed.error}</p>}
					{state.up && localAi.copyWorkflows && (
						<Button size="sm" variant="outline" onClick={copyWorkflows} disabled={busy}>
							<Copy size={14} /> {t("copy.button")}
						</Button>
					)}
					{note && <output className="block text-1 text-text-muted">{note}</output>}
					<label className="flex items-center gap-2 text-1">
						<input type="checkbox" checked={state.on} onChange={(e) => void setOn(e.target.checked)} disabled={busy} />
						{t("useForJobs")}
					</label>
					{state.onNetwork && <p className="text-1 text-warning">{t("onNetwork")}</p>}

					{state.checklist && wanModel !== "14b" && (
						<div className="rounded-md border border-border p-2 space-y-2">
							<p className="text-1 text-text-muted">
								{wanModel === "5b"
									? t("smallMac.on5b", { gb: memoryGb ?? 0 })
									: (memoryGb ?? 0) < 16
										? t("smallMac.tooSmall", { gb: memoryGb ?? 0 })
										: t(guest ? "smallMac.elsewhereGuest" : "smallMac.elsewhere", { gb: memoryGb ?? 0 })}
							</p>
							{localAi.setSmallMac && wanModel === "5b" && (
								<Button size="sm" variant="outline" onClick={() => void setSmallMac("cloud")} disabled={busy}>
									{t("smallMac.useElsewhere")}
								</Button>
							)}
							{localAi.setSmallMac && wanModel === "cloud" && (memoryGb ?? 0) >= 16 && (
								<Button size="sm" variant="outline" onClick={() => void setSmallMac("5b")} disabled={busy}>
									{t("smallMac.use5b")}
								</Button>
							)}
						</div>
					)}
					{state.checklist && (
						<ul className="space-y-2" aria-label={t("checklist")}>
							{state.checklist.rows.map((row) => {
								const rowDownloads = Object.values(state.downloads).filter((d) => d.feature === row.id);
								const active = rowDownloads.filter((d) => !d.finished);
								const failed = rowDownloads.find((d) => d.error);
								return (
									<li key={row.id} className="rounded-md border border-border p-2 space-y-1">
										<div className="flex items-center justify-between gap-2">
											<span className="text-2 font-medium">
												{t(`feature.${row.id}`)}
												{row.beta && <span className="ml-2 text-1 text-text-muted">{t("beta")}</span>}
											</span>
											{row.status === "download" && !active.length && (
												<Button size="sm" variant="outline" onClick={() => void download(row.id)} disabled={busy}>
													<Download size={14} /> {t("downloadButton")}
												</Button>
											)}
										</div>
										<p className="text-1 text-text-muted">{rowText(row)}</p>
										{row.model === "wan-5b" && <p className="text-1 text-text-muted">{t("smallMac.rowNote")}</p>}
										{row.slow && <p className="text-1 text-warning">{t("slow")}</p>}
										{active.map((d) => (
											<p key={d.file} className="text-1 text-text-muted">
												{t("downloading", { file: d.file.split("/").pop() ?? d.file, done: gb(d.done), total: gb(d.total) })}
											</p>
										))}
										{failed && <p className="text-1 text-error">{failed.error}</p>}
									</li>
								);
							})}
						</ul>
					)}

					{state.up && !state.modelPathsFile && (
						<div className="space-y-1">
							<Label htmlFor="local-ai-folder">{t("folderLabel")}</Label>
							<div className="flex gap-2">
								<Input id="local-ai-folder" value={folder} onChange={(e) => setFolder(e.target.value)} />
								<Button size="sm" variant="outline" onClick={saveFolder} disabled={busy || !folder.trim()}>
									{t("folderSave")}
								</Button>
							</div>
							<p className="text-1 text-text-muted">{t("folderHint")}</p>
						</div>
					)}
					{state.modelPathsFile && <p className="text-1 text-text-muted">{t("linkedThrough", { file: state.modelPathsFile })}</p>}
					{state.up && <LocalAiNodes localAi={localAi} />}
					{state.up && !guest && <LocalAiAccountJobs localAi={localAi} />}
				</div>
			)}

			{confirmRemove && managed && <output className="block text-1 text-warning">{t("setup.removeAsk", { folder: managed.folder })}</output>}
			{message && (
				<output className="block text-1 text-error">{message}</output>
			)}
		</div>
	);
};
