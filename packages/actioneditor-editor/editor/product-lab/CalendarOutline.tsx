"use client";

/**
 * A calendar offer's outline as a month grid: seven days across, one cell per
 * day (28 for a 4-week calendar, 28-31 for a real month). Each day has a
 * theme, a note, and what it uses: a pipeline, template groups on that
 * pipeline, and files from the offer's stack.
 */
import { useLocale, useTranslations } from "use-intl";
import { useEffect, useMemo, useState } from "react";
import { Clapperboard, Paperclip, Plus } from "lucide-react";
import {
	CALENDAR_MAX_DAYS,
	WEEKDAY_LABELS,
	calendarLayout,
	calendarMonthOptions,
	calendarPresets,
	type CalendarSpec,
	type OutlineLinks,
	type OutlineSection,
	type ProductLabStackItem,
} from "@/lib/product-lab";
import { canEditPipeline, type OfferPipeline } from "./use-offer-pipelines";
import { LocalFilePicker, type LocalPickedFile } from "./local-files";

const FIELD =
	"bg-background border border-border rounded-md px-2 py-1 text-1 text-text-primary placeholder:text-text-muted focus:outline-none focus:border-primary/50";
const INPUT = `w-full ${FIELD}`;

type CalendarT = ReturnType<typeof useTranslations<"editorMisc.productLabCalendar">>;

/** The length under the picker, worded here rather than in lib (which stays English). */
function lengthLabel(layout: ReturnType<typeof calendarLayout>, t: CalendarT): string {
	if (layout.theme) return t("lengthThemed", { count: layout.days, theme: layout.theme });
	if (layout.month || layout.days !== 28 || layout.start) return t("lengthDays", { count: layout.days });
	return t("lengthWeeks");
}

function weekdayLabel(index: number, t: CalendarT): string {
	return t(`weekdays.${WEEKDAY_LABELS[index]}` as never);
}

/** A month option, "March 2027 (31 days)", in the reader's language. */
function monthLabel(value: string, locale: string, t: CalendarT): string {
	const d = new Date(`${value}-01T00:00:00Z`);
	if (Number.isNaN(d.getTime())) return value;
	const name = d.toLocaleString(locale, { month: "long", year: "numeric", timeZone: "UTC" });
	return t("monthOption", { month: name, count: calendarLayout(value).days });
}

/** Which choice a calendar length shows as in the picker. */
function pickerValue(spec: CalendarSpec, presets: ReturnType<typeof calendarPresets>, custom: boolean): string {
	if (spec.days) {
		const preset = presets.find(
			(p) => p.spec.days === spec.days && p.spec.theme === spec.theme && p.spec.start === spec.start,
		);
		return preset && !custom ? `preset:${preset.id}` : "custom";
	}
	return custom ? "custom" : (spec.month ?? "");
}

/**
 * Calendar length: 4 weeks, a month, a ready-made countdown (Advent, 12 days
 * of Christmas), or "___ days of ___" with an optional first day.
 */
export function CalendarLengthPicker({
	value,
	disabled,
	onChange,
}: {
	value: CalendarSpec;
	disabled?: boolean;
	onChange: (spec: CalendarSpec) => void;
}) {
	const t = useTranslations("editorMisc.productLabCalendar");
	const locale = useLocale();
	const months = useMemo(() => calendarMonthOptions(), []);
	const presets = useMemo(() => calendarPresets(), []);
	const [custom, setCustom] = useState(false);
	const selected = pickerValue(value, presets, custom);
	const knownMonth = !value.month || months.some((o) => o.value === value.month);
	const [daysText, setDaysText] = useState(String(value.days ?? 12));
	useEffect(() => {
		if (value.days) setDaysText(String(value.days));
	}, [value.days]);

	return (
		<div className="flex flex-wrap items-center gap-2" data-tour="product-lab-calendar-length">
			<select
				aria-label={t("length")}
				className={`${FIELD} w-auto`}
				value={selected}
				disabled={disabled}
				onChange={(e) => {
					const v = e.target.value;
					if (v === "custom") {
						setCustom(true);
						onChange({ days: value.days ?? 12, theme: value.theme, start: value.start });
						return;
					}
					setCustom(false);
					const preset = presets.find((p) => `preset:${p.id}` === v);
					onChange(preset ? preset.spec : { month: v || null });
				}}
			>
				<option value="">{t("fourWeeks")}</option>
				<optgroup label={t("aMonth")}>
					{!knownMonth && value.month ? <option value={value.month}>{value.month}</option> : null}
					{months.map((o) => (
						<option key={o.value} value={o.value}>
							{monthLabel(o.value, locale, t)}
							</option>
					))}
				</optgroup>
				<optgroup label={t("daysOfSomething")}>
					{presets.map((p) => (
						<option key={p.id} value={`preset:${p.id}`}>
							{t.has(`presets.${p.id}` as never)
									? t(`presets.${p.id}` as never, { year: (p.spec.start ?? "").slice(0, 4) } as never)
									: p.label}
							</option>
					))}
					<option value="custom">{t("custom")}</option>
				</optgroup>
			</select>
			{selected === "custom" ? (
				<span className="flex flex-wrap items-center gap-1 text-1 text-text-muted">
					<input
						type="number"
						aria-label={t("numberOfDays")}
						min={1}
						max={CALENDAR_MAX_DAYS}
						className={`${FIELD} w-16`}
						value={daysText}
						disabled={disabled}
						onChange={(e) => {
							setDaysText(e.target.value);
							const n = Math.round(Number(e.target.value));
							if (n >= 1) onChange({ ...value, month: undefined, days: Math.min(n, CALENDAR_MAX_DAYS) });
						}}
					/>
					{t("daysOf")}
					<input
						aria-label={t("daysOfWhat")}
						placeholder={t("themePlaceholder")}
						maxLength={40}
						className={`${FIELD} w-32`}
						value={value.theme ?? ""}
						disabled={disabled}
						onChange={(e) => onChange({ ...value, days: value.days ?? 12, theme: e.target.value })}
					/>
					{t("starting")}
					<input
						type="date"
						aria-label={t("firstDay")}
						className={`${FIELD} w-auto`}
						value={value.start ?? ""}
						disabled={disabled}
						onChange={(e) => onChange({ ...value, days: value.days ?? 12, start: e.target.value || undefined })}
					/>
					<span className="text-11px">{t("optional")}</span>
				</span>
			) : null}
		</div>
	);
}

/** "25", or "Jan 1" where a calendar crosses into a new month. */
function dayLabel(day: number, date: string | undefined, locale: string, t: CalendarT): string {
	if (!date) return t("day", { day });
	const dom = Number(date.slice(8));
	if (day !== 1 && dom !== 1) return String(dom);
	return new Date(`${date}T00:00:00Z`).toLocaleString(locale, { month: "short", day: "numeric", timeZone: "UTC" });
}

export function CalendarOutline({
	outline,
	spec,
	items,
	offerName,
	canEdit,
	pipelines,
	localFiles,
	onOutlineChange,
	onSpecChange,
	onCreateGroups,
	onAddLocalFiles,
}: {
	outline: OutlineSection[];
	spec: CalendarSpec;
	items: ProductLabStackItem[];
	offerName: string;
	canEdit: boolean;
	pipelines: OfferPipeline[];
	/** Offer files from this browser (the guest picker). */
	localFiles: boolean;
	onOutlineChange: (outline: OutlineSection[]) => void;
	onSpecChange: (spec: CalendarSpec) => void;
	onCreateGroups: (pipelineId: string, names: string[]) => Promise<{ id: string; name: string }[]>;
	/** Add picked files to the stack; resolves with their item ids. */
	onAddLocalFiles: (files: LocalPickedFile[]) => Promise<string[]>;
}) {
	const t = useTranslations("editorMisc.productLabCalendar");
	const locale = useLocale();
	const layout = calendarLayout(spec);
	const [selected, setSelected] = useState(1);
	const [pickerOpen, setPickerOpen] = useState(false);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);

	const byDay = new Map(outline.map((s, i) => [s.day ?? i + 1, { section: s, index: i }]));
	const current = byDay.get(selected);
	const links: OutlineLinks = current?.section.links ?? {};
	const pipeline = pipelines.find((p) => p.id === links.pipelineId) ?? null;
	const linkedGroupIds = new Set((links.templateGroups ?? []).map((g) => g.id));
	const linkedItemIds = new Set(links.itemIds ?? []);

	const patchDay = (day: number, patch: Partial<OutlineSection>) => {
		const hit = byDay.get(day);
		if (!hit) return;
		onOutlineChange(outline.map((s, i) => (i === hit.index ? { ...s, ...patch } : s)));
	};

	const patchLinks = (patch: Partial<OutlineLinks>) => {
		const next: OutlineLinks = { ...links, ...patch };
		for (const key of Object.keys(next) as (keyof OutlineLinks)[]) {
			const v = next[key];
			if (v === undefined || (Array.isArray(v) && v.length === 0)) delete next[key];
		}
		patchDay(selected, { links: Object.keys(next).length ? next : undefined });
	};

	/** Copy this day's links to every day on the same weekday. */
	const copyToWeekday = () => {
		const weekday = (layout.startWeekday + selected - 1) % 7;
		onOutlineChange(
			outline.map((s, i) => {
				const day = s.day ?? i + 1;
				if (day === selected || (layout.startWeekday + day - 1) % 7 !== weekday) return s;
				return { ...s, links: current?.section.links };
			}),
		);
	};

	const newGroupForDay = async () => {
		if (!pipeline || !current) return;
		setBusy(true);
		setError(null);
		try {
			const name = `${offerName} — day ${selected}: ${current.section.title}`.slice(0, 120);
			const created = await onCreateGroups(pipeline.id, [name]);
			patchLinks({ templateGroups: [...(links.templateGroups ?? []), ...created] });
		} catch (e) {
			setError(e instanceof Error ? e.message : t("addGroupFailed"));
		} finally {
			setBusy(false);
		}
	};

	const cells: Array<number | null> = [
		...Array.from({ length: layout.startWeekday }, () => null),
		...Array.from({ length: layout.days }, (_, i) => i + 1),
	];
	while (cells.length % 7 !== 0) cells.push(null);

	return (
		<div className="space-y-3">
			<div className="flex flex-wrap items-center gap-2">
				<p className="text-1 uppercase text-text-muted">{t("days")}</p>
				<CalendarLengthPicker value={spec} disabled={!canEdit} onChange={onSpecChange} />
				<span className="text-11px text-text-muted">{lengthLabel(layout, t)}</span>
			</div>

			<div className="grid grid-cols-7 gap-1" role="grid" aria-label={t("calendarDays")}>
				{WEEKDAY_LABELS.map((d, i) => (
					<div key={d} className="text-10px uppercase text-text-muted text-center">
						{weekdayLabel(i, t)}
					</div>
				))}
				{cells.map((day, i) => {
					if (day === null) return <div key={`blank-${i}`} className="min-h-16" />;
					const hit = byDay.get(day);
					const s = hit?.section;
					const groups = s?.links?.templateGroups?.length ?? 0;
					const files = s?.links?.itemIds?.length ?? 0;
					return (
						<button
							key={day}
							type="button"
							role="gridcell"
							aria-selected={day === selected}
							className={`min-h-16 text-left rounded border p-1 flex flex-col gap-0.5 ${
								day === selected ? "border-primary bg-primary/5" : "border-border hover:bg-background"
							}`}
							onClick={() => setSelected(day)}
						>
							<span className="text-10px text-text-muted">
								{dayLabel(day, s?.date, locale, t)}
							</span>
							<span className="text-11px leading-tight text-text-primary line-clamp-2">{s?.title}</span>
							<span className="mt-auto flex gap-1 text-10px text-text-muted">
								{s?.links?.pipelineId ? <Clapperboard className="w-3 h-3" aria-label={t("pipeline")} /> : null}
								{groups ? <span>{t("groupsShort", { count: groups })}</span> : null}
								{files ? (
									<span className="flex items-center">
										<Paperclip className="w-3 h-3" />
										{files}
									</span>
								) : null}
							</span>
						</button>
					);
				})}
			</div>

			{current ? (
				<div className="rounded border border-border p-3 space-y-2" data-tour="product-lab-calendar-day">
					<p className="text-1 text-text-muted">
						{current.section.date
							? t("dayHeadingDated", {
									day: selected,
									date: current.section.date,
									weekday: weekdayLabel((layout.startWeekday + selected - 1) % 7, t),
								})
							: t("dayHeading", {
									day: selected,
									weekday: weekdayLabel((layout.startWeekday + selected - 1) % 7, t),
								})}
					</p>
					<input
						className={INPUT}
						aria-label={t("dayTheme")}
						value={current.section.title}
						readOnly={!canEdit}
						onChange={(e) => patchDay(selected, { title: e.target.value })}
					/>
					<textarea
						className={INPUT}
						aria-label={t("dayBody")}
						rows={2}
						value={current.section.body}
						readOnly={!canEdit}
						onChange={(e) => patchDay(selected, { body: e.target.value })}
					/>

					<div className="flex flex-wrap items-center gap-2">
						<label className="text-11px text-text-muted" htmlFor="product-lab-day-pipeline">
							{t("pipeline")}
						</label>
						<select
							id="product-lab-day-pipeline"
							className={`${INPUT} w-auto flex-1 min-w-[10rem]`}
							value={links.pipelineId ?? ""}
							disabled={!canEdit}
							onChange={(e) => {
								const id = e.target.value || undefined;
								const p = pipelines.find((x) => x.id === id);
								patchLinks({
									pipelineId: id,
									pipelineName: p?.name,
									templateGroups: id && id === links.pipelineId ? links.templateGroups : undefined,
								});
							}}
						>
							<option value="">{t("none")}</option>
							{links.pipelineId && !pipeline ? (
								<option value={links.pipelineId}>
									{t("notAvailable", { name: links.pipelineName ?? t("pipeline") })}
								</option>
							) : null}
							{pipelines.map((p) => (
								<option key={p.id} value={p.id}>
									{p.name}
									{p.local
										? t("thisBrowser")
										: p.role !== "owner"
											? t("shared", {
													role: t.has(`roles.${p.role}` as never) ? t(`roles.${p.role}` as never) : p.role,
												})
											: ""}
								</option>
							))}
						</select>
					</div>
					{pipelines.length === 0 ? (
						<p className="text-11px text-text-muted">{t("noPipelines")}</p>
					) : null}

					{pipeline ? (
						<div className="space-y-1">
							<p className="text-11px text-text-muted">{t("templateGroups")}</p>
							{pipeline.groups.length === 0 ? (
								<p className="text-11px text-text-muted">{t("noGroups")}</p>
							) : (
								<div className="grid grid-cols-2 gap-1">
									{pipeline.groups.map((g) => (
										<label key={g.id} className="flex items-center gap-2 text-1">
											<input
												type="checkbox"
												checked={linkedGroupIds.has(g.id)}
												disabled={!canEdit}
												onChange={() =>
													patchLinks({
														templateGroups: linkedGroupIds.has(g.id)
															? (links.templateGroups ?? []).filter((x) => x.id !== g.id)
															: [...(links.templateGroups ?? []), g],
													})
												}
											/>
											<span className="truncate">{g.name}</span>
										</label>
									))}
								</div>
							)}
							{canEdit && canEditPipeline(pipeline) ? (
								<button
									type="button"
									className="text-11px px-2 py-0.5 rounded border border-border disabled:opacity-50"
									disabled={busy}
									onClick={() => void newGroupForDay()}
								>
									<Plus className="w-3 h-3 inline mr-1" />
									{t("newGroup")}
								</button>
							) : null}
						</div>
					) : null}

					<div className="space-y-1">
						<p className="text-11px text-text-muted">{t("files")}</p>
						{items.length === 0 ? <p className="text-11px text-text-muted">{t("noFiles")}</p> : null}
						<div className="grid grid-cols-2 gap-1">
							{items.map((item) => (
								<label key={item.id} className="flex items-center gap-2 text-1">
									<input
										type="checkbox"
										checked={linkedItemIds.has(item.id)}
										disabled={!canEdit}
										onChange={() =>
											patchLinks({
												itemIds: linkedItemIds.has(item.id)
													? (links.itemIds ?? []).filter((id) => id !== item.id)
													: [...(links.itemIds ?? []), item.id],
											})
										}
									/>
									<span className="truncate">{item.title}</span>
								</label>
							))}
						</div>
						{canEdit && localFiles ? (
							<button
								type="button"
								className="text-11px px-2 py-0.5 rounded border border-border"
								onClick={() => setPickerOpen((v) => !v)}
							>
								<Plus className="w-3 h-3 inline mr-1" />
								{t("addFile")}
							</button>
						) : null}
						{pickerOpen ? (
							<LocalFilePicker
								title={t("filesForDay", { day: selected })}
								onClose={() => setPickerOpen(false)}
								onPick={async (files) => {
									setPickerOpen(false);
									const ids = await onAddLocalFiles(files);
									patchLinks({ itemIds: [...new Set([...(links.itemIds ?? []), ...ids])] });
								}}
							/>
						) : null}
					</div>

					{canEdit && current.section.links ? (
						<button type="button" className="text-11px text-primary" onClick={copyToWeekday}>
							{t("copyToWeekday", {
								weekday: weekdayLabel((layout.startWeekday + selected - 1) % 7, t),
							})}
						</button>
					) : null}
					{error ? <p className="text-11px text-red-11">{error}</p> : null}
				</div>
			) : null}
		</div>
	);
}
