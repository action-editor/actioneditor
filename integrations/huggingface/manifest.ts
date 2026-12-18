import { defineIntegration } from "../define";

export default defineIntegration({
	id: "huggingface",
	label: "Hugging Face",
	kind: "storage",
	summary:
		"Hugging Face buckets (S3-like storage on the Hub) and dataset and model repositories. A pasted link to a public one becomes linked media with nothing to set up. With a Hugging Face connection (a username and S3 keys made from an access token), private buckets are read too, and a bucket can be chosen for what a person uploads or makes (./writer.ts), browsed in My Files.",
	enabledWhen: [],
	env: [],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/storage/providers (the storage provider contract and registry, and sigv4.ts)",
		"lib/share/links.ts (share_links: the record of a pasted link and its linked files)",
		"lib/storage/connections.ts (storage_connections: the record of a person's S3 keys)",
		"integrations/s3 (its My Files browser, reused over Hugging Face's S3-compatible endpoint)",
	],
});
