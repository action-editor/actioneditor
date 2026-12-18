/**
 * Saved Director conversations (lib/ai-director/hub-chats.ts): what of a chat
 * is kept, when it is worth keeping, its name in the list, and the chats
 * route keeping them out of the pipeline and storyboard lists.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import {
	DIRECTOR_CHAT_KIND,
	DIRECTOR_CHAT_MAX_MESSAGES,
	directorChatMessages,
	directorChatTitle,
	hasUserTurn,
	readDirectorChatMessages,
	readDirectorChatState,
} from "../lib/ai-director/hub-chats";

test("only the words and playable videos of finished bubbles are kept", () => {
	const kept = directorChatMessages([
		{ id: "g", role: "assistant", text: "Hi! What shall we make?", modelText: "Hi! What shall we make?" },
		{ id: "u", role: "user", text: "Make a 30 second slideshow" },
		{ id: "p", role: "assistant", text: "Working on it…", pending: true },
		{ id: "e", role: "assistant", text: "   " },
		{
			id: "v",
			role: "assistant",
			text: "Done.",
			videos: [
				{ url: "https://cdn.example.com/a.mp4", title: "A", ratioId: "9:16" },
				{ url: "blob:https://actioneditor.com/123" },
				{ url: "local://abc" },
			],
		},
	]);
	assert.deepEqual(
		kept.map((m) => m.id),
		["g", "u", "v"],
	);
	assert.deepEqual(kept[2]?.videos, [
		{ url: "https://cdn.example.com/a.mp4", title: "A", ratioId: "9:16" },
		{ url: "local://abc" },
	]);
	// Live controls never reach the stored bubble.
	const withCard = directorChatMessages([
		{ id: "c", role: "assistant", text: "Here is the plan", storyboard: { title: "x" }, options: [{ label: "a" }] } as never,
	]);
	assert.deepEqual(Object.keys(withCard[0] ?? {}).sort(), ["id", "role", "text"]);
});

test("a chat is kept once the person has said something, and only the newest turns", () => {
	assert.equal(hasUserTurn(directorChatMessages([{ id: "g", role: "assistant", text: "Hello" }])), false);
	assert.equal(hasUserTurn(directorChatMessages([{ id: "u", role: "user", text: "hi" }])), true);
	const many = Array.from({ length: DIRECTOR_CHAT_MAX_MESSAGES + 5 }, (_, i) => ({
		id: String(i),
		role: "user" as const,
		text: `m${i}`,
	}));
	const kept = directorChatMessages(many);
	assert.equal(kept.length, DIRECTOR_CHAT_MAX_MESSAGES);
	assert.equal(kept[0]?.id, "5");
});

test("the title is the first thing the person said, short, and never a storyboard draft's name", () => {
	const msgs = (text: string) => directorChatMessages([{ id: "u", role: "user", text }]);
	assert.equal(directorChatTitle(msgs("  Make a\n video   about bikes ")), "Make a video about bikes");
	assert.equal(directorChatTitle([]), "Director chat");
	const long = directorChatTitle(msgs("x".repeat(200)));
	assert.equal(long.length, 80);
	assert.ok(long.endsWith("…"));
	assert.ok(!directorChatTitle(msgs("Storyboard: bikes")).startsWith("Storyboard: "));
});

test("stored rows read back, and other chats are not Director chats", () => {
	const stored = directorChatMessages([
		{ id: "u", role: "user", text: "hi" },
		{ id: "a", role: "assistant", text: "Hello", modelText: "Hello" },
	]);
	assert.deepEqual(readDirectorChatMessages(JSON.parse(JSON.stringify(stored))), stored);
	assert.deepEqual(readDirectorChatMessages("nope"), []);
	assert.deepEqual(readDirectorChatMessages([null, { role: "user" }, { id: "u", role: "user", text: "ok" }]), [
		{ id: "u", role: "user", text: "ok" },
	]);
	assert.equal(readDirectorChatState({ storyboard: {} }), null);
	assert.deepEqual(readDirectorChatState({ kind: DIRECTOR_CHAT_KIND, transcript: "task", pipelineId: "p1" }), {
		kind: DIRECTOR_CHAT_KIND,
		transcript: "task",
		pipelineId: "p1",
		pipelineName: null,
	});
});

test("the chats route lists Director chats on their own and leaves them out of the other lists", () => {
	const route = readFileSync(path.join(import.meta.dirname, "../app/api/ai-director-chats/route.ts"), "utf8");
	assert.match(route, /searchParams\.get\("kind"\) === DIRECTOR_CHAT_KIND/);
	assert.match(route, /\.eq\("session_state->>kind", DIRECTOR_CHAT_KIND\)/);
	assert.match(route, /row\.kind !== DIRECTOR_CHAT_KIND/);
});
