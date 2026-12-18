"use client";

import { useLocale, useTranslations } from "use-intl";
import React, { useEffect, useRef, useState } from "react";
import { applyHourRange, shiftWeek, weekStartFor, type CalendarDay, type CalendarHour } from "@/lib/avatar/calendar";
import { PlaceEditorDialog, type PlaceDraft } from "./PlaceEditorDialog";
import { EDITOR_MODAL_OVERLAY_CLASS, EditorModalPortal } from "./editor-modal-portal";

type PlaceOption = { id: string; name: string; city: string | null };
type ObjectOption = { id: string; name: string };

const HOURS = Array.from({ length: 24 }, (_, hour) => hour);

function hourLabel(hour: number, locale: string): string {
	return new Date(Date.UTC(2000, 0, 1, hour)).toLocaleTimeString(locale, { hour: "numeric", timeZone: "UTC" });
}

function dayLabel(day: string, locale: string): { weekday: string; date: string } {
	const date = new Date(`${day}T12:00:00Z`);
	return {
		weekday: date.toLocaleDateString(locale, { weekday: "short", timeZone: "UTC" }),
		date: date.toLocaleDateString(locale, { month: "short", day: "numeric", timeZone: "UTC" }),
	};
}

function slotSummary(hour: CalendarHour | undefined, words: { place: string; product: string }): string {
	if (!hour) return "";
	const bits = [hour.activity, hour.clothes?.top, hour.placeId ? words.place : "", hour.objectIds?.length ? words.product : ""].filter(Boolean);
	return bits.join(" · ");
}

export function AvatarLookCalendar({
	pipelineId,
	avatarId,
	onClose,
}: {
	pipelineId: string;
	avatarId: string;
	onClose: () => void;
}) {
	const t = useTranslations("editorPanelsA.avatarLookCalendar");
	const locale = useLocale();
	const [week, setWeek] = useState(() => weekStartFor(new Date().toISOString().slice(0, 10)));
	const [days, setDays] = useState<CalendarDay[]>([]);
	const [trend, setTrend] = useState<"maintain" | "gain" | "lose">("maintain");
	const [places, setPlaces] = useState<PlaceDraft[]>([]);
	const [objects, setObjects] = useState<ObjectOption[]>([]);
	const [error, setError] = useState<string | null>(null);
	const [range, setRange] = useState<{ day: string; from: number; to: number } | null>(null);
	const [calendarWeather, setCalendarWeather] = useState(false);
	const [placeEditor, setPlaceEditor] = useState<PlaceDraft | null | "new">(null);
	const [dragging, setDragging] = useState(false);
	const [anchor, setAnchor] = useState<{ day: string; hour: number } | null>(null);
	const dragFrom = useRef<number | null>(null);

	useEffect(() => {
		let cancelled = false;
		void fetch(
			`/api/pipelines/${pipelineId}/avatar-calendar?avatarId=${encodeURIComponent(avatarId)}&week=${week}`,
			{ credentials: "include" },
		)
			.then((r) => r.json())
			.then((json) => {
				if (cancelled) return;
				if (json.error) {
					setError(json.error);
					return;
				}
				const next = (json.days ?? []) as CalendarDay[];
				setDays(next);
				setTrend(next[0]?.weightTrend ?? "maintain");
				setCalendarWeather(json.calendarWeather === true);
			})
			.catch(() => {
				if (!cancelled) setError(t("loadFailed"));
			});
		return () => {
			cancelled = true;
		};
	}, [pipelineId, avatarId, week]);

	useEffect(() => {
		void fetch("/api/places", { credentials: "include" })
			.then((r) => r.json())
			.then((json) => {
				if (Array.isArray(json.places)) setPlaces(json.places as PlaceDraft[]);
			})
			.catch(() => {});
		void fetch("/api/objects", { credentials: "include" })
			.then((r) => r.json())
			.then((json) => {
				if (Array.isArray(json.objects)) {
					setObjects(
						json.objects
							.filter((row: { id?: string; name?: string }) => row.id && row.name)
							.map((row: { id: string; name: string }) => ({ id: row.id, name: row.name })),
					);
				}
			})
			.catch(() => {});
	}, []);

	const save = async (day: CalendarDay, weight: typeof trend = trend, weather = calendarWeather) => {
		const res = await fetch(`/api/pipelines/${pipelineId}/avatar-calendar`, {
			method: "PUT",
			credentials: "include",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ avatarId, day: { ...day, weightTrend: weight }, weightTrend: weight, calendarWeather: weather }),
		});
		const json = await res.json();
		if (!res.ok) {
			setError(json.error || t("saveFailed"));
			return;
		}
		setDays((prev) => prev.map((row) => (row.day === json.day.day ? json.day : row)));
	};

	const selectedDay = days.find((row) => row.day === range?.day) ?? null;
	const rangeStart = range ? Math.min(range.from, range.to) : 0;
	const rangeEnd = range ? Math.max(range.from, range.to) : 0;
	const selectedHour = selectedDay ? selectedDay.hours[rangeStart] : null;

	const patchHour = (patch: Partial<CalendarHour>) => {
		if (!range || !selectedDay) return;
		const next = applyHourRange(selectedDay, range.from, range.to, patch);
		setDays((prev) => prev.map((row) => (row.day === next.day ? next : row)));
		void save(next);
	};

	const selectHour = (day: string, hour: number) => {
		setAnchor(null);
		setRange({ day, from: hour, to: hour });
	};

	return (
		<EditorModalPortal>
		<div className={EDITOR_MODAL_OVERLAY_CLASS}>
			<div className="bg-background border border-border rounded-xl w-full max-w-6xl h-[min(92vh,900px)] max-h-full overflow-hidden flex flex-col p-3 gap-2">
				<div className="flex items-center justify-between gap-2">
					<p className="text-2 font-medium">{t("title")}</p>
					<button type="button" className="border border-border rounded px-2 py-1 text-11px" onClick={() => setPlaceEditor("new")}>
						{t("places")}
					</button>
					<button type="button" className="border border-border rounded px-2 py-1 text-11px" onClick={onClose}>
						{t("close")}
					</button>
				</div>
				<div className="flex flex-wrap gap-3 text-11px">
				<label className="text-text-secondary flex items-center gap-2">
					<input
						type="checkbox"
						checked={calendarWeather}
						onChange={(e) => {
							const on = e.target.checked;
							setCalendarWeather(on);
							const first = days[0];
							if (first) void save(first, trend, on);
						}}
					/>
					{t("weatherCalendar")}
				</label>
				<label className="text-text-secondary flex items-center gap-2">
					{t("weight")}
					<select
						value={trend}
						onChange={(e) => {
							const next = e.target.value === "gain" || e.target.value === "lose" ? e.target.value : "maintain";
							setTrend(next);
							const first = days[0];
							if (first) void save({ ...first, weightTrend: next }, next);
						}}
						className="border border-border rounded px-1 py-0.5 bg-background"
					>
						<option value="maintain">{t("maintain")}</option>
						<option value="gain">{t("gaining")}</option>
						<option value="lose">{t("losing")}</option>
					</select>
				</label>
				{selectedDay ? (
					<label className="text-text-secondary flex items-center gap-2">
						<input
							type="checkbox"
							checked={selectedDay.weatherEnabled === true}
							onChange={(e) => {
								const next = { ...selectedDay, weatherEnabled: e.target.checked };
								setDays((prev) => prev.map((row) => (row.day === next.day ? next : row)));
								void save(next);
							}}
						/>
						{t("weatherDay")}
					</label>
				) : null}
				</div>
				{error ? <p className="text-11px text-red-11">{error}</p> : null}
				<p className="text-10px text-text-secondary">
					{t("help")}
				</p>
				<div className="flex items-stretch gap-2 min-h-0 flex-1">
					<button
						type="button"
						className="border border-border rounded px-2 py-1 text-11px shrink-0 self-start"
						onClick={() => setWeek((w) => shiftWeek(w, -1))}
					>
						{t("previousWeek")}
					</button>
					{/* biome-ignore lint/a11y/noStaticElementInteractions lint/a11y/noNoninteractiveElementInteractions: mouse-up/leave only end a drag-select across the hour buttons; from the keyboard Enter/Space on an hour button selects it (its onClick) */}
					<div
						className="overflow-auto min-w-0 min-h-0 flex-1 border border-border rounded"
						onMouseUp={() => setDragging(false)}
						onMouseLeave={() => setDragging(false)}
					>
						<div className="grid min-w-ui-760" style={{ gridTemplateColumns: "64px repeat(7, minmax(96px, 1fr))" }}>
							<div className="sticky top-0 bg-background border-b border-border h-10" />
							{days.map((day) => {
								const label = dayLabel(day.day, locale);
								return (
									<div key={day.day} className="sticky top-0 bg-background border-b border-l border-border px-1 py-1 text-center">
										<p className="text-10px text-text-secondary">{label.weekday}</p>
										<p className="text-11px font-medium">{label.date}</p>
									</div>
								);
							})}
							{HOURS.map((hour) => (
								<React.Fragment key={hour}>
									<div className="text-10px text-text-secondary px-1 py-2 border-t border-border">{hourLabel(hour, locale)}</div>
									{days.map((day) => {
										const slot = day.hours[hour];
										const summary = slotSummary(slot, { place: t("summaryPlace"), product: t("summaryProduct") });
										const on = range?.day === day.day && hour >= rangeStart && hour <= rangeEnd;
										return (
											<button
												key={`${day.day}-${hour}`}
												type="button"
												onMouseDown={() => {
													dragFrom.current = hour;
													setDragging(true);
													selectHour(day.day, hour);
												}}
												// Keyboard activation (detail 0); the mouse already selected on mousedown.
												onClick={(e) => {
													if (e.detail === 0) selectHour(day.day, hour);
												}}
												onMouseEnter={() => {
													if (!dragging || dragFrom.current == null) return;
													setRange({ day: day.day, from: dragFrom.current, to: hour });
												}}
												onDoubleClick={() => {
													if (!anchor || anchor.day !== day.day) {
														setAnchor({ day: day.day, hour });
														selectHour(day.day, hour);
														return;
													}
													setRange({ day: day.day, from: anchor.hour, to: hour });
													setAnchor(null);
												}}
												className={`min-h-10 border-t border-l border-border px-1 py-1 text-left text-10px hover:bg-background-secondary ${on ? "bg-primary/10" : ""}`}
											>
												{summary}
											</button>
										);
									})}
								</React.Fragment>
							))}
						</div>
					</div>
					<button
						type="button"
						className="border border-border rounded px-2 py-1 text-11px shrink-0 self-start"
						onClick={() => setWeek((w) => shiftWeek(w, 1))}
					>
						{t("nextWeek")}
					</button>
				</div>
				{range && selectedDay && selectedHour ? (
					<SlotEditor
						day={selectedDay.day}
						from={rangeStart}
						to={rangeEnd}
						slot={selectedHour}
						places={places}
						objects={objects}
						onChange={patchHour}
						onAddPlace={(place) =>
							setPlaces((prev) => [
								...prev,
								{
									...place,
									description: null,
									address: null,
									latitude: null,
									longitude: null,
									scenes: [],
									videos: [],
									linkedRooms: [],
									indoor: false,
								},
							])
						}
						onEditPlace={(id) => {
							const found = places.find((row) => row.id === id);
							if (found) setPlaceEditor(found);
						}}
					/>
				) : (
					<p className="text-11px text-text-secondary">{t("selectHint")}</p>
				)}
			</div>
			{placeEditor ? (
				<PlaceEditorDialog
					place={placeEditor === "new" ? null : placeEditor}
					onClose={() => setPlaceEditor(null)}
					onSaved={(place) => {
						setPlaces((prev) => {
							const rest = prev.filter((row) => row.id !== place.id);
							return [...rest, place];
						});
					}}
				/>
			) : null}
		</div>
		</EditorModalPortal>
	);
}

function SlotEditor({
	day,
	from,
	to,
	slot,
	places,
	objects,
	onChange,
	onAddPlace,
	onEditPlace,
}: {
	day: string;
	from: number;
	to: number;
	slot: CalendarHour;
	places: PlaceOption[];
	objects: ObjectOption[];
	onChange: (patch: Partial<CalendarHour>) => void;
	onAddPlace: (place: PlaceOption) => void;
	onEditPlace?: (id: string) => void;
}) {
	const t = useTranslations("editorPanelsA.avatarLookCalendar");
	const locale = useLocale();
	const [placeName, setPlaceName] = useState("");
	const [placeCity, setPlaceCity] = useState("");
	const label = dayLabel(day, locale);
	const span = from === to ? hourLabel(from, locale) : `${hourLabel(from, locale)} – ${hourLabel(to, locale)}`;
	return (
		<div className="border border-border rounded-lg p-2 grid grid-cols-2 gap-2 text-11px">
			<p className="col-span-2 font-medium">
				{label.weekday} {label.date} · {span}
			</p>
			<label className="col-span-2 text-text-secondary">
				{t("activity")}
				<input
					value={slot.activity ?? ""}
					onChange={(e) => onChange({ activity: e.target.value })}
					className="mt-1 w-full border border-border rounded px-2 py-1 bg-background"
				/>
			</label>
			<label className="text-text-secondary">
				{t("top")}
				<input
					value={slot.clothes?.top ?? ""}
					onChange={(e) => onChange({ clothes: { ...slot.clothes, top: e.target.value } })}
					className="mt-1 w-full border border-border rounded px-2 py-1 bg-background"
				/>
			</label>
			<label className="text-text-secondary">
				{t("topColor")}
				<input
					value={slot.clothes?.topColor ?? ""}
					onChange={(e) => onChange({ clothes: { ...slot.clothes, topColor: e.target.value } })}
					className="mt-1 w-full border border-border rounded px-2 py-1 bg-background"
				/>
			</label>
			<label className="text-text-secondary">
				{t("bottom")}
				<input
					value={slot.clothes?.bottom ?? ""}
					onChange={(e) => onChange({ clothes: { ...slot.clothes, bottom: e.target.value } })}
					className="mt-1 w-full border border-border rounded px-2 py-1 bg-background"
				/>
			</label>
			<label className="text-text-secondary">
				{t("bottomColor")}
				<input
					value={slot.clothes?.bottomColor ?? ""}
					onChange={(e) => onChange({ clothes: { ...slot.clothes, bottomColor: e.target.value } })}
					className="mt-1 w-full border border-border rounded px-2 py-1 bg-background"
				/>
			</label>
			<label className="text-text-secondary">
				{t("place")}
				<select
					value={slot.placeId ?? ""}
					onChange={(e) => onChange({ placeId: e.target.value || undefined })}
					className="mt-1 w-full border border-border rounded px-2 py-1 bg-background"
				>
					<option value="">{t("none")}</option>
					{places.map((place) => (
						<option key={place.id} value={place.id}>
							{place.name}
							{place.city ? ` · ${place.city}` : ""}
						</option>
					))}
				</select>
				{slot.placeId && onEditPlace ? (
					<button type="button" className="mt-1 border border-border rounded px-2 py-1" onClick={() => onEditPlace(slot.placeId!)}>
						{t("editPlace")}
					</button>
				) : null}
			</label>
			<label className="text-text-secondary">
				{t("product")}
				<select
					value={slot.objectIds?.[0] ?? ""}
					onChange={(e) => onChange({ objectIds: e.target.value ? [e.target.value] : [] })}
					className="mt-1 w-full border border-border rounded px-2 py-1 bg-background"
				>
					<option value="">{t("none")}</option>
					{objects.map((object) => (
						<option key={object.id} value={object.id}>
							{object.name}
						</option>
					))}
				</select>
			</label>
			<div className="col-span-2 flex gap-1">
				<input
					value={placeName}
					onChange={(e) => setPlaceName(e.target.value)}
					placeholder={t("newPlace")}
					className="flex-1 border border-border rounded px-2 py-1 bg-background"
				/>
				<input
					value={placeCity}
					onChange={(e) => setPlaceCity(e.target.value)}
					placeholder={t("city")}
					className="flex-1 border border-border rounded px-2 py-1 bg-background"
				/>
				<button
					type="button"
					className="border border-border rounded px-2"
					onClick={() => {
						if (!placeName.trim()) return;
						void fetch("/api/places", {
							method: "POST",
							credentials: "include",
							headers: { "Content-Type": "application/json" },
							body: JSON.stringify({ name: placeName.trim(), city: placeCity.trim() }),
						})
							.then((r) => r.json())
							.then((json) => {
								if (!json.place?.id) return;
								onAddPlace({ id: json.place.id, name: json.place.name, city: json.place.city ?? null });
								onChange({ placeId: json.place.id });
								setPlaceName("");
								setPlaceCity("");
							});
					}}
				>
					{t("addPlace")}
				</button>
			</div>
		</div>
	);
}
