/**
 * This project's one site. What a fork changes to run the app under its own name: the name,
 * the `?site=` value that opens it on any host outside production, and the title and description
 * every page starts from. Its address is not here: the owner sets it in /admin → Site → Address
 * (or the build names it, `PUBLIC_APP_URL`). Pure data; ./host.ts holds the rules that read it.
 */
export const site = {
	id: "action-editor",
	name: "Action Editor",
	/** `?site=<this>` opens the site on any host outside production (localhost). */
	devOverride: "action-editor",
	metadata: {
		title: "Action Editor",
		description: "Create, edit, and share.",
	},
	/**
	 * This site's own Hugging Face OAuth app (registered 2026-12-07; public, PKCE needs no secret) and the
	 * name of the private bucket "Keep a copy" makes in a person's account when they sign in with it.
	 * Another site's app gets `action-editor-<its id>` (lib/compute/hf-studio.ts hfKeepBucketName): a
	 * sign-in only sees buckets its own app made, so two sites must never share one name.
	 */
	huggingFace: { clientId: "e8c565a1-23e8-40d5-99a7-dd9d01ff7cfd", keepBucket: "action-editor" },
} as const;
