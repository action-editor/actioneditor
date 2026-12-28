"use client";

/**
 * The first-visit question, before the first tour: what the person wants from the app. Asked once
 * per account (`users.onboarded_at`), the first time they are in the editor signed in, so someone
 * who began as a guest is asked after signing up. Closing it counts as skipping. The Welcome tour
 * and the model download offer wait for it (lib/onboarding/state.ts), and never for long: when the
 * answer cannot be read, nothing is asked.
 */

import { Button, Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@actioneditor/ui";
import { useEffect, useState } from "react";
import { useTranslations } from "use-intl";
import { nobodyToAnswer } from "@/lib/editor/web-confirm";
import { loadOnboarding, saveOnboarding } from "@/lib/onboarding/client";
import type { Goal } from "@/lib/onboarding/goals";
import { settleOnboarding } from "@/lib/onboarding/state";
import { getEditorHost } from "@/packages/editor-host";
import { GoalsPicker } from "./GoalsPicker";

const READ_TIMEOUT_MS = 8_000;
let claimed = false;

export function OnboardingDialog() {
	const t = useTranslations("onboarding");
	// The editor can be mounted twice in a page: one of them asks.
	const [mine] = useState(() => {
		if (claimed) return false;
		claimed = true;
		return true;
	});
	const [open, setOpen] = useState(false);
	const [goals, setGoals] = useState<Goal[]>([]);
	const [saving, setSaving] = useState(false);
	const [failed, setFailed] = useState(false);

	useEffect(() => {
		if (!mine) return;
		if (getEditorHost().identity.promptForAccount || nobodyToAnswer(window as Parameters<typeof nobodyToAnswer>[0])) {
			settleOnboarding();
			return;
		}
		let gone = false;
		let poll: ReturnType<typeof setInterval> | undefined;
		loadOnboarding(AbortSignal.timeout(READ_TIMEOUT_MS))
			.then((state) => {
				if (gone) return;
				if (!state.signedIn || state.onboarded) {
					settleOnboarding();
					return;
				}
				setGoals(state.goals);
				// Not over a window the address opened (an import, Settings).
				const ask = () => {
					if (document.querySelector("[role='dialog'][data-state='open']")) return;
					clearInterval(poll);
					setOpen(true);
				};
				poll = setInterval(ask, 500);
				ask();
			})
			.catch(() => {
				if (!gone) settleOnboarding();
			});
		return () => {
			gone = true;
			clearInterval(poll);
		};
	}, [mine]);

	if (!mine) return null;

	const finish = () => {
		setOpen(false);
		settleOnboarding();
	};

	/** Skipping never keeps the person here: if it is not saved, they are asked again another day. */
	const skip = () => {
		if (saving) return;
		void saveOnboarding({ done: true }).catch(() => undefined);
		finish();
	};

	const save = async () => {
		setSaving(true);
		setFailed(false);
		try {
			await saveOnboarding({ goals, done: true });
			finish();
		} catch {
			setFailed(true);
		} finally {
			setSaving(false);
		}
	};

	return (
		<Dialog open={open} onOpenChange={(next) => (next ? undefined : skip())}>
			{/* A click beside it is not an answer; Escape, the cross and Skip are. */}
			<DialogContent data-onboarding onInteractOutside={(e) => e.preventDefault()} className="max-h-[90dvh] overflow-y-auto">
				<DialogHeader>
					<DialogTitle>{t("title")}</DialogTitle>
					<DialogDescription>{t("hint")}</DialogDescription>
				</DialogHeader>
				<GoalsPicker legend={t("title")} value={goals} disabled={saving} onChange={setGoals} />
				{failed ? (
					<p role="alert" className="text-2 text-red-11">
						{t("saveFailed")}
					</p>
				) : null}
				<DialogFooter className="gap-2">
					<Button variant="ghost" disabled={saving} onClick={skip}>
						{t("skip")}
					</Button>
					<Button disabled={saving || goals.length === 0} onClick={() => void save()}>
						{saving ? t("saving") : t("continue")}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
