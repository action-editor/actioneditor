import JSZip from "jszip";
import type { SupabaseClient } from "@supabase/supabase-js";
import { performStorageUpload } from "@/lib/storage/upload";
import { readStoredOrPublicUrlBytes } from "@/lib/util/url-bytes";
import { buildListingKit } from "./listing";
import { resolveOfferFileUrl } from "./resolve-file";
import { packFilename, slugifyFilename } from "./stack";
import type { OfferRecord } from "./store";

/** One file in a pack; the zip is built in memory. */
const PACK_FILE_MAX_BYTES = 200 * 1024 * 1024;

export type PackedOfferZip = {
	slug: string;
	kit: ReturnType<typeof buildListingKit>;
	files: Array<{ id: string; filename: string; url: string }>;
	zipUrl: string | null;
};

export async function packOfferZip(
	supabase: SupabaseClient,
	offer: OfferRecord,
	opts?: { projectId?: string },
): Promise<PackedOfferZip> {
	if (!offer.plan) throw new Error("Plan missing");
	const kit = buildListingKit(offer.plan, offer.items, offer.strategy?.listingKit);
	const slug = slugifyFilename(offer.name);
	const files: PackedOfferZip["files"] = [];
	const zip = new JSZip();
	const root = zip.folder(slug) ?? zip;
	root.file("README.txt", kit.readme);
	const listing = root.folder("listing");
	listing?.file("sales-copy.txt", kit.salesCopy);
	listing?.file("email-swipe.txt", kit.emailSwipe);
	listing?.file("social-posts.txt", kit.socialPosts);
	listing?.file("listing-checklist.txt", kit.listingChecklist);

	for (const [index, item] of offer.items.entries()) {
		if (item.status !== "ready") continue;
		const ref = item.libraryFileUrl || item.libraryFileId;
		if (!ref) continue;
		const url = await resolveOfferFileUrl(supabase, offer.userId, ref);
		if (!url) continue;
		const ext = url.includes(".") ? url.split(".").pop()?.split("?")[0] ?? "bin" : "bin";
		const filename = packFilename(item, index, ext.length > 8 ? "bin" : ext);
		files.push({ id: item.id, filename, url });
		try {
			// Our own storage, or a public address through the public-only reader.
			const read = await readStoredOrPublicUrlBytes(url, { cap: PACK_FILE_MAX_BYTES });
			root.file(filename, read.bytes);
		} catch {
			/* skip a missing blob; still return the signed URL */
		}
	}

	let zipUrl: string | null = null;
	try {
		const bytes = await zip.generateAsync({ type: "uint8array" });
		const uploaded = await performStorageUpload({
			role: "output",
			ledgerKind: "product-lab",
			resolve: {
				internalUserId: offer.userId,
				projectId: opts?.projectId,
				activeGhlContext: null,
			},
			supabasePathPrefix: `${offer.userId}/product-lab/${offer.id}`,
			filename: `${slug}.zip`,
			contentType: "application/zip",
			bytes: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
			privateSupabase: false,
		});
		zipUrl = uploaded.fileUrl;
	} catch (e) {
		console.warn("[product-lab/zip-pack]", e);
	}

	return { slug, kit, files, zipUrl };
}
