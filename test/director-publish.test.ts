import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { ensureCtaSlide, trimDeckToTarget } from "../lib/ai-director/deck-length";
import { aiPicturesLead, aiPicturesWhere, gateNeed } from "../lib/ai-director/entitlement-gate";
import {
	applyPublishOps,
	approveCard,
	missingCopyPlatforms,
	platformRatios,
	platformsNamed,
	postNowCard,
	publishAnswer,
	scheduleCard,
	scheduleTimeFromText,
	validatePublishOps,
} from "../lib/ai-director/publish-flow";
import { storyboardSettingsFromArgs } from "../lib/ai-director/storyboard-flow";
import { sourceSpansOf, visualBlockFromEvidence } from "../lib/social/visual-block";
import { parseSlidePlan, slideSeconds } from "../lib/template/components/slide-plan";

test("platform words map to the shapes a plan carries", () => {
	assert.deepEqual(platformRatios("make it for TikTok and YouTube"), ["9:16", "16:9"]);
	assert.deepEqual(platformRatios("post to X and LinkedIn"), ["1:1"]);
	assert.deepEqual(platformRatios("a slideshow about taxes"), []);
});

test("the card writes only the copy the render did not already leave on the item", () => {
	const have = [{ platform: "youtube" }, { platform: "tiktok" }];
	assert.deepEqual(missingCopyPlatforms(have, ["youtube", "tiktok", "instagram"]), ["instagram"]);
	assert.deepEqual(missingCopyPlatforms(have, ["YouTube", "TikTok"]), []);
	assert.deepEqual(missingCopyPlatforms([], ["x", "x", "linkedin"]), ["x", "linkedin"]);
});

test("publish requests read as form ops, never as approvals by accident", () => {
	assert.deepEqual(publishAnswer("approve"), [{ op: "approve" }]);
	for (const said of ["reject it", "Reject again.", "reject it again"]) assert.deepEqual(publishAnswer(said), [{ op: "reject" }], said);
	assert.deepEqual(publishAnswer("post it now"), [{ op: "post_now" }]);
	assert.deepEqual(publishAnswer("schedule it automatically"), [{ op: "set_schedule", auto: true }]);
	assert.deepEqual(platformsNamed("post to tiktok and x"), ["tiktok", "twitter"]);
	const friday = publishAnswer("post to TikTok and X on Friday at 6", new Date("2026-10-27T10:00:00"));
	assert.ok(friday);
	assert.equal(friday[0].op, "select_accounts");
	assert.equal(friday[1].op, "set_schedule");
	const at = new Date((friday[1] as { at: string }).at);
	assert.equal(at.getDay(), 5);
	assert.equal(at.getHours(), 18);
	assert.equal(publishAnswer("make a 45 second slideshow"), null);
	assert.equal(publishAnswer("rewrite the caption for instagram")?.[0].op, "regenerate_copy");
});

test("schedule times are in the future and read evening for small hours", () => {
	const now = new Date("2026-10-27T20:00:00");
	const tomorrow = scheduleTimeFromText("tomorrow at 9am", now);
	assert.ok(tomorrow);
	assert.equal(new Date(tomorrow).getDate(), 28);
	assert.equal(new Date(tomorrow).getHours(), 9);
	const tonight = scheduleTimeFromText("at 6", now);
	assert.ok(tonight);
	assert.equal(new Date(tonight).getDate(), 28);
	assert.equal(scheduleTimeFromText("make it 45 seconds", now), null);
});

test("a clip Auto post was faster with: the card shows its time, and only an asked-for change moves it", async () => {
	const card = {
		queueItemId: "q1",
		pipelineId: "p1",
		qcPassed: true,
		accounts: [{ id: "yt", platform: "youtube", name: "Main", selected: true }],
		copy: [],
		schedule: { mode: "review" as const },
		status: "review" as const,
		notes: [],
	};
	const at = "2099-01-05T09:00:00.000Z";
	const later = "2099-01-07T15:00:00.000Z";
	let approved: { status: number; body: unknown } = { status: 200, body: { result: { item: { id: "q1", status: "scheduled", scheduled_for: at } } } };
	let calls: Array<{ tool: string; args: Record<string, unknown> }> = [];
	const fetchBefore = globalThis.fetch;
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		const call = JSON.parse(String(init?.body)) as (typeof calls)[number];
		calls.push(call);
		const answer = call.tool === "queue_approve" ? approved : { status: 200, body: { result: call.tool === "queue_post_now" ? { ok: true, status: "posted" } : { item: { id: "q1" } } } };
		return new Response(JSON.stringify(answer.body), { status: answer.status });
	}) as typeof fetch;
	const press = async (action: () => Promise<{ status: string; notes: string[] }>) => {
		calls = [];
		const next = await action();
		return [next.status, calls.map((c) => c.tool).join(" "), next.notes[0]];
	};
	try {
		const [status, tools, note] = await press(() => approveCard(card));
		assert.deepEqual([status, tools], ["scheduled", "queue_approve"]);
		assert.match(note, /^Already scheduled for .*2099/);
		// "Auto" asks for the next free time, and it has one. The oldest approved clip is not this one.
		assert.deepEqual((await press(() => scheduleCard(card, { mode: "auto" }))).slice(0, 2), ["scheduled", "queue_approve"]);
		assert.deepEqual((await press(() => scheduleCard(card, { mode: "at", at: later }))).slice(0, 2), ["scheduled", "queue_approve queue_schedule"]);
		assert.equal(calls[1].args.scheduledFor, later);
		assert.deepEqual((await press(() => postNowCard(card))).slice(0, 2), ["posted", "queue_approve queue_post_now"]);

		approved = { status: 409, body: { error: "This clip has already been posted" } };
		for (const action of [() => approveCard(card), () => postNowCard(card), () => scheduleCard(card, { mode: "at", at: later })]) {
			assert.deepEqual(await press(action), ["review", "queue_approve", "Couldn't approve: This clip has already been posted"]);
		}
		approved = { status: 200, body: { result: { item: { id: "q1", status: "approved" } } } };
		assert.equal((await press(() => approveCard(card)))[0], "approved");
		assert.equal(calls[0].args.userApproved, true, "the button is the person's yes");
	} finally {
		globalThis.fetch = fetchBefore;
	}
});

test("a clip whose post was not taken back is kept, the person is told how to go on, and a second Reject deletes it", async () => {
	const card = { queueItemId: "q1", pipelineId: "p1", qcPassed: true, accounts: [], copy: [], schedule: { mode: "review" as const }, status: "scheduled" as const, notes: [] };
	let asked: string[] = [];
	const fetchBefore = globalThis.fetch;
	globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
		asked.push(`${init?.method} ${url}`);
		if (String(url).endsWith("&anyway=1")) return Response.json({ ok: true });
		return Response.json({ error: "HighLevel did not take the post back.", code: "post_still_live", heldBy: "HighLevel", takenBack: 1 }, { status: 409 });
	}) as typeof fetch;
	try {
		const kept = await applyPublishOps(card, [{ op: "reject" }], {});
		assert.deepEqual([kept.status, kept.rejectHeld], ["scheduled", true]);
		assert.match(kept.notes.join(" "), /could not be taken back from HighLevel.* other posts were taken back\. To delete the clip here all the same, say reject again\.$/);
		assert.doesNotMatch(kept.notes.join(" "), /anyway/, "no hint meant for an AI app");
		const gone = await applyPublishOps(kept, [{ op: "reject" }], {});
		assert.deepEqual([gone.status, gone.notes], ["rejected", ["The clip is deleted here. Its post may still go out at its time."]]);
		assert.deepEqual(asked, ["DELETE /api/pipeline-queue?id=q1", "DELETE /api/pipeline-queue?id=q1&anyway=1"]);
		asked = [];
		globalThis.fetch = (async () => Response.json({ error: "Not found" }, { status: 404 })) as typeof fetch;
		const failed = await applyPublishOps(card, [{ op: "reject" }], {});
		assert.deepEqual([failed.status, failed.rejectHeld, failed.notes], ["scheduled", undefined, ["Couldn't reject: Not found"]]);
	} finally {
		globalThis.fetch = fetchBefore;
	}
});

test("model publish ops are validated", () => {
	assert.deepEqual(validatePublishOps({ ops: [{ op: "approve" }] }), [{ op: "approve" }]);
	assert.throws(() => validatePublishOps({ ops: [{ op: "set_schedule" }] }));
	assert.throws(() => validatePublishOps({ ops: [{ op: "select_accounts" }] }));
	assert.throws(() => validatePublishOps({ ops: [] }));
	assert.equal((validatePublishOps({ ops: [{ op: "set_schedule", at: "2030-01-01T10:00:00Z" }] })[0] as { at: string }).at, "2030-01-01T10:00:00.000Z");
});

test("the on-screen block names text, people, and logos once each", () => {
	const block = visualBlockFromEvidence(
		[
			{ text: "FOLDHOME", t0: 6 },
			{ text: "foldhome", t0: 7 },
			{ text: "0:12", t0: 1 },
			{ text: "Homes that unfold", t0: 3 },
		],
		[
			{ kind: "person", label: "Elon Musk", tSec: 1 },
			{ kind: "logo", label: "Foldhome", tSec: 6 },
			{ kind: "person", label: "Elon Musk", tSec: 2 },
		],
	);
	assert.match(block, /Text on screen: "Homes that unfold", "FOLDHOME"/);
	assert.match(block, /People: Elon Musk\n/);
	assert.match(block, /Logos: Foldhome/);
	assert.ok(!/0:12/.test(block));
	assert.equal(visualBlockFromEvidence([], []), "");
	assert.equal(sourceSpansOf([{ provider: "p", providerFileId: "f", fromSec: 0, toSec: 5 }, { bad: true }]).length, 1);
});

test("entitlement gate allows on plan, trial credit, or unknown; refuses otherwise", () => {
	const base = {
		enforced: true,
		features: [] as never[],
		maxStorageBytes: 0,
		maxHostedSocialAccounts: 0,
		uploadsBlocked: false,
		trialEligible: true,
		trial: { comfy_generation: { limit: 3, remaining: 1 } },
		social: { used: 0, limit: 0 },
	};
	assert.equal(gateNeed(null, "ai_video"), null);
	assert.equal(gateNeed({ ...base, enforced: false }, "ai_video"), null);
	assert.equal(gateNeed(base, "ai_video"), null, "a trial credit covers the shot");
	const spent = gateNeed({ ...base, trial: { comfy_generation: { limit: 3, remaining: 0 } } }, "ai_video");
	assert.equal(spent?.feature, "comfy");
	assert.match(spent?.alternative ?? "", /AI picture/);
	assert.equal(gateNeed({ ...base, features: ["comfy"] as never[] }, "ai_video"), null);
	assert.equal(gateNeed(base, "hosted_account")?.title, "more social accounts");
	assert.equal(gateNeed({ ...base, maxHostedSocialAccounts: null }, "hosted_account"), null);
	assert.equal(gateNeed(base, "storage"), null);
	assert.equal(gateNeed({ ...base, uploadsBlocked: true }, "storage")?.title, "more storage");
});

test("the Director says where AI pictures are made: a cloud GPU on a plan with AI generation, this device otherwise", () => {
	const base = {
		enforced: true,
		features: [] as never[],
		maxStorageBytes: 0,
		maxHostedSocialAccounts: 0,
		uploadsBlocked: false,
		trialEligible: false,
		trial: null,
		social: null,
	};
	assert.equal(aiPicturesWhere(null), "device", "an unknown plan is spoken of as the device, never a promise of the cloud");
	assert.equal(aiPicturesWhere(base), "device");
	assert.equal(aiPicturesWhere({ ...base, features: ["comfy"] as never[] }), "cloud");
	assert.match(aiPicturesLead(base), /made on your device/);
	assert.match(aiPicturesLead({ ...base, features: ["comfy"] as never[] }), /cloud GPU/);
	assert.doesNotMatch(aiPicturesLead({ ...base, features: ["comfy"] as never[] }), /your device/);
	const flow = readFileSync(join(process.cwd(), "lib/ai-director/storyboard-flow.ts"), "utf8");
	assert.match(flow, /aiPicturesLead\(await loadDirectorEntitlements\(\)\.catch\(\(\) => null\)\)/);
	assert.doesNotMatch(flow, /lead: "Those slides are AI pictures now; they're made on your device\."/);
});

test("deck-wide settings read from the draft with defaults", () => {
	assert.deepEqual(storyboardSettingsFromArgs({}), {
		captionStyle: "karaoke",
		sceneTransition: "crossfade",
		language: "en-US",
		visualStyle: "",
		soundtrackUrl: "",
		musicBed: "auto",
	});
	const set = storyboardSettingsFromArgs({ captionStyle: "word-highlight", sceneTransition: "cut", language: "es", visualStyle: "watercolor", soundtrackUrl: "https://x/y.mp3", musicBed: "none" });
	assert.equal(set.captionStyle, "word-highlight");
	assert.equal(set.sceneTransition, "cut");
	assert.equal(set.language, "es");
	assert.equal(set.musicBed, "none");
});

test("the deck trims to its target and ends on a CTA", () => {
	const narration = { mode: "explain" as const, karaoke: true };
	const { slides } = parseSlidePlan([
		{ format: "title", title: "Taxes", lines: ["Three rules"], spoken: "Here are three rules for taxes this year. The first one matters most. Do not skip it." },
		{ format: "bullets", title: "Keep receipts", lines: ["Every one"], spoken: "Keep every receipt, even the small ones. They add up by April. Put them in one folder each month." },
		{ format: "bullets", title: "File early", lines: ["March"], spoken: "File in March. Refunds come faster and mistakes are cheaper to fix." },
	]);
	const before = slides.reduce((sum, s) => sum + slideSeconds(s, narration), 0);
	const trimmed = trimDeckToTarget(slides, narration, Math.round(before * 0.7));
	assert.ok(trimmed.changed);
	assert.ok(trimmed.removedSeconds > 0);
	assert.equal(trimmed.slides.length, slides.length);
	const withCta = ensureCtaSlide(slides, "Follow for more");
	assert.equal(withCta[withCta.length - 1].format, "cta");
	assert.equal(ensureCtaSlide(withCta).length, withCta.length);
});

test("a closing slide that asks for a trial becomes the CTA, and an added CTA has words", () => {
	const { slides } = parseSlidePlan([
		{ format: "title", title: "Action Editor", lines: ["Stop guessing"], spoken: "Stop guessing which content wins." },
		{ format: "stat", title: "3x Organic Growth", lines: ["Triple your reach"], stat: "3x", spoken: "Triple your organic reach." },
		{
			format: "bullets",
			title: "Launch Your Free Trial Today",
			lines: ["Start your free trial now.", "Watch your metrics climb."],
			spoken: "Stop waiting. Sign up for your free trial today.",
		},
	]);
	const closed = ensureCtaSlide(slides);
	assert.equal(closed.length, 3);
	assert.equal(closed[2].format, "cta");
	assert.equal(closed[2].title, "Launch Your Free Trial Today");
	const noAsk = ensureCtaSlide(slides.slice(0, 2));
	assert.equal(noAsk.length, 3);
	assert.equal(noAsk[2].format, "cta");
	assert.ok(noAsk[2].title && noAsk[2].lines.length && noAsk[2].spoken, "the added CTA is not blank");
});

test("the copy is written for the platforms in play before anything is approved", async () => {
	const { copyPlatforms, describePublishCard, DEFAULT_COPY_PLATFORMS } = await import("../lib/ai-director/publish-flow");
	assert.deepEqual(copyPlatforms({ accounts: [] }), DEFAULT_COPY_PLATFORMS);
	assert.deepEqual(
		copyPlatforms({ accounts: [{ id: "1", platform: "tiktok", name: "t", selected: false }, { id: "2", platform: "x", name: "x", selected: false }] }),
		["tiktok", "x"],
	);
	assert.deepEqual(
		copyPlatforms({ accounts: [{ id: "1", platform: "tiktok", name: "t", selected: true }, { id: "2", platform: "x", name: "x", selected: false }] }),
		["tiktok"],
	);
	const card = {
		queueItemId: "q",
		pipelineId: null,
		qcPassed: true,
		accounts: [],
		copy: [{ platform: "youtube", title: "T", description: "D", tags: [], callToAction: "" }],
		schedule: { mode: "review" as const },
		status: "review" as const,
		notes: [],
		videos: [{ url: "https://cdn.example/a.mp4" }],
	};
	const said = describePublishCard(card);
	assert.match(said, /Watch it on the card/);
	assert.match(said, /title, description and hashtags are written for youtube/);
	assert.match(said, /connect one under Social/);
});
