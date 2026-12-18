/**
 * How a server action says that what a page shows has changed:
 * `revalidatePath` and `revalidateTag` (the names are Next.js's `next/cache`,
 * which the actions were written against). Server only.
 *
 * Start keeps no rendered pages on the server, so there is nothing to clear.
 * A call marks the action's run, and the server-action route then tells the
 * browser to read its page's data again.
 */
import { AsyncLocalStorage } from "node:async_hooks";

type ActionRun = { refresh: boolean };

const runs = new AsyncLocalStorage<ActionRun>();

/** Runs a server action, and reports whether it said a page changed. */
export async function runServerAction<T>(fn: () => Promise<T>): Promise<{ value: T; refresh: boolean }> {
	const run: ActionRun = { refresh: false };
	const value = await runs.run(run, fn);
	return { value, refresh: run.refresh };
}

export function revalidatePath(_path: string, _type?: "page" | "layout"): void {
	const run = runs.getStore();
	if (run) run.refresh = true;
}

export function revalidateTag(_tag: string): void {
	const run = runs.getStore();
	if (run) run.refresh = true;
}
