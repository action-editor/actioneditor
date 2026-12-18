"use client";

/**
 * The Publish section under a rendered video: accounts to post to, the copy
 * per platform (editable, regenerable), per-platform options, and the three
 * decisions: Approve, Post now, or a schedule. Every button is a tool call the
 * user chose; nothing here is decided by a model.
 */

import { Loader2, RefreshCw } from "lucide-react";
import { useState } from "react";
import { useTranslations } from "use-intl";
import type { PublishCard as PublishCardData, PublishCopy, PublishSchedule } from "@/lib/ai-director/turn";

export type PublishAction =
	| { kind: "toggle_account"; id: string }
	| { kind: "save_copy"; copy: PublishCopy }
	| { kind: "regenerate_copy"; platform: string }
	| { kind: "set_schedule"; schedule: PublishSchedule }
	| { kind: "approve" }
	| { kind: "post_now" }
	| { kind: "reject" }
	| { kind: "platform_settings"; platform: string; settings: Record<string, unknown> };

const inputClass =
	"w-full rounded border border-border bg-background-secondary px-1.5 py-1 text-1 text-text-primary focus:border-primary/60 focus:outline-none disabled:opacity-50";

const PRIVACY_PLATFORMS = new Set(["youtube", "tiktok", "instagram", "facebook"]);

function localInputValue(iso: string): string {
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "";
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function PublishCard({
	card,
	disabled,
	busy,
	onAction,
}: {
	card: PublishCardData;
	disabled?: boolean;
	/** A tool call from this card is running. */
	busy?: boolean;
	onAction: (action: PublishAction) => void;
}) {
	const t = useTranslations("tourHub.publish");
	const [drafts, setDrafts] = useState<Record<string, PublishCopy>>({});
	const [at, setAt] = useState(() => (card.schedule.mode === "at" ? localInputValue(card.schedule.at) : ""));
	const selected = card.accounts.filter((a) => a.selected);
	// A selected account whose service only posts now: no time can be picked for this post.
	const postsNowOnly = selected.filter((a) => a.canSchedule === false);
	const cannotScheduleNote = postsNowOnly.length > 0 ? t("cannotSchedule", { accounts: postsNowOnly.map((a) => a.name).join(", ") }) : null;
	// Every platform with copy shows its title and description, selected or
	// not, so the words are read before anything is approved.
	const platforms = [...new Set([...selected.map((a) => a.platform), ...card.copy.map((c) => c.platform)])];
	const done = card.status === "posted" || card.status === "rejected";
	const off = disabled || busy || done;
	const copyFor = (platform: string) => drafts[platform] ?? card.copy.find((c) => c.platform === platform) ?? { platform, title: "", description: "", tags: [], callToAction: "" };
	const edit = (platform: string, patch: Partial<PublishCopy>) => setDrafts((prev) => ({ ...prev, [platform]: { ...copyFor(platform), ...patch } }));
	const statusLabel =
		card.status === "posted" ? t("status.posted") : card.status === "scheduled" ? t("status.scheduled") : card.status === "approved" ? t("status.approved") : card.status === "rejected" ? t("status.rejected") : t("status.review");

	return (
		<div className="mt-2 w-full rounded-xl border border-border bg-background-tertiary p-2 text-1 text-text-primary">
			<div className="mb-2 flex items-baseline justify-between gap-2">
				<span className="font-semibold">{t("title")}</span>
				<span className="shrink-0 text-10px text-text-muted">
					{statusLabel}
					{` · ${card.qcPassed ? t("checksPassed") : t("checksPending")}`}
				</span>
			</div>
			{card.videos && card.videos.length > 0 && (
				<div className="mb-2 flex flex-wrap gap-2">
					{card.videos.map((v) => (
						<figure key={v.url} className="flex flex-col gap-0.5">
							{/* biome-ignore lint/a11y/useMediaCaption: the captions are burned into the render */}
							<video src={v.url} controls preload="metadata" playsInline className="max-h-56 max-w-full rounded-lg bg-black" />
							{(v.ratioId || v.title) && <figcaption className="text-10px text-text-muted">{[v.title, v.ratioId].filter(Boolean).join(" · ")}</figcaption>}
						</figure>
					))}
				</div>
			)}
			<div className="flex flex-col gap-1">
				<span className="text-10px font-medium text-text-secondary">{t("accounts")}</span>
				{card.accounts.length === 0 && (
					<p className="text-11px text-text-muted">
						{t("noAccounts")}{" "}
						{card.connectUrl && (
							<a href={card.connectUrl} target="_blank" rel="noreferrer" className="underline">
								{t("connectOne")}
							</a>
						)}
					</p>
				)}
				<div className="flex flex-wrap gap-1">
					{card.accounts.map((a) => (
						<label
							key={a.id}
							className={`flex items-center gap-1 rounded-full border px-2 py-0.5 text-11px ${a.selected ? "border-primary/60 bg-primary/10" : "border-border"} ${off ? "opacity-60" : "cursor-pointer"}`}
						>
							<input type="checkbox" checked={a.selected} disabled={off} onChange={() => onAction({ kind: "toggle_account", id: a.id })} className="h-3 w-3" />
							{a.name}
							<span className="text-text-muted">· {a.platform}</span>
						</label>
					))}
				</div>
			</div>
			{platforms.length > 0 && (
				<div className="mt-2 flex flex-col gap-2">
					{platforms.map((platform) => {
						const copy = copyFor(platform);
						const dirty = drafts[platform] !== undefined;
						return (
							<div key={platform} className="rounded-lg border border-border bg-background-secondary/60 p-1.5">
								<div className="flex items-center justify-between gap-1">
									<span className="text-10px font-medium capitalize text-text-secondary">{platform.replace("_", " ")}</span>
									<div className="flex items-center gap-1">
										<button
											type="button"
											title={t("rewriteTitle")}
											disabled={off}
											onClick={() => {
												setDrafts((prev) => {
													const { [platform]: _dropped, ...rest } = prev;
													return rest;
												});
												onAction({ kind: "regenerate_copy", platform });
											}}
											className="flex items-center gap-1 rounded-full border border-border px-1.5 py-0.5 text-10px text-text-primary hover:border-primary/50 disabled:opacity-40"
										>
											{card.writing ? <Loader2 size={10} className="animate-spin" /> : <RefreshCw size={10} />}
											{t("rewrite")}
										</button>
										<button
											type="button"
											disabled={off || !dirty}
											onClick={() => {
												onAction({ kind: "save_copy", copy });
												setDrafts((prev) => {
													const { [platform]: _dropped, ...rest } = prev;
													return rest;
												});
											}}
											className="rounded-full border border-border px-1.5 py-0.5 text-10px text-text-primary hover:border-primary/50 disabled:opacity-40"
										>
											{t("save")}
										</button>
									</div>
								</div>
								<input aria-label={t("platformTitle", { platform })} value={copy.title} placeholder={t("titlePlaceholder")} disabled={off} onChange={(e) => edit(platform, { title: e.target.value })} className={`${inputClass} mt-1 font-medium`} />
								<textarea
									aria-label={t("platformCaption", { platform })}
									value={copy.description}
									placeholder={t("captionPlaceholder")}
									rows={3}
									disabled={off}
									onChange={(e) => edit(platform, { description: e.target.value })}
									className={`${inputClass} mt-1 resize-none leading-snug`}
								/>
								<input
									aria-label={t("platformHashtags", { platform })}
									value={copy.tags.map((t) => `#${t.replace(/^#/, "")}`).join(" ")}
									placeholder="#hashtags"
									disabled={off}
									onChange={(e) =>
										edit(platform, {
											tags: e.target.value
												.split(/[\s,]+/)
												.map((t) => t.replace(/^#/, "").trim())
												.filter(Boolean),
										})
									}
									className={`${inputClass} mt-1`}
								/>
								{PRIVACY_PLATFORMS.has(platform) && (
									<label className="mt-1 flex items-center gap-1 text-10px text-text-secondary">
										{t("visibility")}
										<select
											defaultValue=""
											disabled={off}
											onChange={(e) => e.target.value && onAction({ kind: "platform_settings", platform, settings: { privacyLevel: e.target.value } })}
											className="rounded border border-border bg-background-secondary px-1 py-0.5 text-10px text-text-primary disabled:opacity-50"
										>
											<option value="">{t("accountDefault")}</option>
											<option value="public">{t("public")}</option>
											<option value="private">{t("private")}</option>
											{platform === "youtube" && <option value="unlisted">{t("unlisted")}</option>}
										</select>
									</label>
								)}
							</div>
						);
					})}
				</div>
			)}
			<div className="mt-2 flex flex-col gap-1">
				<span className="text-10px font-medium text-text-secondary">{t("when")}</span>
				<div className="flex flex-wrap items-center gap-1">
					{(["review", "auto", "at"] as const).map((mode) => (
						<button
							key={mode}
							type="button"
							disabled={off}
							aria-pressed={card.schedule.mode === mode}
							onClick={() => {
								if (mode === "at") return; // chosen by the time field below
								onAction({ kind: "set_schedule", schedule: { mode } });
							}}
							className={`rounded-full border px-2 py-0.5 text-10px ${card.schedule.mode === mode ? "border-primary/60 bg-primary/10 text-text-primary" : "border-border text-text-secondary hover:border-primary/40"} disabled:opacity-40`}
						>
							{t(`modes.${mode}`)}
						</button>
					))}
					<input
						type="datetime-local"
						aria-label={t("scheduleTime")}
						value={at}
						disabled={off || !!cannotScheduleNote}
						onChange={(e) => setAt(e.target.value)}
						className="rounded border border-border bg-background-secondary px-1 py-0.5 text-10px text-text-primary disabled:opacity-50"
					/>
					<button
						type="button"
						disabled={off || !!cannotScheduleNote || !at || Number.isNaN(new Date(at).getTime())}
						title={cannotScheduleNote ?? undefined}
						onClick={() => onAction({ kind: "set_schedule", schedule: { mode: "at", at: new Date(at).toISOString() } })}
						className="rounded-full border border-border px-2 py-0.5 text-10px text-text-primary hover:border-primary/50 disabled:opacity-40"
					>
						{t("schedule")}
					</button>
				</div>
				{cannotScheduleNote ? (
					<p role="note" data-cannot-schedule className="text-10px text-text-muted">
						{cannotScheduleNote}
					</p>
				) : null}
			</div>
			<div className="mt-2 flex flex-wrap items-center gap-1.5">
				<button
					type="button"
					disabled={off || !card.qcPassed || selected.length === 0 || card.status !== "review"}
					onClick={() => onAction({ kind: "approve" })}
					className="rounded-full bg-primary px-3 py-1 text-1 font-medium text-primary-foreground hover:bg-primary/90 disabled:opacity-40"
				>
					{t("approve")}
				</button>
				<button
					type="button"
					disabled={off || !card.qcPassed || selected.length === 0}
					onClick={() => onAction({ kind: "post_now" })}
					className="rounded-full border border-border px-2.5 py-1 text-11px text-text-primary hover:border-primary/50 disabled:opacity-40"
				>
					{t("postNow")}
				</button>
				<button
					type="button"
					disabled={off}
					onClick={() => onAction({ kind: "reject" })}
					className="rounded-full border border-border px-2.5 py-1 text-11px text-text-primary hover:border-red-8 disabled:opacity-40"
				>
					{t("reject")}
				</button>
				{busy && <Loader2 size={12} className="animate-spin text-text-muted" />}
			</div>
			{card.notes.length > 0 && <p className="mt-1.5 text-10px text-text-muted">{card.notes.join(" ")}</p>}
		</div>
	);
}
