"use client";

import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { loadOnboarding, saveOnboarding } from "@/lib/onboarding/client";
import { type Goal, GOALS } from "@/lib/onboarding/goals";
import { publicSite } from "@/lib/site/public-site";

/** The goals as a list of checkboxes; any number may be ticked. */
export function GoalsPicker({
	legend,
	value,
	disabled = false,
	onChange,
}: {
	/** Names the group for a screen reader; the visible heading is the caller's. */
	legend: string;
	value: readonly Goal[];
	disabled?: boolean;
	onChange: (goals: Goal[]) => void;
}) {
	const t = useTranslations("onboarding.goals");
	return (
		<fieldset disabled={disabled} className="flex flex-col gap-2 disabled:opacity-60">
			<legend className="sr-only">{legend}</legend>
			{GOALS.map((goal) => (
				<label
					key={goal}
					className="flex cursor-pointer items-center gap-3 rounded-lg border border-border bg-background-tertiary p-3 text-2 text-text-primary hover:border-primary has-checked:border-primary"
				>
					<input
						type="checkbox"
						data-goal={goal}
						className="h-4 w-4 shrink-0 accent-primary"
						checked={value.includes(goal)}
						onChange={(e) => onChange(GOALS.filter((g) => (g === goal ? e.target.checked : value.includes(g))))}
					/>
					{t(goal)}
				</label>
			))}
		</fieldset>
	);
}

/** Settings → General: the account's goals, saved as they are ticked. */
export function GoalsSetting() {
	const t = useTranslations("onboarding");
	const [goals, setGoals] = useState<Goal[] | null>(null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState<"loadFailed" | "saveFailed" | null>(null);

	useEffect(() => {
		const stop = new AbortController();
		loadOnboarding(stop.signal)
			.then((state) => setGoals(state.goals))
			.catch(() => {
				if (!stop.signal.aborted) setError("loadFailed");
			});
		return () => stop.abort();
	}, []);

	const save = async (next: Goal[]) => {
		const before = goals;
		setGoals(next);
		setSaving(true);
		setError(null);
		try {
			await saveOnboarding({ goals: next });
		} catch {
			setGoals(before);
			setError("saveFailed");
		} finally {
			setSaving(false);
		}
	};

	return (
		<div className="space-y-2" data-goals-setting>
			<h3 className="text-2 font-medium text-text-primary">{t("settingsTitle")}</h3>
			<p className="text-1 text-text-muted">{t("settingsHint", { site: publicSite().name })}</p>
			<GoalsPicker legend={t("settingsTitle")} value={goals ?? []} disabled={goals === null || saving} onChange={(next) => void save(next)} />
			{error ? (
				<p role="alert" className="text-1 text-red-11">
					{t(error)}
				</p>
			) : null}
		</div>
	);
}
