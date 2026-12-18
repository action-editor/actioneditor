"use client";

/**
 * Two parts of a clip idea card: the moments related to it (lib/clip/links),
 * with a switch for where to look, and the slots of a joined idea with the
 * alternates that can be swapped in (lib/bulk-generate/clip-slots.ts).
 *
 * A related moment can be pinned (kept through rebuilds), marked as not
 * related (hidden from now on), or put to work as the clip's hook or payoff.
 *
 * A clip of a file on this computer is related to the other files here, in
 * this tab (services/local-card-index.ts): the answer has the same shape and
 * nothing is sent to a server, for a guest and an account alike. Pins and
 * "not related" are kept on the server, so such a clip has neither.
 */

import { useCallback, useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import type { ClipSlot } from "@/lib/bulk-generate/clip-slots";
import type { LinkKind, LinkScopeKind, RelatedNote } from "@/lib/clip/links/types";

export interface ClipRelatedContext {
	provider: string;
	fileId: string;
	pipelineId?: string;
}

/** A file on this computer: its related moments are worked out in this tab, across the files here. */
const isLocalFile = (context: ClipRelatedContext) => context.provider === "Local";

export type RelatedRole = "hook" | "payoff";

/** Each link kind's name lives in clipIdeas.related.kinds.<kind>. */

const DIRECTED: ReadonlySet<LinkKind> = new Set(["question_answer", "claim_proof", "setup_payoff", "contradiction", "response", "continues"]);

function clock(sec: number): string {
	const s = Math.max(0, Math.floor(sec));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

interface TopicHubRow {
	topic: string;
	count: number;
	files: number;
}

interface TopicNote {
	id: string;
	provider: string;
	fileId: string;
	t0: number;
	t1: number;
	title?: string;
	text?: string;
	fileName?: string;
}

interface RelatedReply {
	related: RelatedNote[];
	files: number;
	analysed: number;
	truncated: boolean;
	hubs?: TopicHubRow[];
}

const SMALL_BUTTON = "text-1 rounded border border-gray-a4 px-1.5 py-0.5 text-gray-11 hover:text-gray-12 hover:border-gray-a6 disabled:opacity-50";

export function ClipRelated({
	context,
	startSec,
	endSec,
	onUseAs,
}: {
	context: ClipRelatedContext;
	startSec: number;
	endSec: number;
	/** Put a related moment in the clip as its hook or payoff. Returns why not, when it can't. */
	onUseAs?: (role: RelatedRole, item: RelatedNote) => string | undefined;
}) {
	const t = useTranslations("clipIdeas.related");
	const [open, setOpen] = useState(false);
	const [scope, setScope] = useState<LinkScopeKind>(context.pipelineId ? "pipeline" : "account");
	const [reply, setReply] = useState<RelatedReply | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState("");
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState("");
	const [topic, setTopic] = useState<{ name: string; notes: TopicNote[] | null } | null>(null);
	const local = isLocalFile(context);

	const scopeParams = useCallback(() => {
		const params = new URLSearchParams({ scope });
		if (context.pipelineId) params.set("pipelineId", context.pipelineId);
		return params;
	}, [scope, context.pipelineId]);

	const load = useCallback(
		async (signal: AbortSignal) => {
			setLoading(true);
			setError("");
			try {
				if (local) {
					const { localRelated } = await import("@/packages/actioneditor-editor/services/local-card-index");
					const body = await localRelated({ provider: context.provider, fileId: context.fileId, t0: startSec, t1: endSec }, { limit: 12 });
					if (!signal.aborted) setReply(body);
					return;
				}
				const params = scopeParams();
				params.set("provider", context.provider);
				params.set("fileId", context.fileId);
				params.set("t0", String(startSec));
				params.set("t1", String(endSec));
				const res = await fetch(`/api/clip-links/related?${params}`, { signal });
				const body = (await res.json().catch(() => null)) as (RelatedReply & { error?: string }) | null;
				if (!res.ok || !body) throw new Error(body?.error || t("loadFailed"));
				setReply(body);
			} catch (err) {
				if (signal.aborted) return;
				setError(err instanceof Error ? err.message : t("loadFailed"));
			} finally {
				if (!signal.aborted) setLoading(false);
			}
		},
		[context.provider, context.fileId, local, startSec, endSec, scopeParams, t],
	);

	useEffect(() => {
		if (!open) return;
		const controller = new AbortController();
		void load(controller.signal);
		return () => controller.abort();
	}, [open, load]);

	// The files on this computer are one scope: there is nothing to switch.
	const scopes: Array<{ id: LinkScopeKind; label: string }> = local
		? []
		: [...(context.pipelineId ? [{ id: "pipeline" as const, label: t("scopePipeline") }] : []), { id: "account", label: t("scopeAccount") }];

	/** Pin, unpin, or mark as not related. Typed kinds keep their direction. */
	const mark = async (item: RelatedNote, action: "pin" | "hide" | "remove") => {
		const self = { provider: context.provider, fileId: context.fileId, t0: startSec, t1: endSec };
		const other = { provider: item.note.provider, fileId: item.note.fileId, t0: item.note.t0, t1: item.note.t1, title: item.note.title, text: item.note.text };
		const forward = !DIRECTED.has(item.kind) || item.outgoing;
		setBusy(item.note.id ?? `${item.note.fileId}:${item.note.t0}`);
		setNote("");
		try {
			const res = await fetch("/api/clip-links/pin", {
				method: "POST",
				credentials: "same-origin",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					a: forward ? self : other,
					b: forward ? other : self,
					kind: item.kind,
					why: item.why,
					hidden: action === "hide",
					remove: action === "remove",
				}),
			});
			const body = (await res.json().catch(() => null)) as { error?: string } | null;
			if (!res.ok) throw new Error(body?.error || t("saveFailed"));
			setReply((prev) => {
				if (!prev) return prev;
				const same = (r: RelatedNote) => r.note.id === item.note.id && r.kind === item.kind;
				if (action === "hide") return { ...prev, related: prev.related.filter((r) => r.note.id !== item.note.id) };
				return { ...prev, related: prev.related.map((r) => (same(r) ? { ...r, pinned: action === "pin" } : r)) };
			});
			if (action === "hide") setNote(t("hiddenNote"));
		} catch (err) {
			setNote(err instanceof Error ? err.message : t("saveFailed"));
		} finally {
			setBusy("");
		}
	};

	const openTopic = async (name: string) => {
		if (topic?.name === name) {
			setTopic(null);
			return;
		}
		setTopic({ name, notes: null });
		try {
			let body: { hubs?: Array<TopicHubRow & { notes: TopicNote[] }> } | null;
			if (local) {
				const { localHubs } = await import("@/packages/actioneditor-editor/services/local-card-index");
				body = await localHubs({ max: 12, notes: 8 });
			} else {
				const res = await fetch(`/api/clip-links/hubs?${scopeParams()}`);
				body = (await res.json().catch(() => null)) as { hubs?: Array<TopicHubRow & { notes: TopicNote[] }> } | null;
			}
			const hub = body?.hubs?.find((h) => h.topic === name);
			setTopic({ name, notes: hub?.notes ?? [] });
		} catch {
			setTopic({ name, notes: [] });
		}
	};

	const use = (role: RelatedRole, item: RelatedNote) => {
		const refused = onUseAs?.(role, item);
		setNote(refused ?? (role === "hook" ? t("nowHook") : t("nowPayoff")));
	};

	return (
		<div className="border-t border-gray-a3 px-3 py-2">
			<button
				type="button"
				onClick={() => setOpen((v) => !v)}
				className="flex w-full items-center gap-1.5 text-left text-1 font-medium text-gray-11 hover:text-gray-12"
				aria-expanded={open}
			>
				<span aria-hidden="true">{open ? "▾" : "▸"}</span>
				{t("title")}
				{reply && !loading && <span className="font-normal text-gray-11">({reply.related.length})</span>}
			</button>
			{open && (
				<div className="mt-1.5 space-y-1.5">
					{scopes.length > 1 && (
						<div className="flex flex-wrap items-center gap-1" role="group" aria-label={t("scopeGroupLabel")}>
							<span className="text-1 text-gray-11">{t("lookIn")}</span>
							{scopes.map((s) => (
								<button
									key={s.id}
									type="button"
									onClick={() => {
										setScope(s.id);
										setTopic(null);
									}}
									aria-pressed={scope === s.id}
									className={`text-1 rounded px-1.5 py-0.5 ${
										scope === s.id ? "bg-violet-9 text-white" : "border border-gray-a4 text-gray-11 hover:text-gray-12"
									}`}
								>
									{s.label}
								</button>
							))}
						</div>
					)}
					{loading && <p className="text-1 text-gray-11">{t("looking")}</p>}
					{error && <p className="text-1 text-red-11">{error}</p>}
					{note && <p className="text-1 text-gray-11">{note}</p>}
					{!loading && !error && reply && reply.related.length === 0 && (
						<p className="text-1 text-gray-11">
							{local
								? t("nothingYetLocal", { analysed: reply.analysed, files: reply.files })
								: t("nothingYet", { analysed: reply.analysed, files: reply.files })}
						</p>
					)}
					{!loading &&
						!error &&
						reply?.related.map((item) => {
							const id = item.note.id ?? `${item.note.fileId}:${item.note.t0}`;
							return (
								<div key={`${id}:${item.kind}`} className="rounded border border-gray-a3 px-2 py-1.5">
									<div className="flex flex-wrap items-center gap-1.5">
										<span className="text-1 px-1.5 py-0.5 rounded bg-violet-3 text-violet-11 font-medium">{t.has(`kinds.${item.kind}` as never) ? t(`kinds.${item.kind}` as never) : item.kind}</span>
										{item.pinned && <span className="text-1 px-1.5 py-0.5 rounded bg-amber-3 text-amber-12 font-medium">{t("pinned")}</span>}
										<span className="text-1 font-mono text-gray-11">
											{clock(item.note.t0)} → {clock(item.note.t1)}
										</span>
										<span className="text-1 text-gray-11 truncate">
											{item.sameFile ? t("thisVideo") : (item.note.fileName ?? t("anotherVideo"))}
										</span>
									</div>
									{item.note.title && <p className="mt-0.5 text-1 font-medium text-gray-12">{item.note.title}</p>}
									{item.note.text && <p className="text-1 text-gray-11 line-clamp-2">{item.note.text}</p>}
									<p className="text-1 text-gray-11">{item.why}</p>
									<div className="mt-1 flex flex-wrap gap-1">
										{onUseAs && (
											<>
												<button type="button" className={SMALL_BUTTON} onClick={() => use("hook", item)}>
													{t("useAsHook")}
												</button>
												<button type="button" className={SMALL_BUTTON} onClick={() => use("payoff", item)}>
													{t("useAsPayoff")}
												</button>
											</>
										)}
										{!local && (
											<>
												<button
													type="button"
													className={SMALL_BUTTON}
													disabled={busy === id}
													onClick={() => void mark(item, item.pinned ? "remove" : "pin")}
													title={item.pinned ? t("unpinTitle") : t("pinTitle")}
												>
													{item.pinned ? t("unpin") : t("pin")}
												</button>
												<button
													type="button"
													className={SMALL_BUTTON}
													disabled={busy === id}
													onClick={() => void mark(item, "hide")}
													title={t("notRelatedTitle")}
												>
													{t("notRelated")}
												</button>
											</>
										)}
									</div>
								</div>
							);
						})}
					{!loading && !error && reply?.hubs && reply.hubs.length > 0 && (
						<div className="pt-0.5">
							<p className="text-1 text-gray-11">{t("topicsHere")}</p>
							<div className="mt-0.5 flex flex-wrap gap-1">
								{reply.hubs.map((h) => (
									<button
										key={h.topic}
										type="button"
										onClick={() => void openTopic(h.topic)}
										aria-pressed={topic?.name === h.topic}
										className={`text-1 rounded-full px-2 py-0.5 ${
											topic?.name === h.topic ? "bg-gray-12 text-gray-1" : "border border-gray-a4 text-gray-11 hover:text-gray-12"
										}`}
										title={t("topicTitle", { count: h.count, files: h.files })}
									>
										{h.topic} · {h.count}
									</button>
								))}
							</div>
							{topic && (
								<div className="mt-1 space-y-1">
									{topic.notes === null && <p className="text-1 text-gray-11">{t("looking")}</p>}
									{topic.notes?.length === 0 && <p className="text-1 text-gray-11">{t("noTopicMoments", { topic: topic.name })}</p>}
									{topic.notes?.map((n) => (
										<p key={n.id} className="text-1 text-gray-11">
											<span className="font-mono text-gray-11">{clock(n.t0)}</span> {n.fileName ? `${n.fileName}: ` : ""}
											{n.title ?? n.text?.slice(0, 90) ?? ""}
										</p>
									))}
								</div>
							)}
						</div>
					)}
					{!loading && !error && reply && reply.related.length > 0 && (
						<p className="text-1 text-gray-11">
							{local
								? t("analysedLocal", { analysed: reply.analysed, files: reply.files })
								: reply.truncated
									? t("analysedTruncated", { analysed: reply.analysed, files: reply.files })
									: t("analysed", { analysed: reply.analysed, files: reply.files })}
						</p>
					)}
				</div>
			)}
		</div>
	);
}

export function ClipSlots({
	slots,
	onSwap,
	disabled,
}: {
	slots: ClipSlot[];
	onSwap: (slot: number, option: number) => void;
	disabled?: boolean;
}) {
	const t = useTranslations("clipIdeas.related");
	const [openSlot, setOpenSlot] = useState<number | null>(null);
	return (
		<div className="border-t border-gray-a3 px-3 py-2 space-y-1.5">
			<p className="text-1 font-medium text-gray-11">{t("slotsTitle")}</p>
			{slots.map((slot, slotIndex) => {
				const playing = slot.options[slot.chosen] ?? slot.options[0];
				const others = slot.options.length - 1;
				const isOpen = openSlot === slotIndex;
				return (
					<div key={`${slot.role}-${slotIndex}`} className="rounded border border-gray-a3 px-2 py-1.5">
						<div className="flex items-start gap-2">
							<span className="text-1 w-14 shrink-0 font-medium capitalize text-gray-12">{t.has(`roles.${slot.role}` as never) ? t(`roles.${slot.role}` as never) : slot.role}</span>
							<p className="min-w-0 flex-1 text-1 text-gray-11 line-clamp-2">
								<span className="font-mono text-gray-11">{clock(playing.startSec)}</span>{" "}
								{playing.fileName ? <span className="text-gray-11">{playing.fileName}: </span> : null}
								{playing.text || t("noWords")}
							</p>
							{others > 0 && (
								<button
									type="button"
									className={SMALL_BUTTON}
									onClick={() => setOpenSlot(isOpen ? null : slotIndex)}
									aria-expanded={isOpen}
								>
									{isOpen ? t("close") : t("swap", { count: others })}
								</button>
							)}
						</div>
						{isOpen && (
							<div className="mt-1.5 space-y-1">
								{slot.options.map((o, i) =>
									i === slot.chosen ? null : (
										<div key={`${o.fileId ?? ""}-${o.startSec}-${o.endSec}`} className="flex items-start gap-2 pl-16">
											<p className="min-w-0 flex-1 text-1 text-gray-11 line-clamp-2">
												<span className="font-mono text-gray-11">{clock(o.startSec)}</span>{" "}
												{o.fileName ? <span className="text-gray-11">{o.fileName}: </span> : null}
												{o.text || t("noWords")}
											</p>
											<button
												type="button"
												className={SMALL_BUTTON}
												disabled={disabled}
												onClick={() => {
													onSwap(slotIndex, i);
													setOpenSlot(null);
												}}
											>
												{t("use")}
											</button>
										</div>
									),
								)}
							</div>
						)}
					</div>
				);
			})}
		</div>
	);
}
