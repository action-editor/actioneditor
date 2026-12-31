/**
 * To the site's owners: something was bought, or somebody on a plan page wants a bigger plan than the one they
 * pay for (lib/pages/plan-sales.ts). Without who it is: that is in the payment and on the plan. Pure. In
 * English, like the app's other emails.
 */

import { type Message, message, oneLine } from "./claim-email";

/** `plan`: the title of the plan page it was bought from. `thanked`: the buyer's own email went out. `url`: null when no address is known to be the site's. */
export function buildSaleNotice(opts: { product: string; plan: string | null; thanked: boolean; url: string | null }): Message {
	const name = oneLine(opts.product);
	return message(
		`Sold: ${name}`,
		[
			opts.plan ? `Someone bought ${name} from the plan for ${oneLine(opts.plan)}.` : `Someone bought ${name}.`,
			opts.thanked ? "They got the thank-you email with what to do next." : "The thank-you email could not be sent, so write to them yourself: the buyer's address is with the payment, at your payment provider.",
		],
		opts.url ? { label: opts.plan ? "Open the plan" : "Open Admin", url: opts.url } : null,
	);
}

export function buildMoveUpNotice(opts: { product: string; plan: string; url: string | null }): Message {
	const [name, plan] = [oneLine(opts.product), oneLine(opts.plan)];
	return message(
		`${plan} asks for ${name}`,
		[`On the plan for ${plan}, someone asked to move up to ${name}.`, "Nothing was charged and nothing changed. They were told that you will be in touch."],
		opts.url ? { label: "Open the plan", url: opts.url } : null,
	);
}
