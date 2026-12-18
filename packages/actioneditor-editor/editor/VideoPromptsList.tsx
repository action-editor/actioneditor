"use client";
/**
 * The video window's Prompts list (lib/video/prompt-history.ts): the motion prompts the person's clips
 * were made from, newest first, with the seed each drew with and the clips themselves. A video's
 * prompt goes into a Storyline scene card rather than one prompt box, so a row offers Copy prompt;
 * Use seed fills the seed box Storyline and Street Interview share. Signed-in accounts only: a
 * guest's clips never reach our server.
 */
import { ChevronDown, ChevronRight, History } from "lucide-react";
import { useCallback, useState } from "react";
import { useTranslations } from "use-intl";
import type { VideoPromptRow } from "@/lib/video/prompt-history";
import { getEditorHost } from "@/packages/editor-host";
import { useGenerateVideoStore } from "../stores/generate-video-store";
import { toast } from "../stores/notification-store";

export function VideoPromptsList() {
	const t = useTranslations("generate.video.prompts");
	const setSeedText = useGenerateVideoStore((s) => s.setSeedText);
	const [open, setOpen] = useState(false);
	const [rows, setRows] = useState<VideoPromptRow[] | null>(null);
	const [error, setError] = useState<string | null>(null);

	const load = useCallback(async () => {
		setError(null);
		try {
			const res = await fetch("/api/ai-content/video-prompts", { credentials: "include", cache: "no-store" });
			const body = (await res.json().catch(() => ({}))) as { history?: VideoPromptRow[]; error?: string };
			if (!res.ok) throw new Error(body.error || t("failed"));
			setRows(body.history ?? []);
		} catch (e) {
			setError(e instanceof Error ? e.message : t("failed"));
		}
	}, [t]);

	if (!getEditorHost().libraries.account) return null;

	const toggle = () => {
		const next = !open;
		setOpen(next);
		if (next) void load();
	};

	const copy = async (prompt: string) => {
		try {
			await navigator.clipboard.writeText(prompt);
			toast.success(t("copied"));
		} catch {
			toast.error(t("copyFailed"));
		}
	};

	return (
		<div className="rounded-lg border border-border" data-tour="generate-video-prompts">
			<button
				type="button"
				onClick={toggle}
				aria-expanded={open}
				className="w-full flex items-center gap-1.5 px-3 py-2 text-11px font-medium text-text-primary"
			>
				{open ? <ChevronDown size={12} /> : <ChevronRight size={12} />}
				<History size={12} className="text-text-muted" />
				{t("title")}
				{rows ? <span className="ml-auto text-10px text-text-muted">{t("count", { count: rows.length })}</span> : null}
			</button>
			{open ? (
				<div className="px-3 pb-3 space-y-2">
					{error ? (
						<p role="alert" className="text-10px text-red-11">
							{error}
						</p>
					) : rows === null ? (
						<p className="text-10px text-text-muted">{t("loading")}</p>
					) : rows.length === 0 ? (
						<p className="text-10px text-text-muted">{t("empty")}</p>
					) : (
						<ul className="space-y-1.5 max-h-64 overflow-y-auto">
							{rows.map((row) => (
								<li key={row.id} className="rounded-lg bg-background px-2 py-1.5 space-y-1">
									<p className="text-11px text-text-primary line-clamp-2" title={row.prompt}>
										{row.prompt}
									</p>
									<p className="text-9px text-text-muted tabular-nums">
										{row.kind ? t(`kinds.${row.kind}`) : t("kinds.clip")}
										{row.seed ? ` · ${t("seed", { seed: String(row.seed) })}` : ""}
										{` · ${new Date(row.createdAt).toLocaleDateString()}`}
									</p>
									<div className="flex flex-wrap items-center gap-1.5">
										<button
											type="button"
											onClick={() => void copy(row.prompt)}
											className="rounded border border-border px-2 py-0.5 text-10px text-text-primary"
										>
											{t("copy")}
										</button>
										{row.seed ? (
											<button
												type="button"
												onClick={() => {
													setSeedText(String(row.seed));
													toast.success(t("seedSet", { seed: String(row.seed) }));
												}}
												className="rounded border border-border px-2 py-0.5 text-10px text-text-primary"
											>
												{t("useSeed")}
											</button>
										) : null}
										{row.outputs.map((out, i) => (
											<a
												key={out.url}
												href={out.url}
												target="_blank"
												rel="noopener noreferrer"
												className="text-10px text-primary underline underline-offset-2"
											>
												{t("clip", { n: i + 1 })}
											</a>
										))}
									</div>
								</li>
							))}
						</ul>
					)}
				</div>
			) : null}
		</div>
	);
}
