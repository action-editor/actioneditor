"use client";

/**
 * "Run later" beside a Generate / Export button: pick a time and the same tool
 * call is kept and made then (lib/mcp/scheduled-calls.ts). It shows, and can be
 * changed or cancelled, under Upcoming in the bottom bar.
 */

import { useState } from "react";
import { CalendarClock, Loader2 } from "lucide-react";
import { useFormatter, useTranslations } from "use-intl";
import { getEditorHost } from "@/packages/editor-host";
import { RUN_ON_ARG, runOnChoicesFor, type ScheduledRunOn } from "@/lib/mcp/scheduled-run-on";

/** Told to the bottom bar's Upcoming list so it reloads at once. */
export const UPCOMING_CHANGED_EVENT = "ae:upcoming-changed";

export function notifyUpcomingChanged(): void {
	if (typeof window !== "undefined") window.dispatchEvent(new Event(UPCOMING_CHANGED_EVENT));
}

/**
 * Keep `tool(args)` to run at `at`. Resolves with the scheduled id, or throws
 * the server's message. `runOn` is where this one call runs
 * (lib/mcp/scheduled-run-on.ts); without it, where work runs at that time.
 */
export async function scheduleToolCallLater(
	tool: string,
	args: Record<string, unknown>,
	at: Date,
	runOn?: ScheduledRunOn,
): Promise<string> {
	const res = await fetch("/api/mcp/invoke", {
		method: "POST",
		credentials: "include",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			tool,
			args: {
				...args,
				scheduledFor: at.toISOString(),
				...(runOn && runOn !== "auto" && runOnChoicesFor(tool).includes(runOn) ? { [RUN_ON_ARG]: runOn } : {}),
			},
		}),
	});
	const body = (await res.json().catch(() => null)) as {
		result?: { status?: string; scheduledId?: string };
		error?: string;
		upgrade?: { message?: string };
	} | null;
	if (!res.ok || body?.result?.status !== "scheduled" || !body.result.scheduledId) {
		throw new Error(body?.error || body?.upgrade?.message || "Could not schedule it.");
	}
	notifyUpcomingChanged();
	return body.result.scheduledId;
}

function inputValue(d: Date): string {
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** The next whole hour, at least ten minutes away. */
function defaultTime(now = new Date()): Date {
	const d = new Date(now.getTime() + 10 * 60_000);
	d.setMinutes(0, 0, 0);
	d.setHours(d.getHours() + 1);
	return d;
}

/**
 * A "Run later" link that opens a time picker and a Schedule button.
 * `schedule(at)` does the call (usually scheduleToolCallLater) and resolves
 * with a line to show, or throws one.
 *
 * A guest has no server to keep the call: the link shows for a guest only
 * where `guest` says the entry point keeps it in this browser instead
 * (services/local-scheduled-work.ts).
 *
 * With `tool`, and when that tool can run in more than one place, a "Runs on"
 * choice shows beside the time and is handed to `schedule` as its second
 * argument (pass it on to scheduleToolCallLater). It can be changed later from
 * the bar's Upcoming list.
 */
export function RunLater({
	disabled,
	schedule,
	label,
	className = "",
	guest = false,
	tool,
	defaultRunOn = "auto",
}: {
	disabled?: boolean;
	schedule: (at: Date, runOn?: ScheduledRunOn) => Promise<string | void>;
	/** The tool `schedule` keeps, so its "Runs on" choices can be offered. */
	tool?: string;
	/** The choice shown first, when this entry point has always run in one place (an export: the cloud). */
	defaultRunOn?: ScheduledRunOn;
	label?: string;
	className?: string;
	/** `schedule` keeps the work in this browser, so a guest can use it. */
	guest?: boolean;
}) {
	const t = useTranslations("generate.runLater");
	const format = useFormatter();
	const [open, setOpen] = useState(false);
	const [when, setWhen] = useState(() => inputValue(defaultTime()));
	const [busy, setBusy] = useState(false);
	const choices = tool ? runOnChoicesFor(tool) : [];
	const [runOn, setRunOn] = useState<ScheduledRunOn>(defaultRunOn);
	const [message, setMessage] = useState<{ text: string; error: boolean } | null>(null);

	const submit = async () => {
		const at = new Date(when);
		if (!Number.isFinite(at.getTime())) return;
		if (at.getTime() < Date.now() + 60_000) {
			setMessage({ text: t("pickLater"), error: true });
			return;
		}
		setBusy(true);
		setMessage(null);
		try {
			const note = await schedule(at, choices.includes(runOn) ? runOn : undefined);
			setMessage({
				text:
					note ||
					t("scheduledFor", {
						when: format.dateTime(at, { weekday: "short", hour: "numeric", minute: "2-digit" }),
					}),
				error: false,
			});
			setOpen(false);
		} catch (e) {
			setMessage({ text: e instanceof Error ? e.message : t("couldNotSchedule"), error: true });
		} finally {
			setBusy(false);
		}
	};

	if (!guest && !getEditorHost().compute.cloud) return null;

	return (
		<div className={`text-1 ${className}`} data-run-later>
			{open ? (
				<div className="flex flex-wrap items-center gap-1.5">
					{choices.length > 1 ? (
						<label className="flex basis-full items-center gap-1 text-text-muted" data-run-later-on={runOn}>
							{t("runOn.label")}
							<select
								value={runOn}
								onChange={(e) => setRunOn(e.target.value as ScheduledRunOn)}
								className="rounded border border-border bg-background-secondary px-1 py-0.5 text-1 text-text-primary"
							>
								{choices.map((choice) => (
									<option key={choice} value={choice}>
										{t(`runOn.${choice === "cloud" && choices.includes("machine") ? "cloudGpu" : choice}` as never)}
									</option>
								))}
							</select>
						</label>
					) : null}
					{runOn === "tab" || runOn === "machine" ? (
						<p className="basis-full text-text-muted">{t(runOn === "tab" ? "runOn.tabHint" : "runOn.machineHint")}</p>
					) : null}
					<input
						type="datetime-local"
						value={when}
						onChange={(e) => setWhen(e.target.value)}
						className="min-w-0 flex-1 rounded border border-border bg-background-secondary px-1.5 py-1 text-1 text-text-primary"
					/>
					<button
						type="button"
						disabled={busy || disabled || !when}
						onClick={() => void submit()}
						className="flex items-center gap-1 rounded border border-border px-2 py-1 text-text-primary hover:bg-background-tertiary disabled:opacity-50"
					>
						{busy ? <Loader2 size={12} className="animate-spin" /> : <CalendarClock size={12} />}
						{t("schedule")}
					</button>
					<button
						type="button"
						onClick={() => setOpen(false)}
						className="px-1 py-1 text-text-muted hover:text-text-primary"
					>
						{t("close")}
					</button>
				</div>
			) : (
				<button
					type="button"
					disabled={disabled}
					onClick={() => {
						setOpen(true);
						setMessage(null);
					}}
					className="flex items-center gap-1 text-text-muted hover:text-text-primary disabled:opacity-50"
				>
					<CalendarClock size={12} />
					{label ?? t("runLater")}
				</button>
			)}
			{message ? (
				<p className={`mt-1 ${message.error ? "text-red-11" : "text-text-muted"}`}>{message.text}</p>
			) : null}
		</div>
	);
}
