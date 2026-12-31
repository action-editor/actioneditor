import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { isTeamPlan, getPlanTier } from "../lib/plan/tiers";
import {
	planTeamSeatByEmail,
	TEAM_SEAT_DAILY_CAP_REACHED,
	teamInviteBlockedReason,
	teamMemberForList,
	teamSeatDailyCap,
} from "../lib/team/seat-cap";
import {
	buildTeamSeatEmail,
	sendTeamSeatEmail,
	teamSeatSignInUrl,
	teamSeatEmailOn,
} from "../lib/team/seat-notice";

import { createHmac } from "node:crypto";
import {
	deliveryReportFromResendEvent,
	RESEND_WEBHOOK_TOLERANCE_MS,
	verifyResendWebhook,
} from "../integrations/resend/webhook";
import { teamSeatBounceFromReport, teamSeatProblemOpensSeat } from "../lib/team/seat-bounce";
import { withAskedOrigin } from "../lib/site/app-origin";
import { SITE_SETTING_DEFAULTS, setSiteSettingsSnapshot } from "../lib/site/settings";

/** A Resend event, as the webhook sees it: Resend's report, then the core's reading of it. */
const teamSeatBounceFromEvent = (event: unknown) => teamSeatBounceFromReport(deliveryReportFromResendEvent(event));

const src = (path: string) => readFileSync(path, "utf8");

test("Team monthly and lifetime are invite-capable; Individual is not", () => {
	assert.equal(isTeamPlan(getPlanTier("prod_lrJQLyejTjhLl")), true);
	assert.equal(isTeamPlan(getPlanTier("prod_jEDYZSFVJBTEF")), true);
	assert.equal(isTeamPlan(getPlanTier("prod_fSBL3XgI2Ha3w")), false);
	assert.equal(isTeamPlan(getPlanTier("prod_jDQEC2Fj72QSb")), false);
});

test("seat cap includes the owner and pending invites", () => {
	assert.equal(teamInviteBlockedReason(5, 0, 5), "All 5 seats are filled.");
	assert.equal(teamInviteBlockedReason(3, 2, 5), "Pending invites already fill the remaining seats.");
	assert.equal(teamInviteBlockedReason(1, 0, 5), null);
	assert.equal(teamInviteBlockedReason(4, 0, 5), null);
});

// ── A seat given by typing an address ───────────────────────────────────────

const seatFor = (over: Partial<Parameters<typeof planTeamSeatByEmail>[0]> = {}) =>
	planTeamSeatByEmail({
		userId: null,
		ownerUserId: "owner",
		teamId: "team",
		memberOfTeamId: null,
		usedSeats: 1,
		pendingInvites: 0,
		maxSeats: 5,
		seatsGivenToday: 0,
		...over,
	});

test("an address typed by the owner gets a seat at once, account or not", () => {
	assert.deepEqual(seatFor(), { do: "add" }, "no account yet: one is made");
	assert.deepEqual(seatFor({ userId: "u1" }), { do: "add" }, "an account on no team");
	assert.deepEqual(seatFor({ userId: "u1", usedSeats: 4 }), { do: "add" }, "the last seat");
});

test("nothing is taken from anyone: a seat here is kept, a seat elsewhere is left", () => {
	assert.deepEqual(seatFor({ userId: "owner", memberOfTeamId: "team" }), { do: "nothing", why: "is_owner" });
	assert.deepEqual(seatFor({ userId: "u1", memberOfTeamId: "team" }), { do: "nothing", why: "already_on_team" });
	// A full team still answers "already here" for the people on it.
	assert.deepEqual(seatFor({ userId: "u1", memberOfTeamId: "team", usedSeats: 5 }), {
		do: "nothing",
		why: "already_on_team",
	});
	const elsewhere = seatFor({ userId: "u1", memberOfTeamId: "another" });
	assert.equal(elsewhere.do, "refuse");
	assert.equal(elsewhere.do === "refuse" && elsewhere.status, 409);
});

test("a seat by address counts against the plan's seats like an invite link does", () => {
	assert.deepEqual(seatFor({ usedSeats: 5 }), { do: "refuse", status: 403, error: "All 5 seats are filled." });
	assert.deepEqual(seatFor({ usedSeats: 3, pendingInvites: 2 }), {
		do: "refuse",
		status: 403,
		error: "Pending invites already fill the remaining seats.",
	});
	assert.deepEqual(seatFor({ usedSeats: 10, maxSeats: 10 }), {
		do: "refuse",
		status: 403,
		error: "All 10 seats are filled.",
	});
	assert.deepEqual(seatFor({ usedSeats: 9, maxSeats: 10 }), { do: "add" });
});

test("a team hands out only so many seats in a day, so removing and adding is not endless", () => {
	assert.equal(teamSeatDailyCap(5), 15);
	assert.equal(teamSeatDailyCap(10), 30);
	assert.equal(teamSeatDailyCap(2), 10, "never so low that a small team cannot fix a typo");
	assert.deepEqual(seatFor({ seatsGivenToday: 14 }), { do: "add" });
	assert.deepEqual(seatFor({ seatsGivenToday: 15 }), {
		do: "refuse",
		status: 429,
		error: TEAM_SEAT_DAILY_CAP_REACHED,
	});
	assert.deepEqual(seatFor({ seatsGivenToday: 29, maxSeats: 10 }), { do: "add" });
	assert.equal(seatFor({ seatsGivenToday: 30, maxSeats: 10 }).do, "refuse");
	// Someone already on the team is not a new seat, whatever the day's count.
	assert.equal(seatFor({ userId: "u1", memberOfTeamId: "team", seatsGivenToday: 99 }).do, "nothing");

	const seats = src("lib/team/seats.ts");
	// Counted from used invites, which stay when a seat is removed.
	assert.match(seats, /from\("team_invites"\)[\s\S]{0,160}\.gte\("used_at", sinceIso\)/);
	const give = src("lib/team/seat-email.ts");
	assert.ok(give.includes("countTeamSeatsGivenSince(supabase, opts.team.id, dayAgo)"));
	assert.ok(give.includes("await recordTeamSeatByAddress(supabase, {"));
	assert.ok(
		give.indexOf('from("team_members").insert(') < give.indexOf("await recordTeamSeatByAddress(supabase, {"),
		"recorded once the seat is given",
	);
});

test("two adds at the same moment cannot leave a team over its seats", () => {
	const give = src("lib/team/seat-email.ts");
	const insert = give.indexOf('from("team_members").insert(');
	const recount = give.indexOf("if (seatsNow + pendingNow > opts.team.max_seats)");
	assert.ok(insert > 0 && recount > insert, "counted again with the new seat in");
	assert.match(give.slice(recount, recount + 260), /from\("team_members"\)\.delete\(\)\.eq\("team_id", opts\.team\.id\)\.eq\("user_id", userId\)/);
	// An account is on one team at a time: losing that race is not an error.
	assert.ok(give.includes('error.code === "23505"'));
});

test("a seat added by address is listed by the address, not by the account's name", () => {
	const byAddress = { invited_by: "owner", role: "member", user: { id: "u1", name: "Olivia Hand", email: "o@example.com" } };
	const byLink = { invited_by: null, role: "member", user: { id: "u2", name: "Bo", email: "b@example.com" } };
	assert.deepEqual(teamMemberForList(byAddress).user, { id: "u1", name: null, email: "o@example.com" });
	assert.equal(teamMemberForList(byLink), byLink, "someone who accepted a link is shown as before");
	assert.equal(byAddress.user.name, "Olivia Hand", "the row itself is not changed");

	// A link's seat has no invited_by; an address's seat has the owner's id.
	assert.match(src("lib/team/seats.ts"), /role: team\.owner_user_id === opts\.userId \? "owner" : "member",\s+invited_by: null,/);
	assert.ok(src("lib/team/seat-email.ts").includes("invited_by: opts.actorUserId,"));
	const list = src("app/api/team/route.ts");
	assert.ok(list.includes("members: members.map(teamMemberForList)"));
	assert.ok(list.includes("seatEmails: teamSeatEmailOn()"));
});

test("only a team's owner adds a seat by address, signed in, and not without end", () => {
	const route = src("app/api/team/members/route.ts");
	const order = [
		"getCookieUserId()",
		"getTeamForOwner(supabase, actorId)",
		"guestCheckoutEmail(body.email)",
		// Counted per owner.
		"guestCheckoutRateLimited(`team-seat:",
		"addTeamSeatByEmail(supabase, {",
	];
	let at = -1;
	for (const step of order) {
		const next = route.indexOf(step);
		assert.ok(next > at, `${step} comes in order`);
		at = next;
	}
	assert.ok(route.includes('{ error: "Unauthorized" }, { status: 401 }'));
	assert.ok(route.includes("{ status: 403 }") && route.includes("{ status: 429 }"));
	// The owner learns the seat is given, never whether the address had an account.
	assert.ok(route.includes("{ ok: true, email: result.email, added: result.added, emailed }"));
	assert.ok(!route.includes("created"));
	// A seat that was there already is not emailed about again.
	assert.match(route, /const emailed = result\.added\s+\? await sendTeamSeatEmail\(/);

	const panel = src("components/team-seats-panel.tsx");
	assert.ok(panel.includes('fetch("/api/team/members", {'));
	assert.ok(panel.includes('fetch("/api/team/invites", {'), "the invite link is still there");
	assert.ok(panel.includes("t(seatAddedKey(added), { email: added.email })"));
	assert.ok(src("lib/i18n/messages/en/plans.json").includes("We did not email them, so let them know."));
	assert.ok(panel.includes("data.seatEmails"));
	// The form is offered only where the route answers, which is now everywhere.
	assert.ok(panel.includes("{data.seatByEmail ? ("));
	assert.ok(src("app/api/team/route.ts").includes("seatByEmail: true,"));
	assert.ok(!route.includes("whopOff"));
});

test("the seat email is Action Editor's, says who added them and how to leave", () => {
	// The sign-in link is on the site's own address.
	process.env.PUBLIC_APP_URL = "https://www.example.com";
	const mail = buildTeamSeatEmail({ to: "mate@example.com", ownerEmail: "owner@example.com" });
	delete process.env.PUBLIC_APP_URL;
	assert.equal(mail.subject, "owner@example.com added you to their Action Editor team");
	assert.ok(mail.text.startsWith("owner@example.com added you to their team on Action Editor"));
	assert.ok(mail.text.includes("sign in with this email address (mate@example.com)"));
	assert.ok(mail.text.includes("https://www.example.com/login?next=%2Fapp"));
	assert.ok(mail.text.includes("nothing to pay and nothing to accept"));
	assert.ok(mail.text.includes("leave it under Settings, then Plan"));
	assert.ok(mail.html.includes("Sign in to Action Editor"));
	assert.ok(mail.html.includes('href="https://www.example.com/login?next=%2Fapp"'));
	process.env.PUBLIC_APP_URL = "https://www.example.com";
	const signIn = new URL(teamSeatSignInUrl());
	delete process.env.PUBLIC_APP_URL;
	assert.equal(signIn.origin, "https://www.example.com");
	assert.equal(signIn.pathname, "/login");
	assert.equal(signIn.searchParams.get("next"), "/app");
	for (const part of [mail.subject, mail.text, mail.html]) {
		assert.ok(!/content\s*rewards/i.test(part), "worded for Action Editor only");
	}

	// An owner with no address to name.
	const anon = buildTeamSeatEmail({ to: "mate@example.com", ownerEmail: null });
	assert.equal(anon.subject, "You were added to a team on Action Editor");
	assert.ok(anon.text.startsWith("The owner of a team on Action Editor added you"));

	// An address is text, never markup.
	const odd = buildTeamSeatEmail({ to: "a<b>&\"c\"@example.com", ownerEmail: "<script>@example.com" });
	assert.ok(!odd.html.includes("<script>") && !odd.html.includes("<b>"));
	assert.ok(odd.html.includes("&lt;script&gt;@example.com") && odd.html.includes("a&lt;b&gt;&amp;&quot;c&quot;@example.com"));

	// A site with a name of its own (/admin → Site) writes that name.
	setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, name: "Brand <Videos>" });
	try {
		const own = buildTeamSeatEmail({ to: "mate@example.com", ownerEmail: "owner@example.com" });
		assert.equal(own.subject, "owner@example.com added you to their Brand <Videos> team");
		assert.ok(own.text.includes("their team on Brand <Videos>") && own.html.includes("Sign in to Brand &lt;Videos&gt;"));
		assert.doesNotMatch(own.html, /<Videos>/);
		assert.doesNotMatch(`${own.subject}${own.text}${own.html}`, /Action Editor/);
	} finally {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
	}
});

test("a seat's email is sent only where an address is surely the site's: never one that whoever adds the seat wrote into the request", async () => {
	const names = ["RESEND_API_KEY", "AUTH_EMAIL_FROM", "PUBLIC_APP_URL", "PUBLIC_SITE_URL"] as const;
	const before = names.map((name) => [name, process.env[name]] as const);
	const realFetch = globalThis.fetch;
	const sent: string[] = [];
	globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
		sent.push(String(init?.body));
		return new Response("{}", { status: 200 });
	}) as typeof fetch;
	const seat = { teamId: "team-1", userId: "user-9", to: "mate@example.com", ownerEmail: "owner@example.com" };
	const askedAt = (origin: string) => withAskedOrigin(origin, async () => ({ on: teamSeatEmailOn(), sent: await sendTeamSeatEmail(seat) }));
	try {
		Object.assign(process.env, { RESEND_API_KEY: "re_test", AUTH_EMAIL_FROM: "support@example.com" });
		delete process.env.PUBLIC_APP_URL;
		delete process.env.PUBLIC_SITE_URL;
		// The screens read the first to say what happens, so both say the same.
		assert.deepEqual(await askedAt("https://evil.example"), { on: false, sent: false });
		assert.equal(sent.length, 0);
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS, address: "https://video.example.com" });
		assert.deepEqual(await askedAt("https://evil.example"), { on: true, sent: true });
		assert.match(sent[0], /https:\/\/video\.example\.com\/login/);
		assert.doesNotMatch(sent[0], /evil/);
	} finally {
		setSiteSettingsSnapshot({ ...SITE_SETTING_DEFAULTS });
		globalThis.fetch = realFetch;
		for (const [name, value] of before) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

test("the seat email goes through Resend once per seat a day, and only when the sender is set", async () => {
	const env = { key: process.env.RESEND_API_KEY, from: process.env.AUTH_EMAIL_FROM, name: process.env.PUBLIC_APP_NAME, url: process.env.PUBLIC_APP_URL };
	process.env.PUBLIC_APP_URL = "https://www.example.com";
	const realFetch = globalThis.fetch;
	const calls: { url: string; init: RequestInit }[] = [];
	let answer: () => Response = () => new Response(JSON.stringify({ id: "mail_1" }), { status: 200 });
	globalThis.fetch = (async (url: unknown, init?: RequestInit) => {
		calls.push({ url: String(url), init: init ?? {} });
		return answer();
	}) as typeof fetch;
	const seat = { teamId: "team-1", userId: "user-9", to: " Mate@Example.com ", ownerEmail: "Owner@Example.com" };
	try {
		// Off without a key or without a sender: nothing is asked of Resend.
		delete process.env.RESEND_API_KEY;
		process.env.AUTH_EMAIL_FROM = "support@actioneditor.com";
		assert.equal(teamSeatEmailOn(), false);
		assert.equal(await sendTeamSeatEmail(seat), false);
		process.env.RESEND_API_KEY = "re_test";
		delete process.env.AUTH_EMAIL_FROM;
		assert.equal(teamSeatEmailOn(), false);
		process.env.AUTH_EMAIL_FROM = "not an address";
		assert.equal(teamSeatEmailOn(), false);
		assert.equal(await sendTeamSeatEmail(seat), false);
		assert.equal(calls.length, 0);

		process.env.AUTH_EMAIL_FROM = "support@actioneditor.com";
		delete process.env.PUBLIC_APP_NAME;
		assert.equal(teamSeatEmailOn(), true);
		assert.equal(await sendTeamSeatEmail(seat), true);
		assert.equal(calls.length, 1);
		assert.equal(calls[0].url, "https://api.resend.com/emails");
		assert.equal(calls[0].init.method, "POST");
		const headers = calls[0].init.headers as Record<string, string>;
		assert.equal(headers.Authorization, "Bearer re_test");
		// The seat is the key: Resend sends it once in 24 hours, however often it is asked.
		assert.equal(headers["Idempotency-Key"], "team-seat/team-1/user-9");
		const body = JSON.parse(String(calls[0].init.body));
		assert.equal(body.from, "Action Editor <support@actioneditor.com>");
		assert.deepEqual(body.to, ["mate@example.com"]);
		assert.equal(body.subject, "owner@example.com added you to their Action Editor team");
		assert.ok(typeof body.text === "string" && typeof body.html === "string");
		// The same seat asked for again is the same request, byte for byte.
		assert.equal(await sendTeamSeatEmail(seat), true);
		assert.equal(String(calls[1].init.body), String(calls[0].init.body));

		// The sender's name cannot break the From header.
		process.env.PUBLIC_APP_NAME = 'Acme, "Inc" <x>';
		await sendTeamSeatEmail(seat);
		assert.equal(JSON.parse(String(calls[2].init.body)).from, "Acme Inc x <support@actioneditor.com>");
		delete process.env.PUBLIC_APP_NAME;

		// 409 is Resend saying this seat's email is already out or on its way.
		answer = () => new Response("{}", { status: 409 });
		assert.equal(await sendTeamSeatEmail(seat), true);
		// Anything else is "not told", and never an exception: the seat stands either way.
		for (const status of [401, 403, 422, 429, 500]) {
			answer = () => new Response(JSON.stringify({ name: "x" }), { status });
			assert.equal(await sendTeamSeatEmail(seat), false, String(status));
		}
		answer = () => {
			throw new Error("network down");
		};
		assert.equal(await sendTeamSeatEmail(seat), false);
		// Not an address: nothing is sent.
		const before = calls.length;
		assert.equal(await sendTeamSeatEmail({ ...seat, to: "nope" }), false);
		assert.equal(calls.length, before);
	} finally {
		globalThis.fetch = realFetch;
		for (const [name, value] of [["RESEND_API_KEY", env.key], ["AUTH_EMAIL_FROM", env.from], ["PUBLIC_APP_NAME", env.name], ["PUBLIC_APP_URL", env.url]] as const) {
			if (value === undefined) delete process.env[name];
			else process.env[name] = value;
		}
	}
});

// ── A seat email that bounces opens the seat again ──────────────────────────

const TEAM = "11111111-1111-4111-8111-111111111111";
const SEAT = "22222222-2222-4222-8222-222222222222";

test("a Resend webhook is believed only when it is signed with our secret, recently", () => {
	const key = Buffer.from("resend-test-signing-key");
	const secret = `whsec_${key.toString("base64")}`;
	const payload = '{"type":"email.bounced"}';
	const now = Date.parse("2026-11-13T12:00:00Z");
	const timestamp = String(now / 1000);
	const sign = (body: string, id = "msg_1", ts = timestamp) =>
		`v1,${createHmac("sha256", key).update(`${id}.${ts}.${body}`).digest("base64")}`;
	const base = { payload, id: "msg_1", timestamp, signature: sign(payload), secret, now };

	assert.equal(verifyResendWebhook(base), true);
	// One of several signatures, as during a secret's rotation.
	assert.equal(verifyResendWebhook({ ...base, signature: `v1,AAAA ${sign(payload)}` }), true);
	// A body, id or time other than the signed one.
	assert.equal(verifyResendWebhook({ ...base, payload: `${payload} ` }), false);
	assert.equal(verifyResendWebhook({ ...base, id: "msg_2" }), false);
	assert.equal(verifyResendWebhook({ ...base, timestamp: String(now / 1000 + 1) }), false);
	// Another secret, or none: unset, everything is refused.
	assert.equal(verifyResendWebhook({ ...base, secret: `whsec_${Buffer.from("other").toString("base64")}` }), false);
	for (const secretless of [undefined, null, "", "whsec_"]) {
		assert.equal(verifyResendWebhook({ ...base, secret: secretless }), false);
	}
	// Missing or malformed headers.
	assert.equal(verifyResendWebhook({ ...base, signature: null }), false);
	assert.equal(verifyResendWebhook({ ...base, signature: "v2,abc" }), false);
	assert.equal(verifyResendWebhook({ ...base, id: undefined }), false);
	assert.equal(verifyResendWebhook({ ...base, timestamp: "soon" }), false);
	// A captured request cannot be replayed later.
	const old = String((now - RESEND_WEBHOOK_TOLERANCE_MS - 1000) / 1000);
	assert.equal(verifyResendWebhook({ ...base, timestamp: old, signature: sign(payload, "msg_1", old) }), false);
});

test("only a bounced seat email names a seat", () => {
	const event = (over: Record<string, unknown> = {}, tags: unknown = { kind: "team-seat", team: TEAM, seat: SEAT }) => ({
		type: "email.bounced",
		data: { to: ["Mate@Example.com"], tags, ...over },
	});
	assert.deepEqual(teamSeatBounceFromEvent(event()), {
		problem: "bounced",
		teamId: TEAM,
		userId: SEAT,
		email: "mate@example.com",
	});
	// Suppressed and complained open the seat like a bounce; a failed send may be our fault, so it does not.
	for (const [type, problem, opens] of [
		["email.bounced", "bounced", true],
		["email.suppressed", "suppressed", true],
		["email.complained", "complained", true],
		["email.failed", "failed", false],
	] as const) {
		assert.equal(teamSeatBounceFromEvent({ ...event(), type })?.problem, problem);
		assert.equal(teamSeatProblemOpensSeat(problem), opens, type);
	}
	// Delivered, opened, or only delayed: nothing to do.
	for (const type of ["email.delivered", "email.sent", "email.opened", "email.clicked", "email.delivery_delayed"]) {
		assert.equal(teamSeatBounceFromEvent({ ...event(), type }), null, type);
	}
	// A sign-in code or any other email that bounces is not a seat.
	assert.equal(teamSeatBounceFromEvent(event({}, { category: "confirm_email" })), null);
	assert.equal(teamSeatBounceFromEvent(event({}, null)), null);
	// Ids that are not ids never reach a query.
	assert.equal(teamSeatBounceFromEvent(event({}, { kind: "team-seat", team: "", seat: SEAT })), null);
	assert.equal(teamSeatBounceFromEvent(event({}, { kind: "team-seat", team: TEAM, seat: "1 or 1=1" })), null);
	for (const junk of [null, "x", 3, {}, { type: "email.bounced" }]) assert.equal(teamSeatBounceFromEvent(junk), null);

	// The seat email carries those tags.
	const notice = src("lib/team/seat-notice.ts");
	assert.ok(notice.includes('tags: { kind: "team-seat", team: opts.teamId, seat: opts.userId }'));
});

test("a bounce opens the seat of an account nobody has signed in to, and tells the owner", () => {
	const route = src("integrations/resend/routes/webhook.ts");
	assert.ok(route.indexOf("verifyResendWebhook({") < route.indexOf("JSON.parse(payload)"), "verified before it is read");
	assert.ok(route.includes("await request.text()"), "on the raw body");
	assert.ok(route.includes("secret: process.env.RESEND_WEBHOOK_SECRET"));
	assert.ok(route.includes("{ status: 401 }"));
	assert.ok(route.includes("handleEmailDeliveryReport(report)"));
	assert.ok(src("lib/email/delivery.ts").includes("applyTeamSeatBounce(getServiceSupabase(), bounce)"));

	const bounce = src("lib/team/seat-bounce.ts");
	// Someone who has signed in keeps the seat.
	assert.ok(bounce.indexOf("if (!account || account.auth_user_id) return \"seat_kept\";") < bounce.indexOf('.from("team_members")'));
	// Only a seat given by address, never the owner's.
	assert.match(bounce, /\.eq\("role", "member"\)\s+\.not\("invited_by", "is", null\)/);
	assert.ok(bounce.includes("syncUserEntitlementsById(supabase, bounce.userId)"));

	const list = src("app/api/team/route.ts");
	assert.match(list, /membership\.role === "owner"\s+\? listBouncedTeamSeats\(supabase, membership\.team\.id\)/);
	const panel = src("components/team-seats-panel.tsx");
	assert.ok(panel.includes('t("bouncedTitle")') && panel.includes('t("bouncedSeatOpened", { email: b.email })'));
	const seatsCopy = src("lib/i18n/messages/en/plans.json");
	assert.ok(seatsCopy.includes("Emails that did not arrive") && seatsCopy.includes("its seat is open again"));
	// A failed send never takes a seat back.
	assert.ok(bounce.indexOf('if (!teamSeatProblemOpensSeat(bounce.problem)) return "seat_kept";') < bounce.indexOf('.from("team_members")'));
});
