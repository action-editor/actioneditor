/**
 * Whether the first-visit questions (packages/actioneditor-editor/editor/OnboardingDialog.tsx) are
 * out of the way in this page. The first tour and the model download offer wait for it.
 */
let settled = false;

export function onboardingSettled(): boolean {
	return settled;
}

/** Answered, skipped, not needed, or not known: nothing waits on the questions any longer. */
export function settleOnboarding(): void {
	settled = true;
}
