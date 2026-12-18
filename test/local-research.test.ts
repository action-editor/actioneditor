import assert from "node:assert/strict";
import { test } from "node:test";
import {
	accountListItemBodies,
	accountPersonBody,
	accountPersonExtraBodies,
	isLocalResearchId,
	newLocalList,
	newLocalPerson,
	pendingResearchCopies,
	withAccountAdded,
	withAccountRemoved,
	withItemRemoved,
	withPersonAdded,
	withProfileAdded,
	withVideoAdded,
} from "../lib/inspiration/local-research";

test("a person is made from a pasted profile, named after the handle, with the route's messages", () => {
	const made = newLocalPerson({ handleOrUrl: "https://www.tiktok.com/@chef.anna" }, 1);
	assert.ok(made.ok);
	if (!made.ok) return;
	assert.equal(made.row.name, "chef.anna");
	assert.ok(isLocalResearchId(made.row.id));
	assert.deepEqual(made.row.accounts[0].platform, { id: "tiktok", name: "TikTok", slug: "tiktok" });
	assert.equal(made.row.accounts[0].url, "https://www.tiktok.com/@chef.anna");
	const named = newLocalPerson({ name: "  Anna  " });
	assert.ok(named.ok && named.row.name === "Anna" && named.row.accounts.length === 0);
	assert.deepEqual(newLocalPerson({}), { ok: false, error: "name or handleOrUrl is required" });
	const bad = newLocalPerson({ handleOrUrl: "@" });
	assert.equal(bad.ok, false);
});

test("profiles on a person: the same one twice is kept once, and one can be removed", () => {
	const made = newLocalPerson({ name: "Anna", handleOrUrl: "x.com/anna" });
	assert.ok(made.ok);
	if (!made.ok) return;
	const again = withAccountAdded(made.row, "https://x.com/ANNA");
	assert.ok(again.ok && again.row.accounts.length === 1);
	const more = withAccountAdded(made.row, "instagram.com/anna.cooks");
	assert.ok(more.ok && more.row.accounts.length === 2);
	if (!more.ok) return;
	const less = withAccountRemoved(more.row, more.row.accounts[0].id);
	assert.deepEqual(
		less.accounts.map((a) => a.platform?.slug),
		["instagram"],
	);
});

test("lists keep a video once per link and a profile once per platform and handle", () => {
	let list = newLocalList("  ");
	assert.equal(list.name, "Saved");
	const v1 = withVideoAdded(list, "https://youtu.be/dQw4w9WgXcQ");
	assert.ok(v1.ok);
	if (!v1.ok) return;
	const v2 = withVideoAdded(v1.row, "https://www.youtube.com/watch?v=dQw4w9WgXcQ");
	assert.ok(v2.ok && v2.row.items.length === 1);
	if (!v2.ok) return;
	assert.equal(v2.row.items[0].id, v1.row.items[0].id);
	const notEmbeddable = withVideoAdded(v2.row, "https://example.com/video.mp4");
	assert.equal(notEmbeddable.ok, false);
	const p = withProfileAdded(v2.row, "@somebody");
	assert.ok(p.ok && p.row.items.length === 2);
	if (!p.ok) return;
	list = withItemRemoved(p.row, p.row.items[0].id);
	assert.deepEqual(
		list.items.map((i) => i.kind),
		["account"],
	);
});

test("a followed person goes into a list as their profiles, grouped by their id", () => {
	const person = newLocalPerson({ name: "Anna", handleOrUrl: "x.com/anna" });
	assert.ok(person.ok);
	if (!person.ok) return;
	const withIg = withAccountAdded(person.row, "instagram.com/anna.cooks");
	assert.ok(withIg.ok);
	if (!withIg.ok) return;
	const added = withPersonAdded(newLocalList("Mine"), withIg.row);
	assert.ok(added.ok);
	if (!added.ok) return;
	assert.equal(added.row.items.length, 2);
	assert.ok(added.row.items.every((i) => i.following_id === withIg.row.id && i.notes === "Anna"));
	const nobody = newLocalPerson({ name: "No profiles" });
	assert.ok(nobody.ok);
	if (!nobody.ok) return;
	assert.deepEqual(withPersonAdded(newLocalList("x"), nobody.row), {
		ok: false,
		error: "That person has no social accounts to add.",
	});
});

test("copying to an account: what is pending, and the bodies the routes take", () => {
	const anna = newLocalPerson({ name: "Anna", handleOrUrl: "x.com/anna" });
	assert.ok(anna.ok);
	if (!anna.ok) return;
	const both = withAccountAdded(anna.row, "instagram.com/anna.cooks");
	assert.ok(both.ok);
	if (!both.ok) return;
	assert.deepEqual(accountPersonBody(both.row), { name: "Anna", handleOrUrl: "https://x.com/anna" });
	assert.deepEqual(accountPersonExtraBodies(both.row), [{ handleOrUrl: "https://www.instagram.com/anna.cooks" }]);

	const copied = { ...both.row, savedToAccountId: "acc-1" };
	const empty = newLocalList("Empty");
	const v = withVideoAdded(newLocalList("Ideas"), "https://youtu.be/dQw4w9WgXcQ");
	assert.ok(v.ok);
	if (!v.ok) return;
	const full = withPersonAdded(v.row, both.row);
	assert.ok(full.ok);
	if (!full.ok) return;
	const pending = pendingResearchCopies([copied, both.row], [empty, full.row]);
	assert.equal(pending.following.length, 1);
	assert.deepEqual(
		pending.lists.map((l) => l.name),
		["Ideas"],
	);

	// The person reached the account: saved as that person.
	const asPerson = accountListItemBodies(full.row, (id) => (id === both.row.id ? "acc-1" : null));
	assert.deepEqual(asPerson[0], { kind: "video", url: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" });
	assert.equal(asPerson.length, 2);
	assert.equal(asPerson[1].kind, "following");
	assert.equal(asPerson[1].followingId, "acc-1");
	assert.equal(asPerson[1].displayName, "Anna");
	// It did not: their profiles are saved as plain profiles under their name.
	const asProfiles = accountListItemBodies(full.row, () => null);
	assert.deepEqual(asProfiles.slice(1), [
		{ kind: "account", handleOrUrl: "https://x.com/anna", notes: "Anna" },
		{ kind: "account", handleOrUrl: "https://www.instagram.com/anna.cooks", notes: "Anna" },
	]);
});
