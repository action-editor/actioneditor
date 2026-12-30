"use client";

/** What a plan's videos are to be about: the directions Claude found on the business's pages, two at most, and the person's own words. */

import { Input } from "@actioneditor/ui";
import { useId } from "react";
import { useTranslations } from "use-intl";
import { MAX_CHOSEN, MAX_WORDS, type ResearchState } from "@/lib/business/client-plan";

export type Direction = Pick<ResearchState, "chosen" | "words">;

export function PlanDirection({ offered, value, onChange, disabled }: { offered: readonly string[]; value: Direction; onChange: (value: Direction) => void; disabled: boolean }) {
	const t = useTranslations("clientPlans");
	const id = useId();
	const { chosen, words } = value;
	return (
		<div className="flex flex-col gap-3">
			{offered.length ? (
				<fieldset disabled={disabled} aria-describedby={`${id}-about`} className="flex flex-col gap-2">
					<legend className="mb-1 text-2 text-text-primary">{t("directions")}</legend>
					<p id={`${id}-about`} className="text-1 text-text-secondary">
						{t("directionsAbout", { max: MAX_CHOSEN })}
					</p>
					<div className="flex flex-wrap gap-2">
						{offered.map((name) => {
							const on = chosen.includes(name);
							return (
								<label key={name} className="flex cursor-pointer items-center gap-2 rounded-md border border-border px-3 py-1.5 text-2 text-text-primary has-checked:border-primary has-disabled:cursor-default has-disabled:opacity-60">
									<input type="checkbox" className="h-4 w-4 accent-primary" checked={on} disabled={!on && chosen.length >= MAX_CHOSEN} onChange={() => onChange({ words, chosen: offered.filter((o) => (o === name ? !on : chosen.includes(o))) })} />
									{name}
								</label>
							);
						})}
					</div>
				</fieldset>
			) : null}
			<label htmlFor={`${id}-words`} className="flex flex-col gap-1 text-2 text-text-primary">
				{t("directionWords")}
				<Input id={`${id}-words`} value={words} maxLength={MAX_WORDS} disabled={disabled} placeholder={t("directionPlaceholder")} onChange={(e) => onChange({ chosen, words: e.target.value })} />
			</label>
		</div>
	);
}
