"use client";

import { useTranslations } from "use-intl";
import React, { useCallback, useEffect, useState } from "react";
import type { AvatarPeople, PersonCard, PersonGroup } from "@/lib/cards/people";
import { getEditorHost } from "@/packages/editor-host";
import { openSourcePreview, SourceFilePreviewDialog } from "./SourceFilePreviewDialog";

function clock(sec: number): string {
	const s = Math.max(0, Math.round(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

type Moment = { provider: string; fileId: string; fileName?: string; t0: number };

/**
 * Who this avatar is in the user's footage. The vision index reads names off
 * the screen and hears voices; this lists the ones that look like the avatar
 * so a person can say "that is them" or "not them", and shows every card
 * filed under the avatar so a wrong one can be taken out.
 */
export function AvatarFootagePanel({ avatarId, avatarName }: { avatarId: string; avatarName: string }) {
	const t = useTranslations("editorPanelsA.avatarFootagePanel");
	const [people, setPeople] = useState<AvatarPeople | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [busyKey, setBusyKey] = useState<string | null>(null);
	const [cards, setCards] = useState<{ cards: PersonCard[]; total: number } | null>(null);
	const [showCards, setShowCards] = useState(false);
	const [preview, setPreview] = useState<ReturnType<typeof openSourcePreview> | null>(null);

	const load = useCallback(async () => {
		if (!getEditorHost().libraries.account) return;
		setLoading(true);
		setError(null);
		try {
			const res = await fetch(`/api/avatars/${avatarId}/people`, { credentials: "include" });
			const body = await res.json().catch(() => null);
			if (!res.ok) throw new Error(body?.error ?? t("lookFailed"));
			setPeople(body as AvatarPeople);
		} catch (err) {
			setError(err instanceof Error ? err.message : t("lookFailed"));
		} finally {
			setLoading(false);
		}
	}, [avatarId]);

	const loadCards = useCallback(async () => {
		const res = await fetch(`/api/avatars/${avatarId}/people?cards=1`, { credentials: "include" });
		const body = await res.json().catch(() => null);
		if (res.ok && body) setCards(body as { cards: PersonCard[]; total: number });
	}, [avatarId]);

	useEffect(() => {
		void load();
	}, [load]);

	useEffect(() => {
		if (showCards) void loadCards();
	}, [showCards, loadCards]);

	const choose = async (key: string, label: string, state: "linked" | "rejected" | "none") => {
		setBusyKey(key);
		setError(null);
		try {
			const res = await fetch(`/api/avatars/${avatarId}/people`, {
				method: "POST",
				credentials: "include",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ key, label, state }),
			});
			if (!res.ok) throw new Error((await res.json().catch(() => null))?.error ?? t("saveFailed"));
			if (key.startsWith("card:")) setCards((c) => (c ? { cards: c.cards.filter((card) => `card:${card.id}` !== key), total: Math.max(0, c.total - 1) } : c));
			else {
				await load();
				if (showCards) await loadCards();
			}
		} catch (err) {
			setError(err instanceof Error ? err.message : t("saveFailed"));
		} finally {
			setBusyKey(null);
		}
	};

	const open = (m: Moment) => {
		const file = { fileId: m.fileId, sourceId: m.provider, provider: m.provider, name: m.fileName || m.fileId };
		setPreview({ ...openSourcePreview(file, []), startSec: m.t0 });
	};

	if (!getEditorHost().libraries.account) return null;
	const linked = people?.linked ?? [];
	const suggested = people?.suggested ?? [];
	const linkedCards = linked.reduce((sum, g) => sum + g.cards, 0);

	const row = (g: PersonGroup, isLinked: boolean) => (
		<li key={g.key} className="rounded border border-border/60 p-1.5 space-y-1">
			<div className="flex items-start gap-2">
				<div className="flex-1 min-w-0">
					<p className="text-11px text-text-primary truncate">
						{g.type === "voice" && g.fileName ? t("voiceInFile", { label: g.label, file: g.fileName }) : g.label}
						<span className="text-text-muted">
							{" "}
							· {g.type === "voice" ? t("kindVoice") : t("kindName")} ·{" "}
							{g.files > 1 ? t("cardsInVideos", { count: g.cards, files: g.files }) : t("cards", { count: g.cards })}
						</span>
					</p>
					{g.why ? <p className="text-10px text-text-muted">{g.why}</p> : null}
				</div>
				{isLinked ? (
					<button
						type="button"
						disabled={busyKey === g.key}
						onClick={() => void choose(g.key, g.label, "none")}
						className="shrink-0 rounded border border-border px-1.5 py-0.5 text-10px text-text-secondary hover:text-text-primary disabled:opacity-50"
					>
						{t("unlink")}
					</button>
				) : (
					<div className="flex shrink-0 gap-1">
						<button
							type="button"
							disabled={busyKey === g.key}
							onClick={() => void choose(g.key, g.label, "linked")}
							className="rounded bg-primary px-1.5 py-0.5 text-10px text-primary-foreground disabled:opacity-50"
						>
							{avatarName ? t("thisIsNamed", { name: avatarName }) : t("thisIsThem")}
						</button>
						<button
							type="button"
							disabled={busyKey === g.key}
							onClick={() => void choose(g.key, g.label, "rejected")}
							className="rounded border border-border px-1.5 py-0.5 text-10px text-text-secondary hover:text-text-primary disabled:opacity-50"
						>
							{t("notThem")}
						</button>
					</div>
				)}
			</div>
			{g.samples.length > 0 ? (
				<ul className="space-y-0.5">
					{g.samples.map((s) => (
						<li key={s.id}>
							<button type="button" onClick={() => open(s)} className="w-full text-left text-10px text-text-muted hover:text-text-primary truncate">
								{clock(s.t0)} · {s.text}
							</button>
						</li>
					))}
				</ul>
			) : null}
		</li>
	);

	return (
		<div className="rounded-lg border border-border p-2 space-y-1.5">
			<p className="text-11px font-medium text-text-primary">{t("title")}</p>
			{loading && !people ? (
				<p className="text-10px text-text-muted">{t("loading")}</p>
			) : linked.length === 0 && suggested.length === 0 ? (
				<p className="text-10px text-text-muted">
					{avatarName ? t("emptyNamed", { name: avatarName }) : t("empty")}
				</p>
			) : (
				<>
					{suggested.length > 0 ? (
						<>
							<p className="text-10px text-text-secondary">{avatarName ? t("isThisNamed", { name: avatarName }) : t("isThisThem")}</p>
							<ul className="space-y-1 max-h-56 overflow-auto">{suggested.map((g) => row(g, false))}</ul>
						</>
					) : null}
					{linked.length > 0 ? (
						<>
							<p className="text-10px text-text-secondary pt-1">{avatarName ? t("linkedToNamed", { name: avatarName }) : t("linkedTo")}</p>
							<ul className="space-y-1 max-h-56 overflow-auto">{linked.map((g) => row(g, true))}</ul>
							<button type="button" onClick={() => setShowCards((v) => !v)} className="text-10px text-primary hover:underline">
								{showCards ? t("hideCards") : t("showCards", { count: linkedCards })}
							</button>
						</>
					) : null}
					{showCards && cards ? (
						cards.cards.length === 0 ? (
							<p className="text-10px text-text-muted">{t("noCards")}</p>
						) : (
							<ul className="space-y-0.5 max-h-72 overflow-auto">
								{cards.cards.map((c) => (
									<li key={c.id} className="flex items-start gap-1.5">
										<button type="button" onClick={() => open(c)} className="flex-1 min-w-0 text-left text-10px text-text-primary hover:text-primary">
											<span className="text-text-muted">
												{c.fileName || c.fileId} · {clock(c.t0)}
											</span>{" "}
											{c.text}
										</button>
										<button
											type="button"
											disabled={busyKey === `card:${c.id}`}
											onClick={() => void choose(`card:${c.id}`, c.under, "rejected")}
											className="shrink-0 rounded border border-border px-1 py-0.5 text-10px text-text-secondary hover:text-text-primary disabled:opacity-50"
											title={t("notThemCardTitle")}
										>
											{t("notThem")}
										</button>
									</li>
								))}
								{cards.total > cards.cards.length ? <li className="text-10px text-text-muted">{t("showing", { shown: cards.cards.length, total: cards.total })}</li> : null}
							</ul>
						)
					) : null}
				</>
			)}
			{error ? <p className="text-10px text-red-11">{error}</p> : null}
			{preview?.file ? (
				<SourceFilePreviewDialog
					file={preview.file}
					siblings={preview.siblings}
					startSec={preview.startSec}
					onSelect={(file) => setPreview({ file, siblings: preview.siblings })}
					onClose={() => setPreview(null)}
				/>
			) : null}
		</div>
	);
}
