import { defineIntegration } from "../define";

// A person's own Higgsfield API account (README.md). Nothing here is switched on by an env var:
// each person types their own key in Settings, and `AI_PROVIDERS` can leave the provider out.
export default defineIntegration({
	id: "higgsfield",
	label: "Higgsfield",
	kind: "compute",
	summary: "Make images and videos in a person's own Higgsfield API account (Soul, Kling, Seedance, Wan and more), with their own key and balance.",
	enabledWhen: [],
	env: [],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: ["lib/generators (the provider contract, the job row and the import)", "lib/credentials/provider-credentials.ts (the person's stored key)"],
	provider: {
		capabilities: ["image.generate", "video.generate", "account.browse"],
		// Sent as `Authorization: Key <id>:<secret>`. The pair pasted whole ("id:secret") into either box is split by the adapter.
		credentialFields: [
			{ key: "keyId", label: "API key ID", secret: false, placeholder: "The key ID from the Higgsfield Console" },
			{ key: "keySecret", label: "API key secret", secret: true, placeholder: "The key secret, shown once when the key is made" },
		],
		keysUrl: "https://console.higgsfield.ai",
		docsUrl: "https://docs.higgsfield.ai",
		// Our affiliate link (the owner supplied it 2026-12-01). The pages that show it say so.
		signupUrl: "https://higgsfield.ai?fpr=actioneditor",
		referral: true,
		credentialScope: "user",
		outputPolicy: {
			trainingExcluded: true,
			reason:
				'Higgsfield\'s Terms of Use 5.2(iv) bar using "the Service, any Outputs, or any data derived therefrom to train, fine-tune, distill, or otherwise transfer knowledge to any machine-learning model, neural network, or artificial intelligence system, whether or not such system competes with the Service" (higgsfield.ai/terms-of-use-agreement, read 2026-12-01).',
			// Terms of Use 5.5 and 11.7, API Terms 12.3: disclose where the law requires, never present an output as human-made.
			aiDisclosure: true,
		},
		// Everything the API can list. It has no call for past generations or uploaded files.
		browse: [
			{ kind: "soul_ids", label: "Soul IDs", media: "image", importable: false, pickable: true },
			{ kind: "soul_styles_v2", label: "Soul V2 styles", media: "image", importable: false, pickable: true },
			{ kind: "soul_styles", label: "Soul styles", media: "image", importable: false, pickable: true },
			{ kind: "restyle_presets", label: "Restyle styles", media: "image", importable: false, pickable: true },
			{ kind: "marketing_presets", label: "Marketing Studio presets", media: "image", importable: false, pickable: true, searchable: true },
			{ kind: "influencer_options", label: "AI Influencer looks", media: "image", importable: false, pickable: true },
		],
	},
});
