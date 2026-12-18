"use client";

/**
 * A guest's Upcoming in the bottom bar:
 * the work kept in this browser to run later
 * (packages/actioneditor-editor/services/local-scheduled-work.ts), by time,
 * then what ran in the last day. It runs only while a tab of the editor is
 * open, which the list says. A waiting item can be run now, moved, paused
 * (it keeps its time and no tab runs it until resumed), cancelled, or have
 * its settings changed under Details.
 */

import { useId, useState } from "react";
import { useLocale, useTranslations } from "use-intl";
import {
	type LocalScheduledItem,
	LocalScheduledTimePassed,
	localEditableFields,
	pauseLocal,
	removeLocalScheduled,
	rescheduleLocal,
	resumeLocal,
	runLocalScheduledNow,
	updateLocalArgs,
	useLocalScheduled,
} from "@/packages/actioneditor-editor/services/local-scheduled-work";
import { LinkedText } from "@/components/linked-text";

function when(
	at: number,
	locale: string,
	t: (key: "whenToday" | "whenTomorrow" | "whenOnDay", values: { day?: string; time: string }) => string,
): string {
	const d = new Date(at);
	const today = new Date();
	const tomorrow = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
	const time = d.toLocaleTimeString(locale, { hour: "numeric", minute: "2-digit" });
	if (d.toDateString() === today.toDateString()) return t("whenToday", { time });
	if (d.toDateString() === tomorrow.toDateString()) return t("whenTomorrow", { time });
	return t("whenOnDay", {
		day: d.toLocaleDateString(locale, { weekday: "short", month: "short", day: "numeric" }),
		time,
	});
}

function inputValue(at: number): string {
	const d = new Date(at);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function Row({ item }: { item: LocalScheduledItem }) {
	const t = useTranslations("pipelinePublish.guestUpcoming");
	const tw = useTranslations("workProgress.scheduled");
	const fieldIdBase = useId();
	const locale = useLocale();
	// The label was saved in English with the item; its kind says which one it is.
	const label = tw.has(item.kind as never) ? tw(item.kind as never) : item.label;
	const [editing, setEditing] = useState(false);
	const [details, setDetails] = useState(false);
	const [draft, setDraft] = useState<Record<string, string | number | boolean>>({});
	const [value, setValue] = useState(() => inputValue(item.at));
	const [problem, setProblem] = useState<string | null>(null);
	const act = (fn: () => Promise<void>) => {
		setProblem(null);
		void fn().catch((e: unknown) => setProblem(e instanceof Error ? e.message : t("failed")));
	};
	const paused = item.status === "paused";
	const waiting = item.status === "scheduled" || paused;
	const fields = waiting ? localEditableFields(item.args) : [];
	const input = "min-w-0 flex-1 rounded border border-gray-a5 bg-gray-2 px-1.5 py-0.5 text-1 text-gray-12";
	return (
		<div className="px-3 py-1.5 border-t border-gray-a4" data-local-scheduled={item.status}>
			<div className="flex items-baseline gap-2">
				<span className="shrink-0 text-1 tabular-nums text-gray-11">{when(item.at, locale, t)}</span>
				<span className="min-w-0 flex-1 truncate text-gray-12">{label}</span>
				<span className="shrink-0 text-1 text-gray-11">
					{item.status === "running"
						? t("running")
						: item.status === "done"
							? t("done")
							: item.status === "error"
								? t("error")
								: paused
									? t("paused")
									: ""}
				</span>
			</div>
			{item.detail ? <div className="truncate text-1 text-gray-11">{item.detail}</div> : null}
			{item.error ? <div className="text-1 text-red-11"><LinkedText text={item.error} /></div> : null}
			{item.note ? <div className="text-1 text-gray-11">{item.note}</div> : null}
			{problem ? <div className="text-1 text-red-11">{problem}</div> : null}
			{editing ? (
				<div className="mt-1 flex items-center gap-1.5">
					<input
						type="datetime-local"
						value={value}
						onChange={(e) => setValue(e.target.value)}
						className="min-w-0 flex-1 rounded border border-gray-a5 bg-gray-2 px-1.5 py-0.5 text-1 text-gray-12"
					/>
					<button
						type="button"
						className="text-1 text-gray-12 hover:underline"
						onClick={() =>
							act(async () => {
								const at = new Date(value);
								if (!Number.isFinite(at.getTime())) throw new Error(t("pickTime"));
								await rescheduleLocal(item.id, at);
								// A paused item given a new time after its old one passed is ready to resume.
								if (paused && item.at <= Date.now()) await resumeLocal(item.id);
								setEditing(false);
							})
						}
					>
						{t("save")}
					</button>
					<button type="button" className="text-1 text-gray-11 hover:underline" onClick={() => setEditing(false)}>
						{t("close")}
					</button>
				</div>
			) : item.status !== "running" ? (
				<div className="mt-0.5 flex gap-3 text-1">
					{waiting ? (
						<>
							<button type="button" className="text-gray-11 hover:text-gray-12" onClick={() => act(() => runLocalScheduledNow(item.id))}>
								{t("runNow")}
							</button>
							<button type="button" className="text-gray-11 hover:text-gray-12" onClick={() => setEditing(true)}>
								{t("changeTime")}
							</button>
							{paused ? (
								<button
									type="button"
									className="text-gray-11 hover:text-gray-12"
									onClick={() => {
										setProblem(null);
										void resumeLocal(item.id).catch((e: unknown) => {
											// Its time passed while it waited: ask for a new one.
											if (e instanceof LocalScheduledTimePassed) {
												setProblem(t("resumeNeedsTime"));
												setEditing(true);
											} else setProblem(e instanceof Error ? e.message : t("failed"));
										});
									}}
								>
									{t("resume")}
								</button>
							) : (
								<button type="button" className="text-gray-11 hover:text-gray-12" onClick={() => act(() => pauseLocal(item.id))}>
									{t("pause")}
								</button>
							)}
							{fields.length ? (
								<button type="button" className="text-gray-11 hover:text-gray-12" onClick={() => setDetails(!details)}>
									{details ? t("close") : t("details")}
								</button>
							) : null}
						</>
					) : null}
					<button type="button" className="text-gray-11 hover:text-gray-12" onClick={() => act(() => removeLocalScheduled(item.id))}>
						{waiting ? t("cancel") : t("clear")}
					</button>
				</div>
			) : null}
			{waiting && details && !editing ? (
				<div className="mt-1 space-y-1" data-local-details>
					{fields.map((f) => {
						const key = f.path.join(".");
						const v = key in draft ? draft[key] : f.value;
						const fieldId = `${fieldIdBase}-${key}`;
						return (
							<label key={key} htmlFor={fieldId} className="flex items-center gap-1.5 text-1">
								<span className="w-24 shrink-0 truncate text-gray-11" title={f.label}>
									{f.label}
								</span>
								{typeof f.value === "boolean" ? (
									<input id={fieldId} type="checkbox" checked={v === true} onChange={(e) => setDraft({ ...draft, [key]: e.target.checked })} />
								) : typeof f.value === "number" ? (
									<input
										id={fieldId}
										type="number"
										className={input}
										value={typeof v === "number" ? v : ""}
										onChange={(e) => {
											const n = Number(e.target.value);
											if (e.target.value !== "" && Number.isFinite(n)) setDraft({ ...draft, [key]: n });
										}}
									/>
								) : (
									<input
										id={fieldId}
										type="text"
										className={input}
										value={typeof v === "string" ? v : ""}
										onChange={(e) => setDraft({ ...draft, [key]: e.target.value })}
									/>
								)}
							</label>
						);
					})}
					<button
						type="button"
						disabled={Object.keys(draft).length === 0}
						className="text-1 text-gray-12 hover:underline disabled:opacity-50"
						onClick={() =>
							act(async () => {
								await updateLocalArgs(
									item.id,
									fields
										.map((f) => ({ path: f.path, key: f.path.join(".") }))
										.filter((f) => f.key in draft)
										.map((f) => ({ path: f.path, value: draft[f.key] })),
								);
								setDraft({});
								setDetails(false);
							})
						}
					>
						{t("save")}
					</button>
				</div>
			) : null}
		</div>
	);
}

export function GuestUpcomingList() {
	const items = useLocalScheduled();
	const t = useTranslations("pipelinePublish.guestUpcoming");
	if (items.length === 0) return null;
	return (
		<div data-guest-upcoming className="max-h-64 overflow-y-auto">
			<div className="px-3 pt-2 pb-1 text-1 font-medium uppercase tracking-wide text-gray-11">{t("title")}</div>
			{items.map((item) => (
				<Row key={`${item.id}:${item.at}:${item.status}`} item={item} />
			))}
			<p className="px-3 py-1.5 text-1 text-gray-11">
				{t("note")}
			</p>
		</div>
	);
}
