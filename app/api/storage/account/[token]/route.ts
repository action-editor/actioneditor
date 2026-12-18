import type { AppRequest } from "@/src/web/http";
import { readAccountS3File } from "@/integrations/s3";
import { serveStorageRead, storageReadOptions } from "@/lib/storage/serve-read";

/**
 * GET /api/storage/account/<token> — a file in this install's own S3 account
 * bucket (integrations/s3/account-store.ts) when the bucket is private
 * (no ACCOUNT_S3_PUBLIC_URL). The token names the object, signed by us, so
 * the address works with no session, like a render's output_url anywhere
 * else; each request makes a fresh presigned GET with the install's keys.
 * Answers 404 when the store is switched off or the token is not ours.
 */

function handle(request: AppRequest, token: string, head: boolean): Promise<Response> {
	return serveStorageRead(request, () => readAccountS3File(token), {
		head,
		notFound: "File not found",
		where: "storage/account",
	});
}

export async function GET(request: AppRequest, { params }: { params: Promise<{ token: string }> }) {
	return handle(request, (await params).token, false);
}

export async function HEAD(request: AppRequest, { params }: { params: Promise<{ token: string }> }) {
	return handle(request, (await params).token, true);
}

export function OPTIONS() {
	return storageReadOptions();
}
