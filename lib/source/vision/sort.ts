import type { VisionFileStatus } from "./types";

function fileKey(provider: string, fileId: string): string {
	return `${provider}::${fileId}`;
}

export function sortByVisionCluster<T>(
	items: T[],
	keyOf: (item: T) => { provider: string; fileId: string; name?: string } | null,
	statuses: VisionFileStatus[],
): T[] {
	const cluster = new Map(
		statuses.map((s) => [fileKey(s.provider, s.fileId), s]),
	);
	return [...items].sort((a, b) => {
		const ka = keyOf(a);
		const kb = keyOf(b);
		if (!ka && !kb) return 0;
		if (!ka) return 1;
		if (!kb) return -1;
		const sa = cluster.get(fileKey(ka.provider, ka.fileId));
		const sb = cluster.get(fileKey(kb.provider, kb.fileId));
		const ca = sa?.clusterId ? `0:${sa.clusterId}` : "1:~";
		const cb = sb?.clusterId ? `0:${sb.clusterId}` : "1:~";
		if (ca !== cb) return ca.localeCompare(cb);
		return (ka.name ?? ka.fileId).localeCompare(kb.name ?? kb.fileId);
	});
}
