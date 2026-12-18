/**
 * The editor's side of the desktop project library
 * (lib/desktop/library-client.ts).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
	desktopLibrary,
	diskMediaIdOf,
	diskMediaUrl,
	linkDiskFile,
	listLibraryProjects,
	loadLibraryMedia,
	resolveDiskMedia,
	saveLibraryMedia,
	writeLibraryProject,
} from "../lib/desktop/library-client";

const g = globalThis as unknown as { window?: unknown; fetch: typeof fetch };

function install(library: Record<string, unknown>, answer?: (url: string, init?: RequestInit) => Response) {
	const calls: Array<{ url: string; init?: RequestInit }> = [];
	const before = { window: g.window, fetch: g.fetch };
	g.window = { actionEditorDesktop: { library } };
	g.fetch = (async (url: string, init?: RequestInit) => {
		calls.push({ url: String(url), init });
		return answer ? answer(String(url), init) : new Response("");
	}) as typeof fetch;
	return {
		calls,
		restore() {
			g.window = before.window;
			g.fetch = before.fetch;
		},
	};
}

test("disk:// srcs", () => {
	assert.equal(diskMediaUrl("disk_0123456789abcdef"), "disk://disk_0123456789abcdef");
	assert.equal(diskMediaIdOf("disk://disk_0123456789abcdef"), "disk_0123456789abcdef");
	for (const not of ["local://abc", "disk://", "disk://../etc/passwd", "disk://a b", "https://x/y.mp4", "", null, undefined]) {
		assert.equal(diskMediaIdOf(not), null, String(not));
	}
});

test("in a browser there is no library: lists are empty, reads are null, a save throws", async () => {
	assert.equal(desktopLibrary(), null);
	assert.deepEqual(await listLibraryProjects(), []);
	assert.equal(await resolveDiskMedia("disk://disk_0123456789abcdef"), null);
	assert.equal(await saveLibraryMedia("local_aaaaaa01", "media_000001", new Blob(["x"])), false);
	await assert.rejects(writeLibraryProject({ id: "local_aaaaaa01", name: "n", edit: {} }), /not the desktop app/);
});

test("a save the app could not write throws instead of looking saved", async () => {
	const env = install({ write: async () => null });
	try {
		await assert.rejects(writeLibraryProject({ id: "local_aaaaaa01", name: "n", edit: {} }), /could not be saved/);
	} finally {
		env.restore();
	}
});

test("media is put to the address the app hands out, with its name and facts, and read back with its type", async () => {
	const env = install(
		{
			mediaUploadUrl: async (p: string, m: string) => (p === "local_aaaaaa01" ? `http://127.0.0.1:5000/library/media/${p}/${m}?key=k` : null),
			media: async () => ({ url: "http://127.0.0.1:5000/library/media/p/m?key=k", size: 3, name: "voice.wav", type: "audio/wav", metadata: { duration: 2 } }),
		},
		(_url, init) => (init?.method === "PUT" ? Response.json({ size: 3 }) : new Response(new Uint8Array([1, 2, 3]))),
	);
	try {
		assert.equal(await saveLibraryMedia("local_aaaaaa01", "media_000001", new Blob(["abc"], { type: "audio/wav" }), { name: "voice 1.wav", metadata: { duration: 2 } }), true);
		const put = env.calls[0];
		assert.equal(put.init?.method, "PUT");
		const url = new URL(put.url);
		assert.equal(url.pathname, "/library/media/local_aaaaaa01/media_000001");
		assert.equal(url.searchParams.get("key"), "k");
		assert.equal(url.searchParams.get("name"), "voice 1.wav");
		assert.equal(url.searchParams.get("metadata"), '{"duration":2}');
		assert.equal((put.init?.headers as Record<string, string>)["content-type"], "audio/wav");
		assert.equal(await saveLibraryMedia("local_other0002", "media_000001", new Blob(["abc"])), false, "no project, no upload");

		const back = await loadLibraryMedia("local_aaaaaa01", "media_000001");
		assert.equal(back?.blob.size, 3);
		assert.equal(back?.blob.type, "audio/wav");
		assert.equal(back?.name, "voice.wav");
		assert.deepEqual(back?.metadata, { duration: 2 });
	} finally {
		env.restore();
	}
});

test("a file from this computer is linked, not copied; one that is not from this computer answers null", async () => {
	const link = { id: "disk_0123456789abcdef", name: "clip.mp4", size: 8, modifiedAt: 1, missing: false, url: "http://127.0.0.1:5000/library/disk/disk_0123456789abcdef?key=k" };
	const env = install({
		linkFile: async (file: { name: string }) => (file.name === "clip.mp4" ? link : null),
		linked: async (id: string) => (id === link.id ? { ...link, missing: true } : null),
	});
	try {
		const linked = await linkDiskFile({ name: "clip.mp4" } as File);
		assert.equal(linked?.src, "disk://disk_0123456789abcdef");
		assert.equal(linked?.link.url, link.url);
		assert.equal(await linkDiskFile({ name: "pasted.png" } as File), null);
		assert.equal((await resolveDiskMedia(linked?.src))?.missing, true);
		assert.equal(await resolveDiskMedia("local://abc"), null);
		assert.equal(env.calls.length, 0, "linking sends no bytes anywhere");
	} finally {
		env.restore();
	}
});
