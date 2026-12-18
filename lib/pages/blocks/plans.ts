import { defineBlock } from "./define";

/** The install's plans: Free, then every plan on sale (lib/plan/tiers.ts), as the upgrade grid shows them. */
export const plansBlock = defineBlock({
	type: "plans",
	label: "Plans",
	summary: "Free and every plan on sale, with their prices",
	fields: [
		{ key: "title", label: "Title", kind: "text", max: 160 },
		{ key: "sub", label: "Text under the title", kind: "textarea", max: 500, help: "Shown while at least one paid plan is on sale." },
		{ key: "subNoPlans", label: "Text under the title, nothing on sale", kind: "textarea", max: 500, help: "Shown while only Free is offered." },
	],
	empty: () => ({ title: "Plans", sub: "", subNoPlans: "" }),
});
