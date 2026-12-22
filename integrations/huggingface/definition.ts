/**
 * Hugging Face storage as core's storage registry lists it
 * (lib/storage/registry.ts; the contract is lib/storage/providers/definition.ts).
 * Server only: the browser-safe half is ./reader.ts.
 */
import { defineStorageProvider } from "@/lib/storage/providers/definition";
import { huggingFaceMyFiles } from "./account-my-files";
import { HUGGINGFACE_CALLBACK_PATH, HUGGINGFACE_START_PATH, huggingFaceConnect } from "./connect";
import { huggingFaceStorage } from "./reader";
import { huggingFaceWriter } from "./writer";

export const huggingFaceDefinition = defineStorageProvider({
	id: "huggingface",
	provider: "huggingface",
	label: "Hugging Face",
	reader: huggingFaceStorage,
	writer: huggingFaceWriter,
	connect: huggingFaceConnect,
	// Public buckets and repositories need no credential; private buckets are read with the person's connection.
	share: { access: "public" },
	myFiles({ location, creds, url, store }) {
		return creds.huggingface ? huggingFaceMyFiles({ root: location, url, store, creds: creds.huggingface }) : undefined;
	},
	ui: {
		// Signing in starts and ends on this plugin's routes (./routes/); the keys form is the other way.
		oauth: { startPath: HUGGINGFACE_START_PATH, callbackPath: HUGGINGFACE_CALLBACK_PATH },
		help: { key: "hfKeysHint" },
		fields: [
			// The user or organization whose buckets the keys are for.
			{ name: "namespace", label: { key: "hfNamespace" }, placeholder: { key: "hfNamespacePlaceholder" }, keep: true },
			{ name: "accessKeyId", label: { key: "accessKeyId" } },
			{ name: "secretAccessKey", label: { key: "secretAccessKey" }, secret: true },
		],
		connectLabel: { key: "hfConnect" },
		// No bucket named: a signed-in connection has one made (./writer.ts).
		destination: { bucketPlaceholder: { key: "hfBucketPlaceholder" }, bucketOptional: true, help: { key: "hfDestHint" } },
	},
	capabilities: { connectionReadsLinks: true, myFilesFolders: "prefix" },
	listOrder: { connect: 4, writer: 4 },
});
