import type { AppRequest } from "@/src/web/http";
import { FontFileError, saveFontFile } from "@/lib/site/design-font-files";
import { MAX_FONT_FILE_BYTES } from "@/lib/site/design-fonts";
import { siteOwnerForRequest } from "@/lib/site/owner";

/**
 * The owner's own font file for the site's design (/admin → Design,
 * lib/site/design-font-files.ts). HighLevel refuses fonts, so the site keeps it.
 *
 * POST ?name=<file name>, body: the file's bytes → { url, format }: its address
 * on this site, to save in the design. 400 when it is not a font or is over 500 KB.
 */
export async function POST(request: AppRequest) {
	const owner = await siteOwnerForRequest(request);
	if (!owner.ok) return owner.response;
	const declared = Number(request.headers.get("content-length") ?? "0");
	if (declared > MAX_FONT_FILE_BYTES) return Response.json({ error: "The font is larger than 500 KB. Use a .woff2 file, which is the smallest." }, { status: 400 });
	const bytes = new Uint8Array(await request.arrayBuffer());
	const name = new URL(request.url).searchParams.get("name") ?? "font";
	try {
		return Response.json(await saveFontFile(bytes, name, owner.userId));
	} catch (e) {
		if (e instanceof FontFileError) return Response.json({ error: e.message }, { status: 400 });
		return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 500 });
	}
}
