/**
 * The email somebody gets once after buying: thanks, what they bought, and what the site's owner wrote for
 * that product (/admin → Access, "After they buy") with its link, such as the one to book a call. Where the
 * site has a BeeHiiv automation for it (Site → Newsletter) BeeHiiv sends it, with each buyer's own values in
 * the place of {{purchase_name}} and the other fields (docs/marketing-fields.md); else the site sends the same
 * email itself (after-purchase.ts). In English, like the app's other emails. Browser-safe.
 */
import type { AfterPurchase } from "@/lib/access/types";
import { emailLook, escaped, fillFields } from "@/lib/business/plan-email";
import type { SiteDesign } from "@/lib/site/design";

export const PURCHASE_FIELDS = ["purchase_name", "purchase_note", "purchase_link", "purchase_link_label"] as const;
export type PurchaseValues = Record<(typeof PURCHASE_FIELDS)[number], string>;

/** A buyer's values. The link always leads somewhere, to their account when the owner gave none: an empty address would break the button. */
export const purchaseValues = (product: string, after: AfterPurchase, account: string): PurchaseValues => ({
	purchase_name: product.replace(/\s+/g, " ").trim(),
	purchase_note: after.text.replace(/\s+/g, " ").trim() || "It is on your account now.",
	purchase_link: after.link || account,
	purchase_link_label: after.link ? after.label || "Open it" : "Open your account",
});

export interface PurchaseEmail {
	subject: string;
	/** The line under the subject in an inbox. */
	preview: string;
	html: string;
}

/** With the fields in it, to paste into BeeHiiv. `news`: it also brings the site's news, which the list's own link at the end stops. */
export function purchaseEmail({ site, support, design, news = true }: { site: string; support: string | null; design: SiteDesign | null; news?: boolean }): PurchaseEmail {
	const { c, box, line, button } = emailLook(design);
	const small = (inside: string) => line("p", 14, 20, c.muted, inside, "margin:16px 0 0");
	const link = (href: string, words: string) => `<a href="${href}" style="color:${c.link};text-decoration:underline">${words}</a>`;
	return {
		subject: "Thank you for your purchase: {{purchase_name}}",
		preview: "What you bought and what to do next.",
		html: box([
			'<tr><td style="padding:24px">',
			line("h1", 24, 32, c.text, "Thank you for your purchase", "margin:0;font-weight:700"),
			line("p", 16, 24, c.text, "You bought {{purchase_name}}.", "margin:12px 0 0"),
			line("p", 16, 24, c.text, "{{purchase_note}}", "margin:12px 0 20px"),
			button("{{purchase_link}}", "{{purchase_link_label}}"),
			small(`If the button does not open, use this address: ${link("{{purchase_link}}", "{{purchase_link}}")}`),
			small("What you bought is on the account with this email address."),
			news ? small(`This address also gets ${escaped(site)}'s emails: post ideas and news that are part of the service. The link at the end of each one stops them.`) : "",
			support ? small(`Questions? Write to ${link(`mailto:${escaped(support)}`, escaped(support))}.`) : "",
			"</td></tr>",
		]),
	};
}

/** The same email as one buyer gets it from the site itself. */
export function filledPurchaseEmail(email: PurchaseEmail, values: PurchaseValues, { support }: { support: string | null }): { subject: string; html: string; text: string } {
	return {
		subject: fillFields(email.subject, values, false),
		html: fillFields(email.html, values),
		text: [
			"Thank you for your purchase",
			`You bought ${values.purchase_name}.`,
			values.purchase_note,
			`${values.purchase_link_label}: ${values.purchase_link}`,
			"What you bought is on the account with this email address.",
			...(support ? [`Questions? Write to ${support}.`] : []),
		].join("\n\n"),
	};
}
