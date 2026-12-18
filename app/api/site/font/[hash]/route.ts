import type { AppRequest } from "@/src/web/http";
import { readFontFile } from "@/lib/site/design-font-files";

interface RouteContext {
	params: Promise<{ hash: string }>;
}

/**
 * GET — an uploaded design font (lib/site/design-font-files.ts), public like
 * every page that draws with it. Its address changes with its contents, so it
 * is cached for a year.
 */
export async function GET(_request: AppRequest, { params }: RouteContext) {
	const font = await readFontFile((await params).hash);
	if (!font) return new Response("Not found", { status: 404 });
	return new Response(font.bytes as Uint8Array<ArrayBuffer>, {
		headers: {
			"content-type": font.contentType,
			"cache-control": "public, max-age=31536000, immutable",
			"access-control-allow-origin": "*",
			"x-content-type-options": "nosniff",
		},
	});
}
