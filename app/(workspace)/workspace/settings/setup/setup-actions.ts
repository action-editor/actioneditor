"use server";

import { cookies } from "@/src/web/request";
import { ADMIN_COOKIE, adminSignInMissing } from "@/lib/admin/session";
import { getSessionOwner } from "@/lib/auth/session";
import { runSetupCheck, type SetupCheck } from "@/lib/settings/checks";
import type { SetupView } from "@/lib/settings/setup";
import { applyStoredSettings, SetupSettingError, saveStoredSetting } from "@/lib/settings/store";
import { loadSetupView } from "./load";

class NotOwnerError extends Error {
	constructor(
		message: string,
		readonly code = "notOwner",
	) {
		super(message);
	}
}

/** The owner, signed in to /admin too on an install with a setup token (lib/admin/session.ts). */
async function requireOwner(): Promise<{ internalUserId: string }> {
	const owner = await getSessionOwner();
	if (!owner) throw new NotOwnerError("Only the install's owner (an ADMIN_EMAILS address) can change setup.");
	const missing = adminSignInMissing((await cookies()).get(ADMIN_COOKIE)?.value, owner.internalUserId);
	if (missing) throw new NotOwnerError(missing.message, "adminSignIn");
	return owner;
}

/** `code` (with `values`) names the error under setup.errors, for the reader's language; `error` is the English. */
export type SetupActionResult =
	| { ok: true; view: SetupView }
	| { ok: false; error: string; code?: string; values?: Record<string, string> };

/** Store one setting, or remove it with an empty value. Database mode only. */
export async function saveSetupSettingAction(name: string, value: string): Promise<SetupActionResult> {
	try {
		const owner = await requireOwner();
		await saveStoredSetting(String(name), String(value ?? ""), { userId: owner.internalUserId });
		return { ok: true, view: await loadSetupView() };
	} catch (err) {
		if (err instanceof SetupSettingError) return { ok: false, error: err.message, code: err.code, values: err.values };
		if (err instanceof NotOwnerError) return { ok: false, error: err.message, code: err.code };
		return err instanceof Error ? { ok: false, error: err.message } : { ok: false, error: "That could not be saved.", code: "saveFailed" };
	}
}

/** Ask a provider whether the keys it has now are accepted. */
export async function testSetupProviderAction(id: string): Promise<SetupCheck> {
	try {
		await requireOwner();
		await applyStoredSettings({ force: true });
		return await runSetupCheck(String(id));
	} catch (err) {
		if (err instanceof NotOwnerError) return { ok: false, detail: err.message, code: err.code };
		return err instanceof Error ? { ok: false, detail: err.message } : { ok: false, detail: "The test failed.", code: "testFailed" };
	}
}
