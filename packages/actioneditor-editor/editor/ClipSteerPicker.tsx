"use client";

/**
 * "Steer with a list" beside Generate Ideas Now: which saved Research list
 * shapes this pipeline's clip ideas. The choice is a pipeline setting
 * (`agent.steerList`), saved by the drawer with the rest; the words are on the
 * list itself (clip-steer-store.ts). Account lists for a signed-in person,
 * this browser's for a guest.
 */

import React, { useCallback, useEffect, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import type { SteerChoice } from "@/lib/inspiration/clip-steer";
import { loadClients, loadPlan } from "@/lib/business/client";
import { type ClientPlan, clientSteerId } from "@/lib/business/client-plan";
import { isPlanSteer } from "@/lib/business/plan";
import { getEditorHost } from "@/packages/editor-host";
import { useInspirationStore } from "../stores/inspiration-store";
import { useGuestSession } from "./GuestSignupCard";
import { CLIP_STEER_CHANGED_EVENT, steerLineForChoice, storeFor } from "./clip-steer-store";
import type { ResearchListRow } from "./research-store";
import { LOCAL_RESEARCH_CHANGED_EVENT } from "@/lib/inspiration/local-research";

export const ClipSteerPicker: React.FC<{
	value: SteerChoice | null | undefined;
	onChange: (next: SteerChoice | null) => void;
}> = ({ value, onChange }) => {
	const t = useTranslations("research.steer");
	const guest = useGuestSession();
	const where = guest || !getEditorHost().libraries.account ? "device" : "account";
	const openResearch = useInspirationStore((s) => s.open);
	const [lists, setLists] = useState<ResearchListRow[]>([]);
	const [line, setLine] = useState("");
	/** The id that steers by the person's own content plan, once they have one. */
	const [planId, setPlanId] = useState("");
	const [clients, setClients] = useState<ClientPlan[]>([]);
	const listId = value && value.where === where ? value.listId : "";

	const loadLists = useCallback(() => {
		void storeFor(where)
			.listLists()
			.then(setLists)
			.catch(() => setLists([]));
	}, [where]);
	// Lists made after this mounted (in Research, or by the steer choice itself) show up too.
	useEffect(() => {
		loadLists();
		window.addEventListener(CLIP_STEER_CHANGED_EVENT, loadLists);
		window.addEventListener(LOCAL_RESEARCH_CHANGED_EVENT, loadLists);
		return () => {
			window.removeEventListener(CLIP_STEER_CHANGED_EVENT, loadLists);
			window.removeEventListener(LOCAL_RESEARCH_CHANGED_EVENT, loadLists);
		};
	}, [loadLists]);

	useEffect(() => {
		if (where !== "account") return;
		let cancelled = false;
		void loadPlan()
			.then(async (s) => {
				if (cancelled) return;
				if (s.plan) setPlanId(s.steerId);
				if (!s.forClients) return;
				const all = (await loadClients()).clients.filter((c) => c.report);
				if (!cancelled) setClients(all);
			})
			.catch(() => undefined);
		return () => {
			cancelled = true;
		};
	}, [where]);

	useEffect(() => {
		let cancelled = false;
		const read = () => {
			void steerLineForChoice(listId ? { where, listId } : null).then((next) => {
				if (!cancelled) setLine(next);
			});
		};
		read();
		window.addEventListener(CLIP_STEER_CHANGED_EVENT, read);
		return () => {
			cancelled = true;
			window.removeEventListener(CLIP_STEER_CHANGED_EVENT, read);
		};
	}, [listId, where]);

	return (
		<div className="space-y-1" data-clip-steer>
			<label className="flex items-center justify-between gap-2">
				<span className="text-10px font-semibold text-text-secondary">{t("label")}</span>
				<select
					value={listId}
					onFocus={loadLists}
					onChange={(e) => onChange(e.target.value ? { where, listId: e.target.value } : null)}
					className="max-w-[60%] text-10px px-1.5 py-1 rounded-md border border-border bg-background"
				>
					<option value="">{t("none")}</option>
					{planId ? <option value={planId}>{t("plan")}</option> : null}
					{clients.map((c) => (
						<option key={c.id} value={clientSteerId(c.id)}>
							{t("planClient", { name: c.name })}
						</option>
					))}
					{listId && isPlanSteer(listId) && listId !== planId && !clients.some((c) => clientSteerId(c.id) === listId) ? <option value={listId}>{t("planOther")}</option> : null}
					{lists.map((l) => (
						<option key={l.id} value={l.id}>
							{l.name}
						</option>
					))}
				</select>
			</label>
			{listId && (line || !isPlanSteer(listId)) ? (
				line ? (
					<p className="text-10px text-text-muted leading-relaxed" data-clip-steer-line>
						{line}
					</p>
				) : (
					<p className="text-10px text-text-muted leading-relaxed">
						{t("nothingWritten")}{" "}
						<button
							type="button"
							onClick={() => openResearch({ libraryId: listId })}
							className="text-primary hover:underline"
						>
							{t("openInResearch")}
						</button>
					</p>
				)
			) : lists.length === 0 && !listId ? (
				<p className="text-10px text-text-muted leading-relaxed">{t("noLists")}</p>
			) : null}
			<p className="text-9px text-text-muted">{isPlanSteer(listId) ? t("planApplies") : t("whereItApplies")}</p>
		</div>
	);
};

/** How long typing pauses before a note is saved. */
const NOTE_SAVE_MS = 600;

/**
 * A note field that keeps its own text while focused and saves once typing
 * pauses, and on leaving the field, so a click elsewhere (or a re-render from
 * another save) never drops what was typed.
 */
export const SteerNoteInput: React.FC<{
	value: string;
	onSave: (next: string) => void;
	placeholder: string;
	maxLength: number;
	className: string;
	readOnly?: boolean;
	"aria-label"?: string;
	"data-steer-note"?: boolean;
	"data-steer-purpose"?: boolean;
}> = ({ value, onSave, ...rest }) => {
	const [draft, setDraft] = useState(value);
	const [focused, setFocused] = useState(false);
	const pending = useRef<string | null>(null);
	const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const saveRef = useRef(onSave);
	saveRef.current = onSave;
	const flush = useCallback(() => {
		if (timer.current) clearTimeout(timer.current);
		timer.current = null;
		if (pending.current !== null) {
			const next = pending.current;
			pending.current = null;
			saveRef.current(next);
		}
	}, []);
	useEffect(() => flush, [flush]);
	useEffect(() => {
		if (!focused && pending.current === null) setDraft(value);
	}, [value, focused]);
	return (
		<input
			{...rest}
			value={draft}
			onFocus={() => setFocused(true)}
			onChange={(e) => {
				setDraft(e.target.value);
				pending.current = e.target.value;
				if (timer.current) clearTimeout(timer.current);
				timer.current = setTimeout(flush, NOTE_SAVE_MS);
			}}
			onBlur={() => {
				flush();
				setFocused(false);
			}}
		/>
	);
};
