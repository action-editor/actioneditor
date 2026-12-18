import { defineIntegration } from "../define";

export default defineIntegration({
	id: "s3",
	label: "Amazon S3",
	kind: "storage",
	summary:
		"A pasted link to an S3 bucket or folder becomes linked media, read in place. Public buckets need no AWS account, key or app. Buckets that are not public are read with the person's own access keys, or with a role in their account that this install assumes.",
	enabledWhen: [],
	env: [
		{
			name: "S3_CONNECT_ACCESS_KEY_ID",
			secret: false,
			about: "Optional. Access key of an IAM user in this install's AWS account that may call sts:AssumeRole, for connecting S3 by role. Without it only access keys are offered.",
		},
		{ name: "S3_CONNECT_SECRET_ACCESS_KEY", secret: true, about: "That IAM user's secret access key." },
		{
			name: "S3_CONNECT_ACCOUNT_ID",
			secret: false,
			about: "Optional. This install's 12-digit AWS account id, shown to people for their role's trust policy; asked of AWS when unset.",
		},
	],
	routes: [],
	webhooks: [],
	crons: [],
	tables: [],
	mcpTools: [],
	dependsOn: [
		"lib/storage/providers (the storage provider contract and registry)",
		"lib/share/links.ts (share_links: the record of a pasted link and its linked files)",
		"lib/storage/connections.ts (storage_connections: the record of a person's keys or role)",
	],
	operatorSetup: {
		url: "https://console.aws.amazon.com/iam/home",
		label: "AWS IAM",
		steps: "Optional, only to offer connecting S3 with a role: make an IAM user that may only call sts:AssumeRole and create an access key for it. People can always connect S3 with their own keys without this.",
	},
});
