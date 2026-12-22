import { defineIntegration } from "../define";

export default defineIntegration({
	id: "huggingface",
	label: "Hugging Face",
	kind: "storage",
	summary:
		"Hugging Face buckets (S3-like storage on the Hub) and dataset and model repositories. A pasted link to a public one becomes linked media with nothing to set up. With a Hugging Face connection, private buckets are read too, and a bucket can be chosen for what a person uploads or makes (./writer.ts), browsed in My Files. A connection is made by signing in (one click, when the site has a Hugging Face app: a bucket is then made for the person, and only this site's buckets are reached), or by typing a username and S3 keys made from an access token (any bucket of theirs).",
	enabledWhen: [],
	env: [],
	routes: ["huggingface"],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/storage/providers (the storage provider contract and registry, and sigv4.ts)",
		"lib/share/links.ts (share_links: the record of a pasted link and its linked files)",
		"lib/storage/connections.ts (storage_connections: the record of a person's sign-in or S3 keys)",
		"lib/compute/hf-oauth.ts and lib/site/manifest.ts huggingFaceClientId (the site's Hugging Face app and its sign-in, shared with the person's own Space)",
		"lib/storage/direct-upload.ts (a page's Xet upload into a signed-in connection's bucket, with Hugging Face's library)",
		"src/web/vite-browser-only.ts SERVER_STAND_INS (the server build's stand-in for the library's WebAssembly hasher: ./gearhash-plain.ts)",
		"public/oauth/hf-callback.html (the app's one return address, which hands a storage sign-in to ./routes/callback.ts)",
		"integrations/s3 (its My Files browser, reused over Hugging Face's S3-compatible endpoint)",
	],
});
