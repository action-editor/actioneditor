import assert from "node:assert/strict";
import { test } from "node:test";
import {
	type BrowseKindItem,
	folderPickActionLabel,
	libraryFileKind,
	libraryItemDisplayName,
	libraryLocalAccept,
	matchesLibraryAccept,
	mediaItemHasSound,
	mergeUploadedBrowseItems,
	shownFileName,
	timelineLibraryAccept,
} from "../packages/actioneditor-editor/editor/library-file-kind";
import {
	defaultLibraryFolderPick,
	formatLibraryFolderLabel,
	generatedImageNeedsCopy,
	libraryFolderNeedsCopy,
	sameLibraryFolderPick,
} from "../packages/actioneditor-editor/editor/library-folder-pick";

test("a list shows a file's name without the upload's time in front", () => {
	const shown = ["1798495871786-content-ideas.md", "1793838916309_street-interview-1793838915599-1.mp4", "2026-12-28 notes.md", "1798495871786.mp4", "1798495871786_.mp4"].map(shownFileName);
	assert.deepEqual(shown, ["content-ideas.md", "street-interview-1793838915599-1.mp4", "2026-12-28 notes.md", "1798495871786.mp4", "1798495871786_.mp4"]);
});

test("library files classify from MIME first, then extension", () => {
	assert.equal(libraryFileKind("still.png"), "image");
	assert.equal(libraryFileKind("photo.JPG"), "image");
	assert.equal(libraryFileKind("scan.jfif"), "image");
	assert.equal(libraryFileKind("clip.MOV"), "video");
	assert.equal(libraryFileKind("line.wav"), "audio");
	assert.equal(libraryFileKind("prop.glb"), "model");
	assert.equal(libraryFileKind("notes.pdf"), "document");
	assert.equal(libraryFileKind("tracker.xlsx"), "document");
	assert.equal(libraryFileKind("clip", "video/mp4"), "video");
	assert.equal(libraryFileKind("song.mp4", "audio/mp4"), "audio");
	assert.equal(libraryFileKind("mesh", "model/gltf-binary"), "model");
	assert.equal(
		libraryFileKind("file", "", "https://cdn.example/uploads/shot.jpg?w=800"),
		"image",
	);
	assert.equal(
		libraryFileKind(
			"file",
			"",
			"https://assets.cdn.filesafe.space/testSharedLocation01/media/abc123",
		),
		"image",
		"HighLevel stills often have no extension and no MIME",
	);
	assert.equal(
		libraryFileKind(
			"file",
			"",
			"https://assets.cdn.filesafe.space/testSharedLocation01/media/abc.mp4",
		),
		"video",
	);
});

test("HighLevel listings that hide the extension still name a .jpg", () => {
	assert.equal(
		libraryItemDisplayName({
			name: "file",
			title: "product.jpg",
			url: "https://cdn.example/abc",
		}),
		"product.jpg",
	);
	assert.equal(
		libraryItemDisplayName({
			name: "IMG_1234",
			url: "https://cdn.example/media/IMG_1234.jpg?token=1",
		}),
		"IMG_1234.jpg",
	);
});

test("a just-uploaded jpg stays in the list when browse drops MIME", () => {
	// Typed the way a caller declares its rows, not as an inferred literal: the
	// merge backfills `contentType`, so a fixture that omits the property from
	// its type could not describe the thing being asserted.
	const listed: BrowseKindItem[] = [
		{
			id: "old",
			type: "file",
			name: "file",
			url: "https://cdn.example/new.jpg",
			kind: null,
		},
	];
	const merged = mergeUploadedBrowseItems(listed, [
		{
			fileId: "old",
			name: "shot.jpg",
			url: "https://cdn.example/new.jpg",
			contentType: "image/jpeg",
			kind: "image",
		},
	]);
	assert.equal(merged[0]?.kind, "image");
	assert.equal(merged[0]?.contentType, "image/jpeg");

	const missing = mergeUploadedBrowseItems(
		[],
		[
			{
				name: "shot.jpg",
				url: "https://cdn.example/new.jpg",
				contentType: "image/jpeg",
				kind: "image",
			},
		],
	);
	assert.equal(missing.length, 1);
	assert.equal(missing[0]?.kind, "image");
	assert.equal(missing[0]?.name, "shot.jpg");
});

test("folder pick keeps only the kinds the caller asked for", () => {
	assert.equal(matchesLibraryAccept("image", ["image"]), true);
	assert.equal(matchesLibraryAccept("video", ["audio", "video"]), true);
	assert.equal(matchesLibraryAccept("model", ["image"]), false);
	assert.equal(matchesLibraryAccept(null, ["image"]), false);
});

test("an audio track's pickers list video files too, for the sound in them", () => {
	// An audio-only .mp4 is a "video" by name and MIME type: it was hidden from
	// the audio track's library picker and greyed out in its file dialog.
	assert.deepEqual(timelineLibraryAccept("audio"), ["audio", "video"]);
	assert.deepEqual(timelineLibraryAccept("video"), ["video"]);
	assert.deepEqual(timelineLibraryAccept("image"), ["image"]);
	assert.equal(libraryFileKind("voice.mp4"), "video");
	assert.equal(
		matchesLibraryAccept(libraryFileKind("voice.mp4"), timelineLibraryAccept("audio")),
		true,
	);
	const accept = libraryLocalAccept(timelineLibraryAccept("audio"));
	assert.match(accept, /video\/\*/);
	assert.match(accept, /audio\/\*/);
	assert.equal(libraryLocalAccept(timelineLibraryAccept("image")), "image/*");

	// Whether there is sound is asked of the decoded item.
	assert.equal(mediaItemHasSound({ type: "audio", metadata: { channels: 0 } }), true);
	assert.equal(mediaItemHasSound({ type: "video", metadata: { channels: 2 } }), true);
	assert.equal(mediaItemHasSound({ type: "video", metadata: { channels: 0 } }), false);
	assert.equal(mediaItemHasSound({ type: "image", metadata: { channels: 0 } }), false);
});

test("single-file pickers do not bulk-add a folder", () => {
	assert.equal(folderPickActionLabel(["image"], false), null);
	assert.equal(folderPickActionLabel(["image"], true), "Add all photos");
	assert.equal(
		folderPickActionLabel(["video", "audio"], true),
		"Add all matching files",
	);
	assert.equal(libraryLocalAccept(["image"]), "image/*");
	assert.match(libraryLocalAccept(["image", "model"]), /image\/\*/);
	assert.match(libraryLocalAccept(["image", "model"]), /\.glb/);
	assert.match(libraryLocalAccept(["document"]), /\.pdf/);
});

test("folder destination labels My Files / HighLevel and skips a second My Files root copy", () => {
	const root = defaultLibraryFolderPick();
	assert.equal(formatLibraryFolderLabel(root), "My Files");
	assert.equal(libraryFolderNeedsCopy(root), false);
	assert.equal(
		formatLibraryFolderLabel({
			...root,
			folderId: "abc",
			folderName: "Product stills",
		}),
		"My Files / Product stills",
	);
	assert.equal(
		libraryFolderNeedsCopy({
			...root,
			folderId: "abc",
			folderName: "Product stills",
		}),
		true,
	);
	assert.equal(
		libraryFolderNeedsCopy({
			provider: "HighLevel",
			sourceId: "loc-1",
			folderId: "",
			folderName: "Sales",
			sourceName: "Sales",
		}),
		true,
	);
	assert.equal(sameLibraryFolderPick(root, { ...root, folderId: "0" }), true);
	assert.equal(
		sameLibraryFolderPick(root, { ...root, folderId: "abc" }),
		false,
	);
});

test("a locally generated image is uploaded to every destination, My Files root included", () => {
	const root = defaultLibraryFolderPick();
	// The cloud paths skip the root because the backend already stored the image.
	assert.equal(generatedImageNeedsCopy(root, "cloud"), false);
	// A local run has bytes in one tab and nothing stored anywhere.
	assert.equal(generatedImageNeedsCopy(root, "local"), true);

	const subfolder = { ...root, folderId: "abc", folderName: "Product stills" };
	assert.equal(generatedImageNeedsCopy(subfolder, "cloud"), true);
	assert.equal(generatedImageNeedsCopy(subfolder, "local"), true);

	const location = {
		provider: "HighLevel" as const,
		sourceId: "loc-1",
		folderId: "",
		folderName: "Sales",
		sourceName: "Sales",
	};
	assert.equal(generatedImageNeedsCopy(location, "local"), true);
});
