/**
 * Hugging Face storage as core's storage registry lists it
 * (lib/storage/registry.ts; the contract is lib/storage/providers/definition.ts).
 * Server only: the browser-safe half is ./reader.ts.
 */
import { defineStorageProvider } from "@/lib/storage/providers/definition";
import { huggingFaceMyFiles } from "./account-my-files";
import { huggingFaceConnect } from "./connect";
import { huggingFaceStorage } from "./reader";
import { huggingFaceWriter } from "./writer";

export const huggingFaceDefinition = defineStorageProvider({
	id: "huggingface",
	provider: "huggingface",
	label: "Hugging Face",
	reader: huggingFaceStorage,
	writer: huggingFaceWriter,
	connect: huggingFaceConnect,
	// Public buckets and repositories need no credential; private buckets are read with the person's S3 keys.
	share: { access: "public" },
	myFiles({ location, creds, url, store }) {
		return creds.huggingface ? huggingFaceMyFiles({ root: location, url, store, creds: creds.huggingface }) : undefined;
	},
	ui: {
		help: { key: "hfKeysHint" },
		fields: [
			// The user or organization whose buckets the keys are for.
			{ name: "namespace", label: { key: "hfNamespace" }, placeholder: { key: "hfNamespacePlaceholder" }, keep: true },
			{ name: "accessKeyId", label: { key: "accessKeyId" } },
			{ name: "secretAccessKey", label: { key: "secretAccessKey" }, secret: true },
		],
		connectLabel: { key: "hfConnect" },
		destination: { bucketPlaceholder: { key: "hfBucketPlaceholder" }, help: { key: "hfDestHint" } },
	},
	capabilities: { connectionReadsLinks: true, myFilesFolders: "prefix" },
	listOrder: { connect: 4, writer: 4 },
});
