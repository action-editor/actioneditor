/**
 * The browser's half of a `"use server"` function (see vite-use-server.ts):
 * sends the arguments to POST /api/server-action and gives back what the
 * function returned. A redirect the function asked for is followed, and the
 * page's data is read again when the function said a page changed
 * (`revalidatePath`).
 */
import { fromCrossJSON, toCrossJSON } from "seroval";

export const SERVER_ACTION_PATH = "/api/server-action";

type Reply =
	| { ok: true; value: unknown; refresh: boolean }
	| { ok: false; redirect: string }
	| { ok: false; notFound: true }
	| { ok: false; error: string };

type RouterOnWindow = {
	invalidate: () => Promise<void>;
	navigate: (to: { href: string }) => Promise<void>;
};

function router(): RouterOnWindow | undefined {
	return (window as unknown as { __TSR_ROUTER__?: RouterOnWindow }).__TSR_ROUTER__;
}

export async function callServerAction(moduleId: string, name: string, args: unknown[]): Promise<unknown> {
	// A form's fields (files included) travel as form fields; everything else
	// as one serialized value. `{ $form: n }` marks where the nth form goes.
	const body = new FormData();
	let forms = 0;
	const plain = args.map((arg) => {
		if (!(arg instanceof FormData)) return arg;
		const index = forms++;
		for (const [key, value] of arg.entries()) body.append(`${index}:${key}`, value);
		return { $form: index };
	});
	body.set("__action", JSON.stringify({ moduleId, name }));
	body.set("__args", JSON.stringify(toCrossJSON(plain)));

	const response = await fetch(SERVER_ACTION_PATH, { method: "POST", body, credentials: "same-origin" });
	let reply: Reply;
	try {
		reply = fromCrossJSON(await response.json(), { refs: new Map() }) as Reply;
	} catch {
		throw new Error(`Server action failed (${response.status})`);
	}

	if (reply.ok) {
		if (reply.refresh) void router()?.invalidate();
		return reply.value;
	}
	if ("redirect" in reply) {
		const r = router();
		if (r && reply.redirect.startsWith("/")) await r.navigate({ href: reply.redirect });
		else window.location.assign(reply.redirect);
		// A redirecting action never resolves for its caller.
		return new Promise(() => {});
	}
	if ("notFound" in reply) throw new Error("Not found");
	throw new Error(reply.error);
}
