import assert from "node:assert/strict";
import {
	normalizeBulkGenerate,
	setRenderTemplateVisible,
	visibleRenderTemplateIds,
} from "../lib/bulk-generate/types";
import { listToolDescriptors } from "../lib/mcp/registry";
import { socialBoardTools } from "../lib/mcp/tools/social-board";
import type { McpToolContext } from "../lib/mcp/types";
import {
	applySocialOp,
	assembleClipPieces,
	boardForRole,
	billingDate,
	canPost,
	clipHasTemplate,
	clipLengthSec,
	clipScheduleDays,
	clipsCoveringTime,
	collectEditText,
	DEFAULT_VIEWS_PER_VIDEO,
	defaultSocialData,
	estimateReach,
	filterClips,
	finishedVideosForClips,
	formatBillingDate,
	formatPlanClock,
	hasScheduleBefore,
	mergeChannelBrand,
	normaliseSocialData,
	nudgeClipBounds,
	parseClipMontage,
	parseRevisionDraft,
	parseSocialId,
	planSlot,
	planTimezoneShort,
	replaceEditText,
	resolveCallToAction,
	type SocialBoardData,
	type SocialClip,
	searchTranscriptWords,
	sortClipRatios,
} from "../lib/social/board";
import {
	applyPlanPresentation,
	planPasswordIsActive,
	resolvePipelinePlanTarget,
	socialPlanFromGenerationSettings,
	socialPlanToGenerationSettings,
} from "../lib/social/pipeline";
import { ratioFromSize } from "../lib/social/template-lookup";

{
	const r = parseSocialId("  Client-Launch  ");
	assert.ok(r.ok);
	if (r.ok) assert.equal(r.id, "client-launch");
}
{
	const r = parseSocialId("ab");
	assert.equal(r.ok, false);
}
{
	const r = parseSocialId("admin");
	assert.equal(r.ok, false);
}

{
	const merged = mergeChannelBrand(
		{ brandName: "Acme", colors: { primary: "#111" } },
		{ colors: { accent: "#abc" } },
	);
	assert.equal(merged.brandName, "Acme");
	assert.equal(merged.colors?.primary, "#111");
	assert.equal(merged.colors?.accent, "#abc");
}

function clip(
	id: string,
	sourceId: string,
	start: number,
	end: number,
): SocialClip {
	return {
		id,
		sourceId,
		startSec: start,
		endSec: end,
		title: id,
		reason: "",
		score: 1,
		status: "pending",
		templateId: null,
		exportUrl: null,
		origin: null,
		baseCopy: {
			title: id,
			description: "",
			hashtags: [],
			scheduledFor: null,
			timezone: null,
			postedAt: null,
			ghlPostId: null,
		},
		copyByChannel: {},
		comments: [],
	};
}

{
	const clips = [
		clip("a", "s1", 0, 30),
		clip("b", "s1", 0, 120),
		clip("c", "s2", 0, 40),
	];
	const under = filterClips(clips, { maxSec: 90 });
	assert.deepEqual(
		under.map((c) => c.id),
		["a", "c"],
	);
	const source = filterClips(clips, { sourceId: "s2", maxSec: 90 });
	assert.deepEqual(
		source.map((c) => c.id),
		["c"],
	);
}

{
	const words = [
		{ text: "Welcome", start: 0, end: 0.4 },
		{ text: "to", start: 0.4, end: 0.6 },
		{ text: "the", start: 0.6, end: 0.8 },
		{ text: "spring", start: 1, end: 1.4 },
		{ text: "drop", start: 1.4, end: 1.8 },
		{ text: "later", start: 40, end: 40.4 },
	];
	const hits = searchTranscriptWords(words, "Spring drop");
	assert.equal(hits.length, 1);
	assert.equal(hits[0].start, 1);
	assert.equal(hits[0].end, 1.8);
	const clips = [
		clip("inside", "src", 0.5, 3),
		clip("other", "src", 30, 50),
		clip("elsewhere", "other", 0, 5),
	];
	assert.deepEqual(
		clipsCoveringTime(clips, "src", hits[0].start, hits[0].end).map(
			(item) => item.id,
		),
		["inside"],
	);
	assert.deepEqual(
		clipsCoveringTime(clips, "src", 40, 40.4).map((item) => item.id),
		["other"],
	);
}

{
	const data = defaultSocialData();
	assert.equal(data.salesMessaging, false);
	const denied = applySocialOp(
		data,
		{ op: "setSalesMessaging", on: true },
		"viewer",
	);
	assert.equal(denied.ok, false);
	if (!denied.ok) assert.equal(denied.status, 403);
	const allowed = applySocialOp(
		data,
		{ op: "setSalesMessaging", on: true },
		"editor",
	);
	assert.equal(allowed.ok, true);
	if (allowed.ok) assert.equal(allowed.data.salesMessaging, true);
	const withClip = defaultSocialData();
	withClip.sources.push({
		id: "src",
		name: "Talk",
		url: "https://cdn.example/talk.mp4",
		provider: null,
		fileId: null,
		durationSec: null,
	});
	withClip.clips.push(clip("idea", "src", 0, 8));
	const attached = applySocialOp(
		withClip,
		{
			op: "setFinishedVideo",
			clipId: "idea",
			templateId: "tall",
			ratio: "9:16",
			url: "https://cdn.example/finished.mp4",
			title: "Finished cut",
		},
		"editor",
	);
	assert.equal(attached.ok, true);
	if (attached.ok) {
		assert.equal(
			attached.data.clips[0]?.finishedVideos?.[0]?.url,
			"https://cdn.example/finished.mp4",
		);
		const settings = socialPlanToGenerationSettings(attached.data, {
			slug: "client-launch",
			title: "Launch",
		});
		const back = socialPlanFromGenerationSettings("Launch", settings);
		assert.equal(back.clips[0]?.finishedVideos?.[0]?.title, "Finished cut");
	}
	const viewerAttach = applySocialOp(
		withClip,
		{
			op: "setFinishedVideo",
			clipId: "idea",
			templateId: "tall",
			url: "https://cdn.example/finished.mp4",
		},
		"viewer",
	);
	assert.equal(viewerAttach.ok, false);
	assert.deepEqual(visibleRenderTemplateIds(normalizeBulkGenerate({})), []);
	const tallOnly = setRenderTemplateVisible(
		normalizeBulkGenerate({}),
		"tall",
		true,
	);
	assert.deepEqual(visibleRenderTemplateIds(tallOnly), ["tall"]);
	const both = setRenderTemplateVisible(tallOnly, "square", true);
	assert.deepEqual(visibleRenderTemplateIds(both), ["tall", "square"]);
	const squareOff = setRenderTemplateVisible(both, "square", false);
	assert.deepEqual(visibleRenderTemplateIds(squareOff), ["tall"]);
	const renders = [
		{
			templateId: "tall",
			ratio: "9:16",
			url: "https://cdn.example/tall.mp4",
			title: "Tall cut",
		},
		{
			templateId: "square",
			ratio: "1:1",
			url: "https://cdn.example/square.mp4",
			title: "Square cut",
		},
	];
	const sized = {
		...clip("idea", "src", 0, 8),
		templateId: "tall",
		ratios: [
			{ ratio: "9:16", templateId: "tall" },
			{ ratio: "1:1", templateId: "square" },
		],
	};
	assert.deepEqual(finishedVideosForClips([sized], [], renders), {});
	assert.deepEqual(
		finishedVideosForClips(
			[sized],
			visibleRenderTemplateIds(squareOff),
			renders,
		).idea?.map((video) => video.templateId),
		["tall"],
	);
	const viewerDate = applySocialOp(
		data,
		{ op: "setNextBilling", date: "2026-11-01", show: true },
		"viewer",
	);
	assert.equal(viewerDate.ok, false);
	const hiddenDate = applySocialOp(
		data,
		{ op: "setNextBilling", date: "2026-11-01", show: false },
		"editor",
	);
	assert.equal(hiddenDate.ok, true);
	if (hiddenDate.ok) {
		assert.equal(hiddenDate.data.nextBillingDate, "2026-11-01");
		assert.equal(hiddenDate.data.showNextBillingDate, false);
	}
	const shownDate = applySocialOp(
		hiddenDate.ok ? hiddenDate.data : data,
		{ op: "setNextBilling", show: true },
		"editor",
	);
	assert.equal(shownDate.ok, true);
	if (shownDate.ok) {
		assert.equal(shownDate.data.showNextBillingDate, true);
		assert.equal(
			formatBillingDate(shownDate.data.nextBillingDate ?? ""),
			"November 1, 2026",
		);
	}
	const badDate = applySocialOp(
		data,
		{ op: "setNextBilling", date: "tomorrow", show: true },
		"editor",
	);
	assert.equal(badDate.ok, false);
	assert.equal(billingDate("2026-02-31"), null);
	const oldBoard = normaliseSocialData({
		channels: [],
		sources: [],
		clips: [],
	});
	assert.equal(oldBoard.sendLink, "");
	assert.equal(oldBoard.audience, "");
	assert.equal(oldBoard.callToAction, "");
	const planned = applySocialOp(
		data,
		{
			op: "setPlanBrief",
			sendLink: "https://example.com/start",
			audience: "People who already follow the page",
			callToAction: "Start here",
		},
		"viewer",
	);
	assert.equal(planned.ok, true);
	if (planned.ok) {
		assert.equal(planned.data.sendLink, "https://example.com/start");
		assert.equal(planned.data.callToAction, "Start here");
		const withChannel = applySocialOp(
			planned.data,
			{
				op: "addChannel",
				id: "ig",
				displayName: "Main",
				platform: "instagram",
			},
			"editor",
		);
		assert.equal(withChannel.ok, true);
		if (withChannel.ok) {
			const channel = withChannel.data.channels[0];
			assert.ok(channel);
			assert.equal(
				resolveCallToAction(withChannel.data, channel),
				"Start here",
			);
			const overridden = applySocialOp(
				withChannel.data,
				{
					op: "setDestination",
					channelId: "ig",
					callToAction: "Watch on Instagram",
				},
				"viewer",
			);
			assert.equal(overridden.ok, true);
			if (overridden.ok) {
				const next = overridden.data.channels[0];
				assert.ok(next);
				assert.equal(
					resolveCallToAction(overridden.data, next),
					"Watch on Instagram",
				);
				assert.equal(overridden.data.callToAction, "Start here");
			}
		}
	}
	assert.equal(DEFAULT_VIEWS_PER_VIDEO, 500);
	assert.deepEqual(
		estimateReach({ postsPerDay: 1, pages: 2, viewsPerVideo: 500 }),
		{
			perDay: 1000,
			perMonth: 30000,
		},
	);
	assert.deepEqual(
		estimateReach({ postsPerDay: 3, pages: 4, viewsPerVideo: 500 }),
		{
			perDay: 6000,
			perMonth: 180000,
		},
	);
}

{
	const source = {
		id: "file-1",
		name: "Talk",
		url: "https://example.com/a.mp4",
	};
	let data: SocialBoardData = {
		...defaultSocialData(),
		sources: [
			{
				id: "src",
				name: "Talk",
				url: "https://example.com/a.mp4",
				provider: "HighLevel",
				fileId: "file-1",
				durationSec: 600,
			},
		],
		channels: [
			{
				id: "ch",
				platform: "instagram",
				displayName: "IG",
				profileUrl: "",
				connectionId: "conn-1",
				brandKit: null,
				intro: null,
				outro: null,
				transition: "",
				postName: "",
				defaultTitle: "",
				defaultDescription: "",
				defaultHashtags: [],
				goal: "",
				sendLink: "",
				followers: "",
				callToAction: "",
				comments: [],
			},
		],
	};
	const imported = applySocialOp(
		data,
		{
			op: "importClipIdeas",
			ideas: [
				{
					sourceId: "src",
					startSec: 1,
					endSec: 20,
					title: "Hook",
					reason: "Strong open",
				},
			],
		},
		"editor",
	);
	assert.equal(imported.ok, true);
	if (imported.ok) {
		assert.equal(imported.data.clips.length, 1);
		assert.equal(imported.data.clips[0].templateId, null);
		assert.equal(imported.data.clips[0].baseCopy.title, "Hook");
		assert.equal(imported.data.clips[0].baseCopy.description, "Strong open");
		assert.deepEqual(imported.data.clips[0].baseCopy.hashtags, ["hook"]);
		assert.equal(source.name, "Talk");
		data = imported.data;
	}
	const attached = applySocialOp(
		data,
		{ op: "setClipTemplate", clipId: data.clips[0].id, templateId: "tmpl-1" },
		"editor",
	);
	assert.equal(attached.ok, true);
	if (attached.ok) {
		assert.equal(attached.data.clips[0].templateId, "tmpl-1");
		assert.equal(source.id, "file-1");
		data = attached.data;
	}
	const viewerAttach = applySocialOp(
		data,
		{ op: "setClipTemplate", clipId: data.clips[0].id, templateId: "other" },
		"viewer",
	);
	assert.equal(viewerAttach.ok, false);

	data = {
		...data,
		clips: data.clips.map((c) => ({
			...c,
			exportUrl: "https://cdn.example/clip.mp4",
		})),
	};
	const first = canPost(data, data.clips[0].id, "ch");
	assert.equal(first.ok, true);
	const marked = applySocialOp(
		data,
		{
			op: "markPosted",
			clipId: data.clips[0].id,
			channelId: "ch",
			postedAt: "2026-10-08T12:00:00.000Z",
			ghlPostId: "post-1",
		},
		"editor",
	);
	assert.equal(marked.ok, true);
	if (marked.ok) {
		const again = canPost(marked.data, marked.data.clips[0].id, "ch");
		assert.equal(again.ok, false);
		if (!again.ok) assert.equal(again.status, 409);
	}
}

{
	let data = defaultSocialData();
	const added = applySocialOp(
		data,
		{ op: "addChannel", displayName: "IG", platform: "instagram" },
		"editor",
	);
	assert.equal(added.ok, true);
	if (!added.ok) throw new Error("channel");
	data = added.data;
	const channelId = data.channels[0].id;
	const brief = applySocialOp(
		data,
		{
			op: "setDestination",
			channelId,
			goal: "Launch the spring set",
			sendLink: "https://example.com/spring",
			followers: "12800",
			callToAction: "Shop the drop",
		},
		"viewer",
	);
	assert.equal(brief.ok, true);
	if (brief.ok) {
		assert.equal(brief.data.channels[0].goal, "Launch the spring set");
		assert.equal(brief.data.channels[0].sendLink, "https://example.com/spring");
		data = brief.data;
	}
	const first = applySocialOp(
		data,
		{
			op: "addDestinationComment",
			channelId,
			authorName: "Alex",
			body: "The link should be the product page.",
		},
		"viewer",
	);
	assert.equal(first.ok, true);
	if (first.ok) data = first.data;
	const second = applySocialOp(
		data,
		{
			op: "addDestinationComment",
			channelId,
			authorName: "Sam",
			body: "Followers are closer to 13k.",
		},
		"viewer",
	);
	assert.equal(second.ok, true);
	if (second.ok) {
		assert.equal(second.data.channels[0].comments.length, 2);
		assert.equal(second.data.channels[0].comments[1].authorName, "Sam");
	}
	const scheduled = {
		...data,
		clips: [
			{
				...clip("a", "src", 0, 20),
				copyByChannel: {
					[channelId]: {
						title: "Opening",
						description: "",
						hashtags: [],
						scheduledFor: "2026-03-04",
						timezone: null,
						postedAt: null,
						ghlPostId: null,
					},
				},
			},
		],
	};
	assert.equal(hasScheduleBefore(scheduled.clips, channelId, 2026, 9), true);
	assert.equal(hasScheduleBefore(scheduled.clips, channelId, 2026, 2), false);
	const linedUp = applySocialOp(
		{ ...data, clips: [clip("idea", "src", 0, 12)] },
		{
			op: "setSchedule",
			clipId: "idea",
			scheduledFor: "2026-10-09T09:00",
			timezone: "America/New_York",
		},
		"viewer",
	);
	assert.equal(linedUp.ok, true);
	if (linedUp.ok) {
		const saved = linedUp.data.clips[0].baseCopy;
		assert.equal(saved.scheduledFor, "2026-10-09T09:00");
		assert.equal(saved.timezone, "America/New_York");
		assert.equal(saved.postedAt, null);
		assert.deepEqual(planSlot(saved.scheduledFor), {
			day: "2026-10-09",
			time: "09:00",
		});
		assert.equal(formatPlanClock("09:00"), "9:00 AM");
		assert.equal(planTimezoneShort(saved.timezone), "ET");
		assert.deepEqual(clipScheduleDays(linedUp.data.clips[0], null), [
			"2026-10-09",
		]);
	}
	const rejected = applySocialOp(
		{ ...data, clips: [clip("idea", "src", 0, 12)] },
		{ op: "setSchedule", clipId: "idea", scheduledFor: "tomorrow morning" },
		"viewer",
	);
	assert.equal(rejected.ok, false);
	const draft = parseRevisionDraft(
		'Here is the next round {"title":"Spring drop","description":"Shop it Friday.","hashtags":["spring","drop"],"replacements":[{"find":"Welcome","replace":"Shop the drop"}],"note":"Sharper hook"}',
	);
	assert.ok(draft);
	if (draft) {
		assert.equal(draft.title, "Spring drop");
		assert.deepEqual(draft.hashtags, ["spring", "drop"]);
		assert.equal(draft.replacements[0]?.replace, "Shop the drop");
	}
	const edited = replaceEditText(
		{ timeline: { tracks: [{ clips: [{ asset: { text: "Welcome" } }] }] } },
		draft?.replacements ?? [],
	) as { timeline: { tracks: { clips: { asset: { text: string } }[] }[] } };
	assert.equal(edited.timeline.tracks[0].clips[0].asset.text, "Shop the drop");
	assert.deepEqual(collectEditText(edited), ["Shop the drop"]);
	const revised = applySocialOp(
		{ ...data, clips: [clip("idea", "src", 0, 12)] },
		{
			op: "addRevision",
			clipId: "idea",
			title: "Spring drop",
			description: "Shop it Friday.",
			hashtags: ["spring"],
			templateId: "tmpl-2",
			note: "Sharper hook",
		},
		"editor",
	);
	assert.equal(revised.ok, true);
	if (revised.ok) {
		const next = revised.data.clips[0];
		assert.equal(next.templateId, "tmpl-2");
		assert.equal(next.exportUrl, null);
		assert.equal(next.baseCopy.title, "Spring drop");
		assert.equal(next.revisions?.length, 1);
		assert.equal(next.revisions?.[0]?.title, "idea");
		assert.equal(next.revisions?.[0]?.authorName, "");
		assert.equal(next.versionAuthor, "");
	}
	const named = applySocialOp(
		{
			...data,
			clips: [
				{
					...clip("idea", "src", 0, 12),
					templateId: "tmpl-1",
					versionId: "v1",
					versionAuthor: "Ava",
					versionCreatedAt: "2026-10-08T12:00:00.000Z",
				},
			],
		},
		{
			op: "addRevision",
			clipId: "idea",
			templateId: "tmpl-2",
			editedTemplateId: "tmpl-1",
			authorName: "Sam",
		},
		"editor",
	);
	assert.equal(named.ok, true);
	if (named.ok) {
		const next = named.data.clips[0];
		assert.equal(next.versionAuthor, "Sam");
		assert.equal(next.templateId, "tmpl-2");
		assert.equal(next.revisions?.[0]?.authorName, "Ava");
		assert.equal(next.revisions?.[0]?.createdAt, "2026-10-08T12:00:00.000Z");
		assert.equal(next.revisions?.[0]?.templateId, "tmpl-1");
		const approved = applySocialOp(
			named.data,
			{
				op: "approveVersion",
				clipId: "idea",
				revisionId: next.revisions?.[0]?.id,
			},
			"viewer",
		);
		assert.equal(approved.ok, true);
		if (approved.ok) {
			const chosen = approved.data.clips[0];
			assert.equal(chosen.status, "approved");
			assert.equal(chosen.templateId, "tmpl-1");
			assert.equal(chosen.versionAuthor, "Ava");
			assert.equal(chosen.versionId, next.revisions?.[0]?.id);
			assert.equal(
				chosen.revisions?.some((item) => item.authorName === "Sam"),
				true,
			);
		}
	}
	const viewerRevise = applySocialOp(
		{ ...data, clips: [clip("idea", "src", 0, 12)] },
		{ op: "addRevision", clipId: "idea", title: "Nope" },
		"viewer",
	);
	assert.equal(viewerRevise.ok, false);
}

{
	const words = [
		{ text: "Welcome", start: 0, end: 0.4 },
		{ text: "to", start: 0.4, end: 0.6 },
		{ text: "the", start: 0.6, end: 0.8 },
		{ text: "spring", start: 1, end: 1.4 },
		{ text: "drop", start: 1.4, end: 1.8 },
	];
	const longer = nudgeClipBounds(words, 0.4, 1.8, "start", "expand");
	assert.deepEqual(longer, { startSec: 0, endSec: 1.8 });
	const shorter = nudgeClipBounds(words, 0, 1.8, "end", "shrink");
	assert.deepEqual(shorter, { startSec: 0, endSec: 1.4 });
	assert.equal(nudgeClipBounds(words, 0.6, 1.8, "end", "shrink"), null);
	assert.equal(nudgeClipBounds(words, 0, 1.8, "end", "expand"), null);
	const data = defaultSocialData();
	data.sources.push({
		id: "src",
		name: "Talk",
		url: "https://cdn.example/talk.mp4",
		provider: null,
		fileId: null,
		durationSec: null,
	});
	data.clips.push(clip("idea", "src", 0.4, 1.8));
	const moved = applySocialOp(
		data,
		{ op: "setBounds", clipId: "idea", startSec: 0, endSec: 1.8 },
		"viewer",
	);
	assert.equal(moved.ok, true);
	if (moved.ok) {
		assert.equal(moved.data.clips[0].startSec, 0);
		assert.equal(moved.data.clips[0].endSec, 1.8);
	}
}

{
	const pieces = [
		{
			startSec: 0,
			endSec: 12,
			title: "Hook",
			reason: "Opening",
			score: 0.4,
			text: "Welcome to the spring drop",
		},
		{
			startSec: 40,
			endSec: 55,
			title: "Middle",
			reason: "Aside",
			score: 0.2,
			text: "A side note",
		},
		{
			startSec: 80,
			endSec: 98,
			title: "Payoff",
			reason: "Close",
			score: 0.9,
			text: "Here is the offer",
		},
	];
	const grouped = parseClipMontage(
		'{"clips":[{"title":"Spring offer","reason":"Hook then payoff","partIndexes":[0,2,2]},{"title":"","reason":"","partIndexes":[9]}]}',
		pieces.length,
	);
	assert.ok(grouped);
	if (!grouped) throw new Error("montage");
	assert.deepEqual(grouped[0].partIndexes, [0, 2]);
	const assembled = assembleClipPieces(pieces, grouped);
	assert.equal(assembled.length, 2);
	assert.equal(assembled[0].title, "Spring offer");
	assert.deepEqual(assembled[0].parts, [
		{ startSec: 0, endSec: 12 },
		{ startSec: 80, endSec: 98 },
	]);
	assert.equal(assembled[0].score, 0.9);
	assert.equal(assembled[1].title, "Middle");
	assert.equal(parseClipMontage("no json", 3), null);
	const data = defaultSocialData();
	data.sources.push({
		id: "src",
		name: "Talk",
		url: "https://cdn.example/talk.mp4",
		provider: null,
		fileId: null,
		durationSec: null,
	});
	const imported = applySocialOp(
		data,
		{
			op: "importClipIdeas",
			ideas: [
				{
					sourceId: "src",
					title: "Spring offer",
					reason: "Hook then payoff",
					score: 0.9,
					parts: assembled[0].parts,
				},
			],
		},
		"editor",
	);
	assert.equal(imported.ok, true);
	if (imported.ok) {
		const saved = imported.data.clips[0];
		assert.equal(saved.startSec, 0);
		assert.equal(saved.endSec, 12);
		assert.deepEqual(saved.parts, assembled[0].parts);
		assert.equal(clipLengthSec(saved), 30);
		assert.deepEqual(
			clipsCoveringTime(imported.data.clips, "src", 80, 90).map(
				(item) => item.id,
			),
			[saved.id],
		);
		const nudged = applySocialOp(
			imported.data,
			{
				op: "setBounds",
				clipId: saved.id,
				partIndex: 1,
				startSec: 80,
				endSec: 100,
			},
			"viewer",
		);
		assert.equal(nudged.ok, true);
		if (nudged.ok) {
			assert.equal(nudged.data.clips[0].startSec, 0);
			assert.deepEqual(nudged.data.clips[0].parts?.[1], {
				startSec: 80,
				endSec: 100,
			});
		}
	}
}

{
	const hidden = listToolDescriptors({ includeLivestream: false }).map(
		(t) => t.name,
	);
	assert.equal(hidden.includes("social_plan_get"), false);
	const shown = listToolDescriptors({ includeLivestream: true }).map(
		(t) => t.name,
	);
	assert.equal(shown.includes("social_plan_attach_video"), true);
	assert.equal(shown.includes("social_plan_find_templates"), true);
	assert.equal(shown.includes("social_plan_import"), true);
	assert.equal(hidden.includes("social_plan_from_pipeline"), false);
	assert.equal(hidden.includes("social_plan_attach_template_group"), false);
	const plan = defaultSocialData();
	plan.audience = "People who already follow the page";
	plan.sendLink = "https://example.com/start";
	plan.callToAction = "Start here";
	plan.sources.push({
		id: "src",
		name: "Talk",
		url: "https://cdn.example/talk.mp4",
		provider: null,
		fileId: "file-1",
		durationSec: 30,
	});
	plan.clips.push({
		...clip("idea", "src", 4, 12),
		baseCopy: {
			...clip("idea", "src", 4, 12).baseCopy,
			description: "The offer",
		},
	});
	const settings = socialPlanToGenerationSettings(plan, {
		slug: "client-launch",
		title: "Launch",
	});
	const files = settings.selectedFiles as Record<
		string,
		{ url?: string; durationSec?: number }
	>;
	assert.equal(files["src::file-1"]?.url, "https://cdn.example/talk.mp4");
	assert.equal(files["src::file-1"]?.durationSec, 30);
	const groups = (settings.bulkGenerate as { groups?: { name?: string }[] })
		.groups;
	assert.equal(
		groups?.some((group) => group.name === "idea"),
		true,
	);
	const roundTrip = socialPlanFromGenerationSettings("Launch", settings);
	assert.equal(roundTrip.audience, plan.audience);
	assert.equal(roundTrip.callToAction, "Start here");
	assert.equal(roundTrip.clips[0]?.title, "idea");
	const derived = socialPlanFromGenerationSettings("From pipeline", {
		selectedFiles: files,
		bulkGenerate: settings.bulkGenerate,
		agent: {
			cta: {
				kind: "custom",
				message: "Watch",
				url: "https://example.com/watch",
			},
		},
	});
	assert.equal(derived.sendLink, "https://example.com/watch");
	assert.equal(derived.callToAction, "Watch");
	assert.equal(derived.sources[0]?.name, "Talk");
	assert.equal(derived.clips.length, 1);
	assert.equal(derived.sources[0]?.durationSec, 30);
	const denied = applySocialOp(
		plan,
		{
			op: "setPitch",
			brandName: "North",
			logoUrl: "https://cdn.example/logo.png",
			letter: "Here is what your clips can look like.",
		},
		"viewer",
	);
	assert.equal(denied.ok, false);
	const pitched = applySocialOp(
		plan,
		{
			op: "setPitch",
			brandName: "North",
			logoUrl: "https://cdn.example/logo.png",
			letter: "Here is what your clips can look like.",
		},
		"editor",
	);
	assert.equal(pitched.ok, true);
	if (pitched.ok) {
		assert.equal(pitched.data.letter, "Here is what your clips can look like.");
		assert.equal(pitched.data.brandKit.brandName, "North");
		assert.equal(
			pitched.data.brandKit.logo?.url,
			"https://cdn.example/logo.png",
		);
	}
	const withLetter = socialPlanToGenerationSettings(
		pitched.ok ? pitched.data : plan,
		{ slug: "client-launch", title: "Launch" },
	);
	const another = socialPlanFromGenerationSettings("Second", {
		...withLetter,
		socialPlan: {
			...(withLetter.socialPlan as Record<string, unknown>),
			board: undefined,
		},
	});
	assert.equal(another.letter, "");
	assert.equal(another.clips.length, 1);
	const same = socialPlanFromGenerationSettings("Launch", withLetter);
	assert.equal(same.letter, "Here is what your clips can look like.");
	assert.deepEqual(resolvePipelinePlanTarget("", "client-launch"), {
		slug: "client-launch",
		rename: false,
	});
	assert.deepEqual(
		resolvePipelinePlanTarget("client-launch", "client-launch"),
		{
			slug: "client-launch",
			rename: false,
		},
	);
	assert.deepEqual(resolvePipelinePlanTarget("client-launch", "other-name"), {
		slug: "other-name",
		rename: true,
	});
	assert.equal(planPasswordIsActive(undefined), false);
	assert.equal(
		planPasswordIsActive({ passwordEnabled: false, password: "secret" }),
		false,
	);
	assert.equal(
		planPasswordIsActive({ passwordEnabled: true, password: "  " }),
		false,
	);
	assert.equal(
		planPasswordIsActive({ passwordEnabled: true, password: "secret" }),
		true,
	);
	const presented = applyPlanPresentation(plan, {
		letter: "Welcome in.",
		logoUrl: "https://cdn.example/mark.png",
		salesMessaging: true,
	});
	assert.equal(presented.letter, "Welcome in.");
	assert.equal(presented.brandKit.logo?.url, "https://cdn.example/mark.png");
	assert.equal(presented.salesMessaging, true);
	const kept = socialPlanToGenerationSettings(plan, {
		slug: "client-launch",
		title: "Launch",
		previous: {
			socialPlan: { passwordEnabled: true, password: "secret" },
		},
	});
	assert.equal(
		(kept.socialPlan as { passwordEnabled?: boolean }).passwordEnabled,
		true,
	);
	assert.equal((kept.socialPlan as { password?: string }).password, "secret");
	const off = socialPlanToGenerationSettings(plan, {
		slug: "client-launch",
		title: "Launch",
	});
	assert.equal(
		(off.socialPlan as { passwordEnabled?: boolean }).passwordEnabled,
		false,
	);
	const approved = applySocialOp(
		pitched.ok ? pitched.data : plan,
		{ op: "setClipStatus", clipId: "idea", status: "approved" },
		"viewer",
	);
	assert.equal(approved.ok, true);
	if (approved.ok) {
		const synced = socialPlanToGenerationSettings(approved.data, {
			slug: "client-launch",
			title: "Launch",
		});
		const back = socialPlanFromGenerationSettings("Launch", synced);
		assert.equal(back.clips[0]?.status, "approved");
		assert.equal(
			(synced.socialPlan as { slug?: string }).slug,
			"client-launch",
		);
	}
}

{
	const plan = defaultSocialData();
	plan.salesMessaging = true;
	plan.audience = "Existing followers";
	plan.sendLink = "https://example.com/start";
	plan.callToAction = "Start here";
	plan.nextBillingDate = "2026-11-01";
	plan.showNextBillingDate = true;
	plan.brandKit = { brandName: "North" };
	plan.channels.push({
		id: "ig",
		platform: "instagram",
		displayName: "North",
		profileUrl: "https://instagram.com/north",
		connectionId: "acct-1",
		brandKit: null,
		intro: null,
		outro: null,
		transition: "",
		postName: "",
		defaultTitle: "",
		defaultDescription: "",
		defaultHashtags: [],
		goal: "Grow the page",
		sendLink: "",
		followers: "10000",
		callToAction: "Follow for the next one",
		comments: [
			{
				id: "c1",
				authorName: "Sam",
				body: "Use this page",
				createdAt: "2026-10-08T12:00:00.000Z",
				target: "destination",
				channelId: "ig",
			},
		],
	});
	plan.sources.push({
		id: "src",
		name: "Talk",
		url: "https://cdn.example/talk.mp4",
		provider: null,
		fileId: "file-1",
		durationSec: 30,
	});
	const idea = clip("idea", "src", 4, 12);
	idea.parts = [
		{ startSec: 4, endSec: 8 },
		{ startSec: 20, endSec: 28 },
	];
	idea.status = "approved";
	idea.templateId = "tall";
	idea.ratios = [
		{ ratio: "9:16", templateId: "tall" },
		{ ratio: "16:9", templateId: "wide" },
	];
	idea.baseCopy = {
		...idea.baseCopy,
		description: "The offer",
		hashtags: ["launch"],
		scheduledFor: "2026-10-10T09:00",
		timezone: "America/New_York",
	};
	idea.comments = [
		{
			id: "n1",
			authorName: "Sam",
			body: "Shorter",
			createdAt: "2026-10-08T12:00:00.000Z",
			target: "clip",
			channelId: null,
		},
	];
	idea.copyByChannel = {
		ig: { ...idea.baseCopy, title: "Page title" },
	};
	plan.clips.push(idea, clip("other", "src", 30, 40));
	const settings = socialPlanToGenerationSettings(plan, {
		slug: "client-launch",
		title: "Launch",
		previous: {
			selectedFiles: {
				"library::extra": {
					fileId: "extra",
					sourceId: "library",
					provider: "HighLevel",
					name: "B-roll",
					url: "https://cdn.example/broll.mp4",
				},
			},
			bulkGenerate: {
				groups: [
					{
						id: "keep-me",
						name: "Keep",
						kind: "video",
						templatesByRatio: {},
					},
				],
			},
			agent: { notes: "leave this" },
			publishingProfiles: [
				{
					id: "manual-1",
					scope: "platform",
					platform: "youtube",
					accountName: "Existing",
					settings: {},
					textRules: [],
					post: true,
				},
			],
		},
	});
	const profiles = settings.publishingProfiles as {
		id: string;
		post?: boolean;
	}[];
	assert.equal(
		profiles.some(
			(profile) => profile.id === "social:ig" && profile.post === false,
		),
		true,
	);
	assert.equal(
		profiles.find((profile) => profile.id === "manual-1")?.post,
		true,
	);
	assert.equal((settings.agent as { notes?: string }).notes, "leave this");
	const back = socialPlanFromGenerationSettings("Launch", settings);
	assert.equal(back.salesMessaging, true);
	assert.equal(back.showNextBillingDate, true);
	assert.equal(back.brandKit.brandName, "North");
	assert.equal(
		back.channels.find((channel) => channel.id === "ig")?.goal,
		"Grow the page",
	);
	assert.equal(
		back.channels.find((channel) => channel.id === "ig")?.comments[0]?.body,
		"Use this page",
	);
	assert.equal(
		back.channels.some((channel) => channel.platform === "youtube"),
		true,
	);
	assert.equal(
		back.sources.find((source) => source.id === "src")?.durationSec,
		30,
	);
	assert.equal(
		back.sources.some((source) => source.name === "B-roll"),
		true,
	);
	const restored = back.clips.find((clip) => clip.id === "idea");
	assert.deepEqual(restored?.parts, [
		{ startSec: 4, endSec: 8 },
		{ startSec: 20, endSec: 28 },
	]);
	assert.equal(restored?.status, "approved");
	assert.equal(restored?.templateId, "tall");
	assert.equal(
		restored?.ratios?.some((ratio) => ratio.templateId === "wide"),
		true,
	);
	assert.deepEqual(restored?.baseCopy.hashtags, ["launch"]);
	assert.equal(restored?.baseCopy.scheduledFor, "2026-10-10T09:00");
	assert.equal(restored?.comments[0]?.body, "Shorter");
	assert.equal(restored?.copyByChannel.ig?.title, "Page title");
	const edited = structuredClone(settings) as typeof settings & {
		bulkGenerate: {
			groups: {
				id: string;
				mergeData?: {
					rows: {
						clipIdeas?: Record<string, { endSec: number; text?: string }>;
					}[];
				};
			}[];
		};
		brandGuide: { brandName?: string };
		agent: { cta?: { message?: string } };
	};
	for (const group of edited.bulkGenerate.groups) {
		for (const row of group.mergeData?.rows ?? []) {
			for (const item of Object.values(row.clipIdeas ?? {})) {
				if (item.endSec === 8) {
					item.endSec = 9;
					item.text = "Updated offer";
				}
			}
		}
	}
	edited.brandGuide = { brandName: "South" };
	edited.agent.cta = { ...(edited.agent.cta ?? {}), message: "Watch this" };
	const overlay = socialPlanFromGenerationSettings("Launch", edited);
	const moved = overlay.clips.find((clip) => clip.id === "idea");
	assert.equal(moved?.parts?.[0]?.endSec, 9);
	assert.equal(moved?.baseCopy.description, "Updated offer");
	assert.equal(moved?.status, "approved");
	assert.equal(moved?.baseCopy.scheduledFor, "2026-10-10T09:00");
	assert.equal(overlay.brandKit.brandName, "South");
	assert.equal(overlay.callToAction, "Watch this");
	const dropped = socialPlanToGenerationSettings(
		{ ...plan, clips: plan.clips.filter((clip) => clip.id === "idea") },
		{ slug: "client-launch", title: "Launch", previous: settings },
	);
	const kept =
		(dropped.bulkGenerate as { groups?: { id: string }[] }).groups ?? [];
	const removed = (
		settings.socialPlan as { groupIds?: string[] }
	).groupIds?.find(
		(id) =>
			!(dropped.socialPlan as { groupIds?: string[] }).groupIds?.includes(id),
	);
	assert.equal(typeof removed, "string");
	assert.equal(
		kept.some((group) => group.id === removed),
		false,
	);
	assert.equal(
		kept.some((group) => group.id === "keep-me"),
		true,
	);
	assert.equal(
		(dropped.selectedFiles as Record<string, unknown>)["library::extra"] !=
			null,
		true,
	);
}

{
	assert.equal(ratioFromSize(1080, 1920), "9:16");
	assert.equal(ratioFromSize(1920, 1080), "16:9");
	assert.equal(ratioFromSize(1080, 1080), "1:1");
	const data = defaultSocialData();
	data.sources.push({
		id: "src",
		name: "Talk",
		url: "https://cdn.example/talk.mp4",
		provider: null,
		fileId: null,
		durationSec: null,
	});
	data.clips.push(clip("idea", "src", 0, 8));
	const denied = applySocialOp(
		data,
		{
			op: "setClipRatios",
			clipId: "idea",
			templateId: "tall",
			ratios: [
				{ ratio: "16:9", templateId: "wide" },
				{ ratio: "9:16", templateId: "tall" },
			],
		},
		"viewer",
	);
	assert.equal(denied.ok, false);
	const attached = applySocialOp(
		data,
		{
			op: "setClipRatios",
			clipId: "idea",
			templateId: "tall",
			ratios: [
				{ ratio: "16:9", templateId: "wide" },
				{ ratio: "9:16", templateId: "tall" },
			],
		},
		"editor",
	);
	assert.equal(attached.ok, true);
	if (attached.ok) {
		const saved = attached.data.clips[0];
		assert.equal(saved.templateId, "tall");
		assert.deepEqual(
			sortClipRatios(saved.ratios ?? []).map((item) => item.ratio),
			["9:16", "16:9"],
		);
		assert.equal(clipHasTemplate(saved, "wide"), true);
		assert.equal(clipHasTemplate(saved, "other"), false);
	}
}

{
	const empty = defaultSocialData();
	const added = applySocialOp(
		empty,
		{
			op: "addContentLink",
			url: "https://cdn.example/talk.mp4",
			label: "Interview",
		},
		"viewer",
	);
	assert.equal(added.ok, true);
	if (added.ok) {
		const second = applySocialOp(
			added.data,
			{ op: "addContentLink", url: "https://cdn.example/other.mp4", label: "B-roll" },
			"viewer",
		);
		assert.equal(second.ok, true);
		if (second.ok) {
		assert.equal(second.data.contentLinks.length, 2);
		assert.equal(second.data.contentLinks[0]?.label, "Interview");
		assert.equal(second.data.contentLinks[1]?.label, "B-roll");
		const named = applySocialOp(
			second.data,
			{
				op: "renameContentLink",
				id: second.data.contentLinks[0]?.id,
				label: "Talk",
			},
			"viewer",
		);
		assert.equal(named.ok, true);
		if (named.ok) assert.equal(named.data.contentLinks[0]?.label, "Talk");
		const cleared = applySocialOp(
			named.ok ? named.data : second.data,
			{
				op: "renameContentLink",
				id: second.data.contentLinks[0]?.id,
				label: "  ",
			},
			"viewer",
		);
		assert.equal(cleared.ok, true);
		if (cleared.ok) assert.equal(cleared.data.contentLinks[0]?.label, "");
		const again = applySocialOp(
			second.data,
			{ op: "addContentLink", url: "https://cdn.example/talk.mp4" },
			"viewer",
		);
		assert.equal(again.ok, false);
		const bad = applySocialOp(
			second.data,
			{ op: "addContentLink", url: "not a link" },
			"viewer",
		);
		assert.equal(bad.ok, false);
		const id = second.data.contentLinks[0]?.id ?? "";
		const hidden = applySocialOp(
			second.data,
			{ op: "removeContentLink", id },
			"viewer",
		);
		assert.equal(hidden.ok, true);
		if (hidden.ok) {
		assert.equal(hidden.data.contentLinks.length, 2);
		assert.equal(hidden.data.contentLinks[0]?.hidden, true);
		assert.equal(boardForRole(hidden.data, false).contentLinks.length, 1);
		assert.equal(
			boardForRole(hidden.data, false, true).contentLinks.length,
			2,
		);
		const stillThere = applySocialOp(
			hidden.data,
			{ op: "removeContentLink", id },
			"viewer",
		);
		assert.equal(stillThere.ok, true);
		if (stillThere.ok) assert.equal(stillThere.data.contentLinks.length, 2);
		const purged = applySocialOp(
			hidden.data,
			{ op: "removeContentLink", id },
			"viewer",
			{ purgeContentLinks: true },
		);
		assert.equal(purged.ok, true);
		if (purged.ok) {
			assert.equal(purged.data.contentLinks.length, 1);
			assert.equal(purged.data.contentLinks[0]?.label, "B-roll");
		}
		}
		}
	}
	const kept = normaliseSocialData({
		contentLinks: [
			{ id: "a", url: "https://cdn.example/a", label: "A", hidden: true },
			{ url: "javascript:alert(1)", label: "no" },
			{ id: "a2", url: "https://cdn.example/a", label: "dup" },
		],
	});
	assert.equal(kept.contentLinks.length, 1);
	assert.equal(kept.contentLinks[0]?.label, "A");
	assert.equal(kept.contentLinks[0]?.hidden, true);
}

{
	const tool = socialBoardTools.find((t) => t.name === "social_plan_get");
	assert.ok(tool?.handler);
	const supabase = {
		from() {
			return {
				select() {
					return this;
				},
				eq() {
					return this;
				},
				maybeSingle: async () => ({
					data: { email: "viewer@example.com" },
					error: null,
				}),
			};
		},
	};
	void assert
		.rejects(
			() =>
				tool!.handler!({ slug: "client-launch" }, {
					userId: "user-1",
					supabase,
				} as unknown as McpToolContext),
			(err: unknown) => {
				assert.equal((err as { status?: number }).status, 403);
				return true;
			},
		)
		.then(() => {
			console.log("social-board tests ok");
		})
		.catch((err: unknown) => {
			console.error(err);
			process.exit(1);
		});
}
