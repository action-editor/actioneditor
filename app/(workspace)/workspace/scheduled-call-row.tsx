"use client";

/**
 * One Run later call in the bar's Upcoming list (lib/mcp/scheduled-calls.ts):
 * change its time or its fields, pause it (it keeps its time and is passed
 * over until resumed), run it now, or cancel it while it waits; once it has
 * run, what happened. Details edits every argument: a list of strings or
 * numbers one per line, any other list or object as JSON.
 */

import { useId, useState } from "react";
import { Clock, Loader2, Pause } from "lucide-react";
import { useTranslations } from "use-intl";
import { useWorkLabels } from "@/lib/i18n/use-work-labels";

export interface ScheduledCallField {
	key: string;
	type: "string" | "text" | "number" | "boolean" | "list" | "json";
	itemType?: "string" | "number";
	enum?: string[];
	description?: string;
	required: boolean;
}

export interface ScheduledCallView {
	id: string;
	tool: string;
	label: string;
	args: Record<string, unknown>;
	scheduledFor: string;
	status: "scheduled" | "paused" | "running" | "started" | "done" | "error" | "cancelled";
	pipelineId: string | null;
	jobId: string | null;
	error: string | null;
	/** Where it was set to run; "auto" is where work runs at that time. */
	runOn?: ScheduledRunOnChoice;
	/** The places this tool can be set to run; empty when it has one place only. */
	runOnChoices?: ScheduledRunOnChoice[];
	fields: ScheduledCallField[];
}

export type ScheduledRunOnChoice = "auto" | "tab" | "cloud" | "machine";

/** The label key (under scheduledCall.runOn) for a choice: a cloud pick beside "your GPU machine" is a cloud GPU. */
export function runOnLabelKey(choice: ScheduledRunOnChoice, choices: readonly ScheduledRunOnChoice[]): string {
	return choice === "cloud" && choices.includes("machine") ? "cloudGpu" : choice;
}

/** `datetime-local` value for a Date, in the viewer's timezone. */
function toLocalInput(d: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** A short line saying what the call works on, from its arguments. */
export function scheduledCallSummary(call: Pick<ScheduledCallView, "args">): string {
	const a = call.args ?? {};
	for (const key of ["prompt", "title", "name", "text", "templateName"]) {
		const v = a[key];
		if (typeof v === "string" && v.trim()) return v.trim();
	}
	return "";
}

/** A list field as the form shows it: one item per line. */
export function listToLines(value: unknown): string {
	return Array.isArray(value) ? value.map((v) => String(v)).join("\n") : "";
}

/** The form's lines back to a list; blank lines are dropped. Null when a number line is not a number. */
export function linesToList(text: string, itemType: "string" | "number" = "string"): unknown[] | null {
	const lines = text
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	if (itemType === "string") return lines;
	const numbers = lines.map((l) => Number(l));
	return numbers.every((n) => Number.isFinite(n)) ? numbers : null;
}

/** Statuses with a word of their own once the call has left the queue (keys under status.*). */
const STATUS_TEXT: Partial<Record<ScheduledCallView["status"], true>> = {
	running: true,
	started: true,
	done: true,
	cancelled: true,
};

export function ScheduledCallRow({
	call,
	timeLabel,
	onChanged,
	onNotice,
}: {
	call: ScheduledCallView;
	timeLabel: string;
	onChanged: () => Promise<void> | void;
	onNotice: (n: { text: string; tone: "error" | "info" } | null) => void;
}) {
	const t = useTranslations("pipelinePublish.scheduledCall");
	const fieldIdBase = useId();
	const labels = useWorkLabels();
	const label = labels.tool(call.tool, call.label);
	const [busy, setBusy] = useState(false);
	const [panel, setPanel] = useState<"time" | "details" | null>(null);
	const [when, setWhen] = useState(() => toLocalInput(new Date(call.scheduledFor)));
	const [draft, setDraft] = useState<Record<string, unknown>>({});
	/** What is typed in a text, list or JSON field, kept as text until Save reads it. */
	const [texts, setTexts] = useState<Record<string, string>>({});
	const [fieldError, setFieldError] = useState<string | null>(null);
	const paused = call.status === "paused";
	const waiting = call.status === "scheduled" || paused;
	const timePassed = new Date(call.scheduledFor).getTime() <= Date.now();
	const summary = scheduledCallSummary(call);
	const runOnChoices = call.runOnChoices ?? [];
	const runOn = call.runOn ?? "auto";

	const send = async (url: string, init: RequestInit, done: string) => {
		setBusy(true);
		try {
			const res = await fetch(url, { credentials: "same-origin", ...init });
			const body = await res.json().catch(() => null);
			if (!res.ok || body?.status === "error") {
				onNotice({ text: body?.error || t("failed"), tone: "error" });
				return false;
			}
			onNotice({ text: done, tone: "info" });
			return true;
		} catch {
			onNotice({ text: t("failed"), tone: "error" });
			return false;
		} finally {
			setBusy(false);
			await onChanged();
		}
	};

	const patch = (body: Record<string, unknown>, done: string) =>
		send(
			`/api/scheduled-calls/${call.id}`,
			{ method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) },
			done,
		);

	const declaredArgs = Object.fromEntries(Object.entries(call.args).filter(([k]) => !k.startsWith("__")));
	const fieldValue = (key: string) => (key in draft ? draft[key] : declaredArgs[key]);
	const button =
		"rounded border border-gray-a5 px-1.5 py-0.5 text-1 text-gray-12 hover:bg-gray-a3 disabled:opacity-50";
	const input = "w-full rounded border border-gray-a5 bg-gray-1 px-1 py-0.5 text-1 text-gray-12";

	return (
		<div className="px-3 py-1 text-1" data-scheduled-call={call.id}>
			<div className="flex items-center gap-2">
				<span className="w-14 shrink-0 tabular-nums text-gray-11">{timeLabel}</span>
				{paused ? (
					<Pause size={12} className="shrink-0 text-gray-10" />
				) : (
					<Clock size={12} className="shrink-0 text-gray-11" />
				)}
				<span
					className={`min-w-0 flex-1 truncate ${call.status === "cancelled" ? "line-through text-gray-11" : "text-gray-12"}`}
					title={summary || label}
				>
					{label}
					{summary ? <span className="text-gray-11"> · {summary}</span> : null}
				</span>
				{busy ? <Loader2 size={12} className="animate-spin text-gray-11" /> : null}
				{paused ? <span className="shrink-0 text-gray-10" data-call-paused>{t("status.paused")}</span> : null}
				{!waiting && STATUS_TEXT[call.status] ? (
					<span className="shrink-0 text-gray-11">{t(`status.${call.status}` as never)}</span>
				) : null}
			</div>
			{call.status === "error" ? (
				<div className="pl-16 text-red-11">{call.error ? labels.error(call.error) : t("failedWhenRan")}</div>
			) : null}
			{waiting && runOnChoices.length > 1 ? (
				<div className="pl-16 pt-0.5" data-call-run-on={runOn}>
					<label className="flex items-center gap-1 text-gray-11">
						{t("runOn.label")}
						<select
							value={runOn}
							disabled={busy}
							onChange={(e) => void patch({ runOn: e.target.value }, t("runOnChanged"))}
							className="rounded border border-gray-a5 bg-gray-1 px-1 py-0.5 text-1 text-gray-12"
						>
							{runOnChoices.map((choice) => (
								<option key={choice} value={choice}>
									{t(`runOn.${runOnLabelKey(choice, runOnChoices)}` as never)}
								</option>
							))}
						</select>
					</label>
					{runOn === "tab" || runOn === "machine" ? (
						<div className="text-gray-10">{t(runOn === "tab" ? "runOn.tabHint" : "runOn.machineHint")}</div>
					) : null}
				</div>
			) : !waiting && runOn !== "auto" && runOnChoices.length > 1 ? (
				<div className="pl-16 text-gray-10">
					{t("runOn.ranOn", { where: t(`runOn.${runOnLabelKey(runOn, runOnChoices)}` as never) })}
				</div>
			) : null}
			{waiting ? (
				<div className="pl-16 pt-0.5 flex flex-wrap gap-1">
					<button type="button" disabled={busy} className={button} onClick={() => setPanel(panel === "details" ? null : "details")}>
						{panel === "details" ? t("close") : t("details")}
					</button>
					<button type="button" disabled={busy} className={button} onClick={() => setPanel(panel === "time" ? null : "time")}>
						{t("changeTime")}
					</button>
					{paused ? (
						<button
							type="button"
							disabled={busy}
							className={button}
							title={t("resumeTitle")}
							onClick={() => {
								// Its time passed while it waited: resuming needs a new one.
								if (timePassed) {
									onNotice({ text: t("resumeNeedsTime"), tone: "info" });
									setPanel("time");
									return;
								}
								void patch({ paused: false }, t("resumedNotice"));
							}}
						>
							{t("resume")}
						</button>
					) : (
						<button
							type="button"
							disabled={busy}
							className={button}
							title={t("pauseTitle")}
							onClick={() => void patch({ paused: true }, t("pausedNotice"))}
						>
							{t("pause")}
						</button>
					)}
					<button
						type="button"
						disabled={busy}
						className={button}
						onClick={() => void send(`/api/scheduled-calls/${call.id}/run`, { method: "POST" }, t("startedNotice"))}
					>
						{t("runNow")}
					</button>
					<button
						type="button"
						disabled={busy}
						className={button}
						onClick={() => void send(`/api/scheduled-calls/${call.id}`, { method: "DELETE" }, t("cancelledNotice"))}
					>
						{t("cancel")}
					</button>
				</div>
			) : null}
			{waiting && panel === "time" ? (
				<div className="pl-16 pt-1 flex items-center gap-1">
					<input type="datetime-local" value={when} onChange={(e) => setWhen(e.target.value)} className="rounded border border-gray-a5 bg-gray-1 px-1 py-0.5 text-1 text-gray-12" />
					<button
						type="button"
						disabled={busy || !when}
						className={button}
						onClick={async () => {
							const at = new Date(when);
							if (!Number.isFinite(at.getTime())) return;
							if (await patch({ scheduledFor: at.toISOString() }, t("timeChanged"))) setPanel(null);
						}}
					>
						{t("save")}
					</button>
					{paused ? (
						<button
							type="button"
							disabled={busy || !when}
							className={button}
							onClick={async () => {
								const at = new Date(when);
								if (!Number.isFinite(at.getTime())) return;
								if (await patch({ scheduledFor: at.toISOString(), paused: false }, t("resumedNotice"))) setPanel(null);
							}}
						>
							{t("saveAndResume")}
						</button>
					) : null}
				</div>
			) : null}
			{waiting && panel === "details" ? (
				<div className="pl-16 pt-1 space-y-1">
					{call.fields.length === 0 ? <p className="text-gray-11">{t("noFields")}</p> : null}
					{call.fields.map((f) => {
						const v = fieldValue(f.key);
						const fieldId = `${fieldIdBase}-${f.key}`;
						return (
							<label key={f.key} htmlFor={fieldId} className="block" title={f.description}>
								<span className="text-gray-11">
									{f.key}
									{f.required ? " *" : ""}
								</span>
								{f.type === "list" || f.type === "json" || f.type === "text" ? (
									<>
										<textarea
											id={fieldId}
											className={`${input} ${f.type === "text" ? "" : "font-mono"}`}
											rows={f.type === "text" ? 3 : 4}
											spellCheck={f.type === "text"}
											value={
												f.key in texts
													? texts[f.key]
													: f.type === "text"
														? typeof v === "string" ? v : ""
														: f.type === "list"
															? listToLines(v)
															: v === undefined ? "" : JSON.stringify(v, null, 2)
											}
											onChange={(e) => setTexts({ ...texts, [f.key]: e.target.value })}
										/>
										{f.type !== "text" ? (
											<span className="block text-gray-10">{t(f.type === "list" ? "listHint" : "jsonHint")}</span>
										) : null}
									</>
								) : f.type === "boolean" ? (
									<input
										id={fieldId}
										type="checkbox"
										className="ml-2 align-middle"
										checked={v === true}
										onChange={(e) => setDraft({ ...draft, [f.key]: e.target.checked })}
									/>
								) : f.enum ? (
									<select
										id={fieldId}
										className={input}
										value={typeof v === "string" ? v : ""}
										onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value || undefined })}
									>
										<option value="">{t("defaultOption")}</option>
										{f.enum.map((o) => (
											<option key={o} value={o}>
												{o}
											</option>
										))}
									</select>
								) : f.type === "number" ? (
									<input
										id={fieldId}
										type="number"
										className={input}
										value={typeof v === "number" ? v : ""}
										onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value === "" ? undefined : Number(e.target.value) })}
									/>
								) : (
									<input
										id={fieldId}
										type="text"
										className={input}
										value={typeof v === "string" ? v : ""}
										onChange={(e) => setDraft({ ...draft, [f.key]: e.target.value || undefined })}
									/>
								)}
							</label>
						);
					})}
					{fieldError ? <p className="text-red-11">{fieldError}</p> : null}
					{call.fields.length ? (
						<button
							type="button"
							disabled={busy || (Object.keys(draft).length === 0 && Object.keys(texts).length === 0)}
							className={button}
							onClick={async () => {
								const next: Record<string, unknown> = { ...declaredArgs };
								for (const [k, val] of Object.entries(draft)) {
									if (val === undefined) delete next[k];
									else next[k] = val;
								}
								// Typed text, list and JSON fields are read now; a bad one stops the save and says which.
								for (const [k, text] of Object.entries(texts)) {
									const field = call.fields.find((f) => f.key === k);
									if (!field) continue;
									if (!text.trim()) {
										delete next[k];
									} else if (field.type === "text") {
										next[k] = text;
									} else if (field.type === "list") {
										const list = linesToList(text, field.itemType);
										if (!list) {
											setFieldError(t("badNumberList", { field: k }));
											return;
										}
										next[k] = list;
									} else {
										try {
											next[k] = JSON.parse(text);
										} catch {
											setFieldError(t("badJson", { field: k }));
											return;
										}
									}
								}
								setFieldError(null);
								if (await patch({ args: next }, t("saved"))) {
									setDraft({});
									setTexts({});
									setPanel(null);
								}
							}}
						>
							{t("save")}
						</button>
					) : null}
				</div>
			) : null}
		</div>
	);
}
