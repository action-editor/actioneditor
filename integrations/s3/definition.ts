/**
 * S3 as core's storage registry lists it (lib/storage/registry.ts; the
 * contract is lib/storage/providers/definition.ts). Server only: the
 * browser-safe half is ./reader.ts.
 */
import { defineStorageProvider } from "@/lib/storage/providers/definition";
import { s3MyFiles } from "./account-my-files";
import { s3Connect } from "./connect";
import { s3Storage } from "./reader";
import { s3Writer } from "./writer";

export const s3Definition = defineStorageProvider({
	id: "s3",
	provider: "s3",
	label: "S3",
	reader: s3Storage,
	writer: s3Writer,
	connect: s3Connect,
	// Public buckets need no credential; one the public cannot read is tried with the person's connections.
	share: { access: "public" },
	myFiles({ location, creds, url, store }) {
		const keys = creds.s3;
		const bucket = location.bucket;
		if (!keys || typeof bucket !== "string") return undefined;
		const region = typeof location.region === "string" ? location.region : null;
		return s3MyFiles({
			config: () => ({ bucket, region, keys }),
			rootOf: () => (typeof location.prefix === "string" ? location.prefix : ""),
			url,
			store,
		});
	},
	ui: {
		help: { key: "keysHint" },
		fields: [
			{ name: "accessKeyId", label: { key: "accessKeyId" } },
			{ name: "secretAccessKey", label: { key: "secretAccessKey" }, secret: true },
		],
		connectLabel: { key: "connectKeys" },
		destination: { help: { input: { key: "inS3Hint" }, output: { key: "destS3Hint" } } },
	},
	capabilities: { connectionReadsLinks: true, myFilesFolders: "prefix" },
	listOrder: { connect: 3, writer: 1 },
});
