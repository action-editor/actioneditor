/**
 * Upload an edited local document back to My Files / HighLevel.
 */

import type { SourceProvider } from "@/packages/actioneditor-editor/services/pipeline-source-upload";
import { uploadToSource } from "@/packages/actioneditor-editor/services/pipeline-source-upload";
import {
	canSaveRemoteSource,
	type DocumentRemoteSource,
} from "./remote-source";

function asSourceProvider(provider: string): SourceProvider | null {
	if (provider === "HighLevel" || provider === "SharedStorage") {
		return provider;
	}
	return null;
}

export async function uploadEditedFileToRemoteSource(opts: {
	file: File;
	remote: DocumentRemoteSource;
	/** Called with the line to show when My Files kept the file somewhere other than its usual store. */
	onNotice?: (line: string) => void;
}): Promise<DocumentRemoteSource> {
	const { file, remote } = opts;
	if (!canSaveRemoteSource(remote)) {
		throw new Error("This file is not linked to a writable cloud source.");
	}
	const provider = asSourceProvider(remote.provider ?? "");
	if (!provider) {
		throw new Error("This file is not linked to a writable cloud source.");
	}
	const sourceId =
		provider === "SharedStorage"
			? remote.sourceId || "__shared_storage__"
			: remote.sourceId;
	if (!sourceId) {
		throw new Error("Missing cloud source id — cannot upload.");
	}
	const uploaded = await uploadToSource({
		provider,
		sourceId,
		parentFolderId: remote.parentFolderId ?? "",
		file,
	});
	if (uploaded.notice) opts.onNotice?.(uploaded.notice);
	return {
		...remote,
		filename: file.name,
		fileId: uploaded.fileId,
		url: uploaded.url ?? remote.url,
		contentType: uploaded.contentType ?? file.type,
	};
}
