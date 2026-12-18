import type { AppRequest } from "@/src/web/http";
import { serveStorageRead, storageReadOptions } from "@/lib/storage/serve-read";
import { lessonVideoRead, trainingViewerForRequest } from "@/lib/training/store";

/**
 * GET /api/training/media/<lesson id> — a lesson's video file, for a viewer
 * who may open the lesson. Each request makes a fresh short-lived address
 * from the uploader's own storage (lib/training/store.ts lessonVideoRead) and
 * redirects to it, or streams it with Range passed on; the bucket stays
 * private, so a locked lesson's video cannot be passed around by its address.
 */
async function handle(request: AppRequest, id: string, head: boolean): Promise<Response> {
	const viewer = await trainingViewerForRequest(request);
	return serveStorageRead(request, () => lessonVideoRead(viewer, id), {
		head,
		notFound: "Video not found, or you cannot open this lesson",
		where: "training/media",
	});
}

export async function GET(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	return handle(request, (await params).id, false);
}

export async function HEAD(request: AppRequest, { params }: { params: Promise<{ id: string }> }) {
	return handle(request, (await params).id, true);
}

export function OPTIONS() {
	return storageReadOptions();
}
