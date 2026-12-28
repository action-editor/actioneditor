"use client";

import { Button } from "@actioneditor/ui";
import { useCallback, useEffect, useImperativeHandle, useRef, useState } from "react";
import { useTranslations } from "use-intl";
import { loadBusiness, lookUpBusiness, saveBusiness, searchPlaces } from "@/lib/business/client";
import { type BusinessState, MAX_INDUSTRIES, MAX_PLACES, type Option, REACHES, type Reach, searchKey } from "@/lib/business/profile";
import { SearchPicker } from "./SearchPicker";

export interface BusinessProfileHandle {
	/** Saves what is on screen when it was changed. False when it was not saved. */
	save(): Promise<boolean>;
}

/**
 * A person's industries, reach and places. Claude fills them in once from their website and
 * accounts, where the site has that on (`lookUpFirst`: as soon as this opens, when nothing is
 * there yet); the person changes what is wrong. What is saved is used from then on, not looked up.
 */
export function BusinessProfileForm({ ref, lookUpFirst = false, onState }: { ref?: React.Ref<BusinessProfileHandle>; lookUpFirst?: boolean; onState?: (state: BusinessState) => void }) {
	const t = useTranslations("business");
	const [state, setState] = useState<BusinessState | null>(null);
	const [industries, setIndustries] = useState<Option[]>([]);
	const [reach, setReach] = useState<Reach | null>(null);
	const [places, setPlaces] = useState<Option[]>([]);
	const [changed, setChanged] = useState(false);
	const [busy, setBusy] = useState<"loading" | "looking" | "saving" | null>("loading");
	const [note, setNote] = useState<"loadFailed" | "lookFailed" | "saveFailed" | "nothingFound" | "saved" | null>(null);
	const begun = useRef(false);

	const show = useCallback(
		(next: BusinessState) => {
			setState(next);
			setIndustries(next.profile.industries.flatMap((id) => next.industries.find((i) => i.id === id) ?? []));
			setReach(next.profile.reach);
			setPlaces(next.profile.places);
			setChanged(false);
			onState?.(next);
		},
		[onState],
	);

	const lookUp = useCallback(async () => {
		setBusy("looking");
		setNote(null);
		try {
			const next = await lookUpBusiness();
			show(next);
			if (next.profile.industries.length === 0) setNote("nothingFound");
		} catch {
			setNote("lookFailed");
		} finally {
			setBusy(null);
		}
	}, [show]);

	useEffect(() => {
		if (begun.current) return;
		begun.current = true;
		loadBusiness()
			.then((next) => {
				show(next);
				if (lookUpFirst && next.canLookUp && next.hasPages && next.profile.filledBy === null) return lookUp();
				setBusy(null);
			})
			.catch(() => {
				setNote("loadFailed");
				setBusy(null);
			});
	}, [lookUp, lookUpFirst, show]);

	const save = async (): Promise<boolean> => {
		if (!changed || !state) return true;
		setBusy("saving");
		setNote(null);
		try {
			show(await saveBusiness({ industries: industries.map((i) => i.id), reach, places: places.map((p) => p.id) }));
			setNote("saved");
			return true;
		} catch {
			setNote("saveFailed");
			return false;
		} finally {
			setBusy(null);
		}
	};
	useImperativeHandle(ref, () => ({ save }));

	const all = state?.industries;
	const searchIndustries = useCallback(
		(text: string) => {
			const words = searchKey(text).split(" ").filter(Boolean);
			return (all ?? []).filter((i) => words.every((w) => searchKey(i.label).includes(w)));
		},
		[all],
	);
	const change = <T,>(set: (next: T) => void) => (next: T) => {
		set(next);
		setChanged(true);
		setNote(null);
	};

	if (!state) {
		return (
			<p role={note ? "alert" : "status"} className="text-2 text-text-secondary">
				{note ? t("loadFailed") : t("loading")}
			</p>
		);
	}
	const off = busy !== null;
	return (
		<div data-business-profile className="flex flex-col gap-4" aria-busy={off}>
			{busy === "looking" ? (
				<p role="status" className="text-2 text-text-primary">
					{t("looking")}
				</p>
			) : state.profile.filledBy === "claude" && !changed ? (
				<p className="text-2 text-text-secondary">{t("suggested")}</p>
			) : null}
			<SearchPicker label={t("industries")} placeholder={t("industriesPlaceholder")} value={industries} onChange={change(setIndustries)} search={searchIndustries} max={MAX_INDUSTRIES} disabled={off} />
			<fieldset className="flex flex-col gap-1" disabled={off}>
				<legend className="mb-1 text-2 text-text-primary">{t("reachTitle")}</legend>
				<div className="flex flex-wrap gap-x-4 gap-y-1">
					{REACHES.map((r) => (
						<label key={r} className="flex items-center gap-2 text-2 text-text-primary">
							<input type="radio" className="accent-primary" checked={reach === r} onChange={() => change(setReach)(r)} />
							{t(`reach.${r}`)}
						</label>
					))}
				</div>
			</fieldset>
			<SearchPicker label={t("places")} placeholder={t("placesPlaceholder")} value={places} onChange={change(setPlaces)} search={searchPlaces} max={MAX_PLACES} disabled={off} />
			{note ? (
				<p role={note === "saved" || note === "nothingFound" ? "status" : "alert"} className={`text-2 ${note === "saved" || note === "nothingFound" ? "text-text-primary" : "text-red-11"}`}>
					{t(note)}
				</p>
			) : null}
			{lookUpFirst ? null : (
				<div className="flex flex-wrap items-center gap-2">
					<Button size="sm" disabled={off || !changed} onClick={() => void save()}>
						{busy === "saving" ? t("saving") : t("save")}
					</Button>
					{state.canLookUp && state.hasPages ? (
						<Button size="sm" variant="outline" disabled={off} onClick={() => void lookUp()}>
							{t("lookUp")}
						</Button>
					) : null}
				</div>
			)}
		</div>
	);
}
