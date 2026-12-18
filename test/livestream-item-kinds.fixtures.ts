/**
 * Sample playlists for livestream-item-kinds.test.ts, and what the code gave
 * for them BEFORE the per-kind branches became lookups (lib/livestream/item-kinds.ts).
 * EXPECTED was printed by that code, not written by hand: do not edit it to make a test pass.
 */

export const STORED = {
	canvasRatio: "9:16",
	loop: true,
	items: [
		{ id: "s-video", kind: "source", name: " clip.mp4 ", url: " https://cdn.example/clip.mp4 ", pipelineId: "p1", fileId: " f1 " },
		{ id: "s-photo", kind: "source", name: "still.png", url: "https://cdn.example/still.png" },
		{ id: "s-photo-held", kind: "source", url: "https://cdn.example/x", mediaKind: "image", durationSec: 3 },
		{ id: "s-audio", kind: "source", name: "", url: "local-source://file-9", mediaKind: "audio" },
		{ id: "s-kit", kind: "source", pipelineId: "p1", fileId: "f2" },
		{ id: "s-empty", kind: "source" },
		{ kind: "camera", id: "cam" },
		{ id: "g-rows", kind: "template_group", name: "Promo", pipelineId: " lpipe_one ", groupId: " g1 ", localGroupId: "lg1" },
		{ id: "g-none", kind: "template_group", pipelineId: "lpipe_one", groupId: "g2" },
		{ id: "g-gone", kind: "template_group", name: "  ", pipelineId: "lpipe_one", groupId: "nope" },
		{ id: "g-bad", kind: "template_group", pipelineId: "", groupId: "g1" },
		"nonsense",
	],
	endItem: { id: "end", kind: "template_group", name: "Outro", pipelineId: "lpipe_one", groupId: "g1" },
};
export const GROUP_ROWS = {
	"g-rows": [
		{ id: "r1", title: "First" },
		{ id: "r2", title: "Skipped", ignored: true },
		{ id: "r3", title: "" },
	],
	"g-none": [],
	end: [{ id: "r1", title: "First" }],
};
export const PIPELINES = [
	{
		id: "lpipe_one",
		generation_settings: {
			bulkGenerate: {
				groups: [
					{
						id: "g1",
						name: "Promo",
						templatesByRatio: { "16:9": "local_wide", "9:16": "local_tall", "1:1": " " },
						mergeData: {
							rows: [
								{ id: "r1", values: { HEADLINE: "First" } },
								{ id: "r2", ignored: true, values: { HEADLINE: "Skipped" } },
								{ id: "r3", values: { TITLE: "Third" } },
							],
						},
					},
					{ id: "g2", name: "Wide only", templatesByRatio: { "16:9": "local_wide" } },
					{ id: "f1", kind: "folder", name: "Folder" },
				],
			},
		},
	},
];
export const INCOMING = [
	{ id: "in-video", kind: "source", url: " local-source://file-1 ", name: "clip.mp4", fileId: " file-1 ", pipelineId: "p1" },
	{ id: "in-photo", kind: "source", url: "https://x.example/still.png" },
	{ id: "in-audio", kind: "source", url: "local://blob-3", name: "song.mp3", durationSec: 30 },
	{ id: "in-group", kind: "template_group", pipelineId: " lpipe_one ", groupId: " g1 ", localGroupId: "lg" },
	{ id: "in-named", kind: "template_group", name: "Mine", pipelineId: "lpipe_one", groupId: "g2" },
];

export const EXPECTED: Record<string, unknown> = {
	"parsed": {
		"canvasRatio": "9:16",
		"loop": true,
		"endItem": {
			"id": "end",
			"kind": "template_group",
			"name": "Outro",
			"pipelineId": "lpipe_one",
			"groupId": "g1",
			"localGroupId": null
		},
		"items": [
			{
				"id": "s-video",
				"kind": "source",
				"name": " clip.mp4 ",
				"pipelineId": "p1",
				"fileId": "f1",
				"url": "https://cdn.example/clip.mp4",
				"mediaKind": "video"
			},
			{
				"id": "s-photo",
				"kind": "source",
				"name": "still.png",
				"pipelineId": null,
				"fileId": null,
				"url": "https://cdn.example/still.png",
				"mediaKind": "image",
				"durationSec": 8
			},
			{
				"id": "s-photo-held",
				"kind": "source",
				"pipelineId": null,
				"fileId": null,
				"url": "https://cdn.example/x",
				"mediaKind": "image",
				"durationSec": 3
			},
			{
				"id": "s-audio",
				"kind": "source",
				"name": "",
				"pipelineId": null,
				"fileId": null,
				"url": "local-source://file-9",
				"mediaKind": "audio"
			},
			{
				"id": "s-kit",
				"kind": "source",
				"pipelineId": "p1",
				"fileId": "f2",
				"url": null,
				"mediaKind": "video"
			},
			{
				"id": "s-empty",
				"kind": "source",
				"pipelineId": null,
				"fileId": null,
				"url": null,
				"mediaKind": "video"
			},
			{
				"id": "g-rows",
				"kind": "template_group",
				"name": "Promo",
				"pipelineId": "lpipe_one",
				"groupId": "g1",
				"localGroupId": "lg1"
			},
			{
				"id": "g-none",
				"kind": "template_group",
				"pipelineId": "lpipe_one",
				"groupId": "g2",
				"localGroupId": null
			},
			{
				"id": "g-gone",
				"kind": "template_group",
				"name": "  ",
				"pipelineId": "lpipe_one",
				"groupId": "nope",
				"localGroupId": null
			}
		],
		"groups": {},
		"enabled": true,
		"restartEveryHours": 24,
		"liveStartedAt": null,
		"sessionEpoch": 0,
		"idleImageUrl": null,
		"idleImageName": null
	},
	"expandedLoop": [
		{
			"slotIndex": 0,
			"itemId": "s-video",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "clip.mp4",
			"isBumper": false
		},
		{
			"slotIndex": 1,
			"itemId": "s-photo",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "still.png",
			"isBumper": false
		},
		{
			"slotIndex": 2,
			"itemId": "s-photo-held",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 3,
			"itemId": "s-audio",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 4,
			"itemId": "s-kit",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 5,
			"itemId": "s-empty",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 6,
			"itemId": "g-rows",
			"kind": "template_group",
			"rowId": "r1",
			"rowIndex": 0,
			"title": "First",
			"isBumper": false
		},
		{
			"slotIndex": 7,
			"itemId": "g-rows",
			"kind": "template_group",
			"rowId": "r3",
			"rowIndex": 1,
			"title": "Promo",
			"isBumper": false
		},
		{
			"slotIndex": 8,
			"itemId": "g-none",
			"kind": "template_group",
			"rowId": null,
			"rowIndex": null,
			"title": "Template",
			"isBumper": false
		},
		{
			"slotIndex": 9,
			"itemId": "g-gone",
			"kind": "template_group",
			"rowId": null,
			"rowIndex": null,
			"title": "Template",
			"isBumper": false
		}
	],
	"expandedOnce": [
		{
			"slotIndex": 0,
			"itemId": "s-video",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "clip.mp4",
			"isBumper": false
		},
		{
			"slotIndex": 1,
			"itemId": "s-photo",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "still.png",
			"isBumper": false
		},
		{
			"slotIndex": 2,
			"itemId": "s-photo-held",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 3,
			"itemId": "s-audio",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 4,
			"itemId": "s-kit",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 5,
			"itemId": "s-empty",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 6,
			"itemId": "g-rows",
			"kind": "template_group",
			"rowId": "r1",
			"rowIndex": 0,
			"title": "First",
			"isBumper": false
		},
		{
			"slotIndex": 7,
			"itemId": "g-rows",
			"kind": "template_group",
			"rowId": "r3",
			"rowIndex": 1,
			"title": "Promo",
			"isBumper": false
		},
		{
			"slotIndex": 8,
			"itemId": "g-none",
			"kind": "template_group",
			"rowId": null,
			"rowIndex": null,
			"title": "Template",
			"isBumper": false
		},
		{
			"slotIndex": 9,
			"itemId": "g-gone",
			"kind": "template_group",
			"rowId": null,
			"rowIndex": null,
			"title": "Template",
			"isBumper": false
		},
		{
			"slotIndex": 10,
			"itemId": "end",
			"kind": "template_group",
			"rowId": "r1",
			"rowIndex": 0,
			"title": "First",
			"isBumper": true
		}
	],
	"expandedNoRows": [
		{
			"slotIndex": 0,
			"itemId": "s-video",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "clip.mp4",
			"isBumper": false
		},
		{
			"slotIndex": 1,
			"itemId": "s-photo",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "still.png",
			"isBumper": false
		},
		{
			"slotIndex": 2,
			"itemId": "s-photo-held",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 3,
			"itemId": "s-audio",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 4,
			"itemId": "s-kit",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 5,
			"itemId": "s-empty",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false
		},
		{
			"slotIndex": 6,
			"itemId": "g-rows",
			"kind": "template_group",
			"rowId": null,
			"rowIndex": null,
			"title": "Promo",
			"isBumper": false
		},
		{
			"slotIndex": 7,
			"itemId": "g-none",
			"kind": "template_group",
			"rowId": null,
			"rowIndex": null,
			"title": "Template",
			"isBumper": false
		},
		{
			"slotIndex": 8,
			"itemId": "g-gone",
			"kind": "template_group",
			"rowId": null,
			"rowIndex": null,
			"title": "Template",
			"isBumper": false
		},
		{
			"slotIndex": 9,
			"itemId": "end",
			"kind": "template_group",
			"rowId": null,
			"rowIndex": null,
			"title": "Outro",
			"isBumper": true
		}
	],
	"localSlots": [
		{
			"slotIndex": 0,
			"itemId": "s-video",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "clip.mp4",
			"isBumper": false,
			"mode": "source",
			"url": "https://cdn.example/clip.mp4",
			"templateId": null,
			"missing": false,
			"mediaKind": "video",
			"durationSec": null
		},
		{
			"slotIndex": 1,
			"itemId": "s-photo",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "still.png",
			"isBumper": false,
			"mode": "source",
			"url": "https://cdn.example/still.png",
			"templateId": null,
			"missing": false,
			"mediaKind": "image",
			"durationSec": 8
		},
		{
			"slotIndex": 2,
			"itemId": "s-photo-held",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false,
			"mode": "source",
			"url": "https://cdn.example/x",
			"templateId": null,
			"missing": false,
			"mediaKind": "image",
			"durationSec": 3
		},
		{
			"slotIndex": 3,
			"itemId": "s-audio",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false,
			"mode": "source",
			"url": "local-source://file-9",
			"templateId": null,
			"missing": false,
			"mediaKind": "audio",
			"durationSec": null
		},
		{
			"slotIndex": 4,
			"itemId": "s-kit",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false,
			"mode": "source",
			"url": null,
			"templateId": null,
			"missing": true,
			"mediaKind": "video",
			"durationSec": null
		},
		{
			"slotIndex": 5,
			"itemId": "s-empty",
			"kind": "source",
			"rowId": null,
			"rowIndex": null,
			"title": "Source",
			"isBumper": false,
			"mode": "source",
			"url": null,
			"templateId": null,
			"missing": true,
			"mediaKind": "video",
			"durationSec": null
		},
		{
			"slotIndex": 6,
			"itemId": "g-rows",
			"kind": "template_group",
			"rowId": "r1",
			"rowIndex": 0,
			"title": "First",
			"isBumper": false,
			"mode": "preview",
			"url": null,
			"templateId": "local_tall",
			"missing": false,
			"rowValues": {
				"HEADLINE": "First"
			}
		},
		{
			"slotIndex": 7,
			"itemId": "g-rows",
			"kind": "template_group",
			"rowId": "r3",
			"rowIndex": 1,
			"title": "Third",
			"isBumper": false,
			"mode": "preview",
			"url": null,
			"templateId": "local_tall",
			"missing": false,
			"rowValues": {
				"TITLE": "Third"
			}
		},
		{
			"slotIndex": 8,
			"itemId": "g-none",
			"kind": "template_group",
			"rowId": null,
			"rowIndex": null,
			"title": "Template",
			"isBumper": false,
			"mode": "preview",
			"url": null,
			"templateId": null,
			"missing": true,
			"rowValues": null
		},
		{
			"slotIndex": 9,
			"itemId": "g-gone",
			"kind": "template_group",
			"rowId": null,
			"rowIndex": null,
			"title": "Template",
			"isBumper": false,
			"mode": "preview",
			"url": null,
			"templateId": null,
			"missing": true,
			"rowValues": null
		},
		{
			"slotIndex": 10,
			"itemId": "end",
			"kind": "template_group",
			"rowId": "r1",
			"rowIndex": 0,
			"title": "First",
			"isBumper": true,
			"mode": "preview",
			"url": null,
			"templateId": "local_tall",
			"missing": false,
			"rowValues": {
				"HEADLINE": "First"
			}
		},
		{
			"slotIndex": 11,
			"itemId": "end",
			"kind": "template_group",
			"rowId": "r3",
			"rowIndex": 1,
			"title": "Third",
			"isBumper": true,
			"mode": "preview",
			"url": null,
			"templateId": "local_tall",
			"missing": false,
			"rowValues": {
				"TITLE": "Third"
			}
		}
	],
	"localItems": [
		{
			"id": "s-video",
			"kind": "source",
			"name": " clip.mp4 ",
			"position": 0,
			"pipelineId": null,
			"groupId": null,
			"fileId": "f1",
			"url": "https://cdn.example/clip.mp4",
			"mediaKind": "video",
			"durationSec": null,
			"localGroupId": null,
			"rowCount": 1,
			"missing": false,
			"assignedRatios": [],
			"templateId": null,
			"previewUrl": "https://cdn.example/clip.mp4",
			"mismatch": false,
			"canvasRatio": "9:16"
		},
		{
			"id": "s-photo",
			"kind": "source",
			"name": "still.png",
			"position": 1,
			"pipelineId": null,
			"groupId": null,
			"fileId": null,
			"url": "https://cdn.example/still.png",
			"mediaKind": "image",
			"durationSec": 8,
			"localGroupId": null,
			"rowCount": 1,
			"missing": false,
			"assignedRatios": [],
			"templateId": null,
			"previewUrl": "https://cdn.example/still.png",
			"mismatch": false,
			"canvasRatio": "9:16"
		},
		{
			"id": "s-photo-held",
			"kind": "source",
			"name": null,
			"position": 2,
			"pipelineId": null,
			"groupId": null,
			"fileId": null,
			"url": "https://cdn.example/x",
			"mediaKind": "image",
			"durationSec": 3,
			"localGroupId": null,
			"rowCount": 1,
			"missing": false,
			"assignedRatios": [],
			"templateId": null,
			"previewUrl": "https://cdn.example/x",
			"mismatch": false,
			"canvasRatio": "9:16"
		},
		{
			"id": "s-audio",
			"kind": "source",
			"name": "",
			"position": 3,
			"pipelineId": null,
			"groupId": null,
			"fileId": null,
			"url": "local-source://file-9",
			"mediaKind": "audio",
			"durationSec": null,
			"localGroupId": null,
			"rowCount": 1,
			"missing": false,
			"assignedRatios": [],
			"templateId": null,
			"previewUrl": "local-source://file-9",
			"mismatch": false,
			"canvasRatio": "9:16"
		},
		{
			"id": "s-kit",
			"kind": "source",
			"name": null,
			"position": 4,
			"pipelineId": null,
			"groupId": null,
			"fileId": "f2",
			"url": null,
			"mediaKind": "video",
			"durationSec": null,
			"localGroupId": null,
			"rowCount": 1,
			"missing": false,
			"assignedRatios": [],
			"templateId": null,
			"previewUrl": null,
			"mismatch": false,
			"canvasRatio": "9:16"
		},
		{
			"id": "s-empty",
			"kind": "source",
			"name": null,
			"position": 5,
			"pipelineId": null,
			"groupId": null,
			"fileId": null,
			"url": null,
			"mediaKind": "video",
			"durationSec": null,
			"localGroupId": null,
			"rowCount": 1,
			"missing": true,
			"assignedRatios": [],
			"templateId": null,
			"previewUrl": null,
			"mismatch": false,
			"canvasRatio": "9:16"
		},
		{
			"id": "g-rows",
			"kind": "template_group",
			"name": "Promo",
			"position": 6,
			"pipelineId": "lpipe_one",
			"groupId": "g1",
			"fileId": null,
			"url": null,
			"mediaKind": null,
			"durationSec": null,
			"localGroupId": null,
			"rowCount": 2,
			"missing": false,
			"assignedRatios": [
				"16:9",
				"9:16"
			],
			"templateId": "local_tall",
			"previewUrl": null,
			"mismatch": false,
			"canvasRatio": "9:16"
		},
		{
			"id": "g-none",
			"kind": "template_group",
			"name": null,
			"position": 7,
			"pipelineId": "lpipe_one",
			"groupId": "g2",
			"fileId": null,
			"url": null,
			"mediaKind": null,
			"durationSec": null,
			"localGroupId": null,
			"rowCount": 1,
			"missing": false,
			"assignedRatios": [
				"16:9"
			],
			"templateId": null,
			"previewUrl": null,
			"mismatch": true,
			"canvasRatio": "9:16"
		},
		{
			"id": "g-gone",
			"kind": "template_group",
			"name": "  ",
			"position": 8,
			"pipelineId": "lpipe_one",
			"groupId": "nope",
			"fileId": null,
			"url": null,
			"mediaKind": null,
			"durationSec": null,
			"localGroupId": null,
			"rowCount": 1,
			"missing": true,
			"assignedRatios": [],
			"templateId": null,
			"previewUrl": null,
			"mismatch": false,
			"canvasRatio": "9:16"
		}
	],
	"localIncoming": [
		{
			"id": "in-video",
			"kind": "source",
			"name": "clip.mp4",
			"pipelineId": null,
			"fileId": "file-1",
			"url": "local-source://file-1",
			"mediaKind": "video"
		},
		{
			"id": "in-photo",
			"kind": "source",
			"pipelineId": null,
			"fileId": null,
			"url": "https://x.example/still.png",
			"mediaKind": "image",
			"durationSec": 8
		},
		{
			"id": "in-audio",
			"kind": "source",
			"name": "song.mp3",
			"pipelineId": null,
			"fileId": null,
			"url": "local://blob-3",
			"mediaKind": "audio",
			"durationSec": 30
		},
		{
			"id": "in-group",
			"kind": "template_group",
			"name": "Promo",
			"pipelineId": "lpipe_one",
			"groupId": "g1",
			"localGroupId": null
		},
		{
			"id": "in-named",
			"kind": "template_group",
			"name": "Mine",
			"pipelineId": "lpipe_one",
			"groupId": "g2",
			"localGroupId": null
		}
	],
	"localRenamed": [
		{
			"id": "in-video",
			"kind": "source",
			"name": "clip.mp4",
			"pipelineId": null,
			"fileId": "file-1",
			"url": "local-source://file-1",
			"mediaKind": "video",
			"durationSec": 5
		},
		{
			"id": "in-photo",
			"kind": "source",
			"name": "New",
			"pipelineId": null,
			"fileId": null,
			"url": "https://x.example/still.png",
			"mediaKind": "image",
			"durationSec": 12
		},
		{
			"id": "in-audio",
			"kind": "source",
			"name": "song.mp3",
			"pipelineId": null,
			"fileId": null,
			"url": "local://blob-3",
			"mediaKind": "audio",
			"durationSec": 30
		},
		{
			"id": "in-group",
			"kind": "template_group",
			"name": "G2",
			"pipelineId": "lpipe_one",
			"groupId": "g1",
			"localGroupId": null
		},
		{
			"id": "in-named",
			"kind": "template_group",
			"name": "Mine",
			"pipelineId": "lpipe_one",
			"groupId": "g2",
			"localGroupId": null
		}
	],
	"localErrors": [
		"item.kind must be \"source\" or \"template_group\"",
		"Pick a file to add.",
		"A source is a file on this computer or an https address.",
		"That template group is not on a pipeline in this browser.",
		"each item must be an object"
	]
};
