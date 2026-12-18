/**
 * Comfy artifacts (rigged human GLBs are ~13MB) cannot POST through Next/Vercel
 * (≈4.5MB body). GET the same token URL for a Storage signed PUT into the
 * post-media `fleet/{userId}/` staging path; the app then copies the file into
 * that account's My Files (HighLevel) and drops staging. Fall back to POST for
 * an older app image.
 */

function extFor(contentType) {
	const t = String(contentType ?? "").toLowerCase();
	if (t.includes("gltf") || t.includes("glb")) return "glb";
	if (t.includes("png")) return "png";
	if (t.includes("webp")) return "webp";
	if (t.includes("mp4") || t.includes("webm")) return "mp4";
	if (t.includes("jpeg") || t.includes("jpg")) return "jpg";
	if (t.includes("subrip")) return "srt";
	return "bin";
}

/**
 * The sign URL keeps an `ext` the caller already put on the upload URL (the
 * interview captions name srt that way); the content type decides otherwise.
 */
export function artifactSignUrl(uploadUrl, contentType, part) {
	const u = new URL(uploadUrl);
	const given = String(u.searchParams.get("ext") ?? "").toLowerCase();
	if (!given || given === "bin") u.searchParams.set("ext", extFor(contentType));
	if (part) u.searchParams.set("part", String(part));
	return u.toString();
}

export async function uploadJobArtifact(uploadUrl, bytes, contentType) {
	if (!uploadUrl || !bytes?.byteLength) return null;
	const type = contentType || "application/octet-stream";
	try {
		const sign = await fetch(artifactSignUrl(uploadUrl, type), { method: "GET" });
		if (sign.ok) {
			const signed = await sign.json().catch(() => ({}));
			if (signed.putUrl) {
				const put = await fetch(signed.putUrl, {
					method: "PUT",
					headers: { "Content-Type": type, "x-upsert": "true" },
					body: bytes,
				});
				if (put.ok) return signed.publicUrl ?? null;
				console.warn("[artifact] signed PUT", put.status);
			}
		}
	} catch (e) {
		console.warn("[artifact] signed PUT failed", e?.message ?? e);
	}
	try {
		const up = await fetch(uploadUrl, {
			method: "POST",
			headers: { "Content-Type": type },
			body: bytes,
		});
		const body = await up.json().catch(() => ({}));
		if (!up.ok) {
			console.warn("[artifact] POST", up.status, body.error ?? "");
			return null;
		}
		return body.url ?? null;
	} catch (e) {
		console.warn("[artifact] POST failed", e?.message ?? e);
		return null;
	}
}

/**
 * The still cache behind the same token: GET the upload link with
 * `cache=<sha256>` for the picture's url when it is there, or a signed PUT
 * for it when not. Null without a link; a refused call reads as a miss.
 */
export function stillCacheClient(uploadUrl) {
	if (!uploadUrl) return null;
	return {
		lookup: async (key, ext = "png") => {
			const u = new URL(uploadUrl);
			u.searchParams.set("cache", String(key));
			u.searchParams.set("ext", ext);
			const res = await fetch(u.toString(), { method: "GET" });
			if (!res.ok) return null;
			const body = await res.json().catch(() => ({}));
			if (!body?.ok) return null;
			return { url: body.exists ? body.url ?? null : null, putUrl: body.putUrl ?? null };
		},
		put: async (putUrl, bytes, contentType) => {
			const put = await fetch(putUrl, {
				method: "PUT",
				headers: { "Content-Type": contentType || "image/png", "x-upsert": "true" },
				body: bytes,
			});
			if (!put.ok) throw new Error(`cache PUT ${put.status}`);
		},
	};
}
