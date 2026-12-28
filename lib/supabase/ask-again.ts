/**
 * For a check whose "no" loses something for good, such as a finished job's result. The access checks answer no when a
 * read failed as well as when there is no access, so a no is asked again before it counts.
 */
export const ASK_AGAIN = { afterMs: [300, 1500] };

export async function askedAgain(allowed: () => Promise<boolean>): Promise<boolean> {
	for (const ms of ASK_AGAIN.afterMs) {
		if (await allowed()) return true;
		await new Promise((resolve) => setTimeout(resolve, ms));
	}
	return allowed();
}
