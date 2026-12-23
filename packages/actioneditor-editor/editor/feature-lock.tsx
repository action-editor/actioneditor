import { Lock } from "lucide-react";
import type React from "react";
import type { TrialBucket } from "@/lib/job/requirements";
import type { Feature } from "@/lib/plan/grants";
import { trialFree, useTrialLeft } from "@/lib/plan/trial-meter";
import {
	featureLocked,
	requestSignup,
	requestUpgrade,
	type SignupReason,
	trialLeftLabel,
	upgradeOffersForFeature,
} from "@/lib/plan/upgrade-offers";
import { useUIStore } from "../stores/ui-store";

/**
 * Whether this account's plan covers `feature`. Nothing is locked with
 * `ENTITLEMENTS_ENFORCE=0` (shadow mode), or when the plan could not be read. With `bucket`,
 * a Free account's trial credits keep it open while any are left, and
 * `trialLeft` says how many.
 *
 * A guest (nobody signed in, work on this device) is locked out of every
 * paid feature; `guard()` then opens the sign-up prompt instead of the
 * upgrade prompt.
 *
 * `guard()` is for click handlers: it opens the prompt and returns false when
 * locked, so the handler can stop before calling the server.
 */
export function useFeatureLock(
	feature: Feature,
	bucket?: TrialBucket,
	signupReason: SignupReason = "cloud",
): { locked: boolean; guest: boolean; trialLeft: number | null; trialFree: boolean; guard: () => boolean } {
	const guest = useUIStore((s) => s.sessionMode === "guest");
	const planLocked = useUIStore((s) => featureLocked(s.capabilities, feature));
	const left = useTrialLeft(planLocked && !guest ? bucket : undefined);
	// Before the credits are read (undefined) the server decides; null means the plan covers it.
	const locked = guest || (planLocked && (!bucket || left === 0));
	return {
		locked,
		guest,
		trialLeft: !guest && planLocked && typeof left === "number" && left > 0 ? left : null,
		// Bought credits are not called free.
		trialFree: bucket ? trialFree(bucket) : true,
		guard: () => {
			if (!locked) return true;
			if (guest) requestSignup(feature, signupReason);
			else requestUpgrade(feature, bucket && left === 0 ? { bucket, remaining: 0 } : undefined);
			return false;
		},
	};
}

/** Small "Upgrade" mark for a button whose work needs a paid plan, "Sign up" for a guest, or "3 free left" while credits last. */
export const FeatureLockBadge: React.FC<{ feature: Feature; bucket?: TrialBucket }> = ({ feature, bucket }) => {
	const { locked, guest, trialLeft, trialFree: free } = useFeatureLock(feature, bucket);
	if (trialLeft !== null) {
		return (
			<span
				data-trial-left={trialLeft}
				className="inline-flex items-center rounded px-1 py-px text-9px font-semibold uppercase tracking-wide bg-emerald-9/15 text-emerald-11"
			>
				{trialLeftLabel(trialLeft, free)}
			</span>
		);
	}
	if (!locked) return null;
	// "Upgrade" promises a plan: a site that sells none for this shows no mark (the click still says where it can run).
	if (!guest && upgradeOffersForFeature(feature).length === 0) return null;
	return (
		<span
			data-feature-lock={guest ? "signup" : "upgrade"}
			className="inline-flex items-center gap-0.5 rounded px-1 py-px text-9px font-semibold uppercase tracking-wide bg-amber-9/15 text-amber-11"
		>
			<Lock size={9} />
			{guest ? "Sign up" : "Upgrade"}
		</span>
	);
};
