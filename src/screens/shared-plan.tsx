/** The head of a plan's page. Never in a search engine: a plan is for whoever is given its link. */
export function sharedPlanHead(page: { title: string; description: string } | undefined) {
	const { title, description } = page ?? {};
	return {
		meta: [
			...(title ? [{ title }, { property: "og:title", content: title }] : []),
			...(description ? [{ name: "description", content: description }, { property: "og:description", content: description }] : []),
			{ name: "robots", content: "noindex, nofollow" },
			// The address is the key to the page: sites it links to are not told it.
			{ name: "referrer", content: "no-referrer" },
		],
	};
}
