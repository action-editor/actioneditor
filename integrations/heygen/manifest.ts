import { defineIntegration } from "../define";

// A person's own HeyGen account, reached with the API key they type in Settings. Nothing here is
// switched on by an env var: the key is per account (lib/credentials/provider-credentials.ts). README.md has
// what HeyGen needs, what it leaves in the account, and the terms an operator should read.
export default defineIntegration({
	id: "heygen",
	label: "HeyGen",
	kind: "compute",
	summary: "Browse a person's own HeyGen avatars, voices, templates and videos, copy the files into their library, and make avatar videos there with their own API key.",
	enabledWhen: [],
	env: [],
	// Its requests go through core's provider routes (app/api/providers/), which it does not own.
	routes: [],
	// HeyGen calls core's /api/providers/webhook/<token> (the per-request callback_url): unsigned,
	// tried once, and only ever a hint to ask HeyGen again with the key.
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: ["lib/generators (the provider contract, the job row and the import)", "lib/credentials/provider-credentials.ts (the person's stored key)"],
	provider: {
		capabilities: ["video.generate", "image.generate", "account.browse"],
		credentialFields: [{ key: "apiKey", label: "API key", secret: true }],
		keysUrl: "https://platform.heygen.com/api-keys",
		docsUrl: "https://developers.heygen.com/docs/quick-start",
		credentialScope: "user",
		outputPolicy: {
			trainingExcluded: true,
			reason:
				"HeyGen's Terms of Service (heygen.com/terms, read 2026-12-01) forbid using the service to build competing products and say nothing that permits training a model on its output, and HeyGen has given no written permission.",
			// The same terms: disclose that output is AI-made where the law requires it.
			aiDisclosure: true,
		},
		browse: [
			// Opens on the person's own avatar groups and a "HeyGen avatars" folder; a group opens into looks.
			{ kind: "avatars", label: "Avatars", media: "image", importable: false, pickable: true },
			// Opens on the person's own voices and a "HeyGen voices" folder; typed text searches HeyGen's library.
			{ kind: "voices", label: "Voices", media: "audio", importable: false, pickable: true, searchable: true },
			// Each template is also a model to generate with (template:<id>).
			{ kind: "templates", label: "Templates", media: "image", importable: false, pickable: false },
			{ kind: "videos", label: "Videos", media: "video", importable: true, pickable: false, searchable: true },
			{ kind: "translations", label: "Translations", media: "video", importable: true, pickable: false },
			{ kind: "lipsyncs", label: "Lipsyncs", media: "video", importable: true, pickable: false },
			// Beta at HeyGen: pictures, clips and sounds uploaded to the account.
			{ kind: "assets", label: "Files", media: "image", importable: true, pickable: false },
			// The kit's logo is the file that can be copied.
			{ kind: "brand_kits", label: "Brand kits", media: "image", importable: true, pickable: false },
		],
	},
});
