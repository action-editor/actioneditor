/**
 * Music and sound effects by plain words, for the open video of a signed-in person. A small model wrote an `add`
 * without the id nobody can know, and the person was asked for "a file path or ID" (Qwen 3.5 4B, 2026-12-31).
 *
 *   pnpm exec tsx --test test/director-add-sound.test.ts
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { asksForASound, EFFECTS, KINDS, soundAsMeant, wantsMusic } from "../lib/ai-director/add-sound";
import { isAllOfIt } from "../lib/ai-director/all-of-it";
import { onlyAnswer, plainForm, type TimelineClip, toolByWords } from "../lib/ai-director/plain-steps";
import { clipsOfSound } from "../lib/ai-director/sound-words";
import { SoundLibraryEngine } from "../packages/actioneditor-core/src/audio/sound-library-engine";
import { soundAsSaid } from "../packages/actioneditor-editor/services/mcp-editor-ops/sound-choice";

const film = [0, 6, 12].map((start, i): TimelineClip => ({ id: `v${i + 1}`, kind: "media", on: "video", track: "main", start, duration: 6 }));
const song: TimelineClip = { id: "song", kind: "media", on: "audio", name: "Let's Go.wav", track: "music", start: 2, duration: 14 };
const title: TimelineClip = { id: "t1", kind: "text", on: "text", text: "Sale", track: "titles", start: 0, duration: 4 };
type When = Array<{ start: number; end: number }> | "unclear" | null;
const form = (request: string, clips = [...film, title], when: When = null) => plainForm("editor_add_sound", request, clips, 18, null, when);
/** What the answer comes to. `sounds`: how loud each clip is. */
const steps = async (request: string, answer: Record<string, unknown>, { clips = [...film, title], sounds = {} as Record<string, number>, photos = false, when = null as When } = {}) =>
	(await form(request, clips, when)?.steps(answer, async (id) => ({ mediaType: photos ? "image" : id === "song" ? "audio" : "video", volume: sounds[id] ?? 1 })))?.map(({ args }) => args);

test("every kind and every effect it offers is in the library, and as long as it says", () => {
	const library = new SoundLibraryEngine();
	for (const kind of KINDS) assert.ok(soundAsSaid(library.search({ category: "music" }), [kind]), kind);
	for (const [name, long] of Object.entries(EFFECTS)) assert.equal(soundAsSaid(library.search({}), [name])?.duration, long, name);
});

test("music goes under all of the video, quietly where its clips are heard", async () => {
	for (const request of ["Add some background music", "add upbeat music", "Pon música alegre de fondo", "Ajoute de la musique", "Aggiungi una musica allegra", "Coloque uma música animada", "बैकग्राउंड म्यूजिक डालो", "BGMを追加して", "加点背景音乐"]) {
		assert.deepEqual(form(request)?.schema, { type: "object", properties: { music: { type: "string", enum: KINDS } }, required: ["music"], additionalProperties: false }, request);
		assert.deepEqual(await steps(request, { music: "upbeat" }), [{ op: "add", category: "music", search: "upbeat", start: 0, duration: 18, volume: 0.3 }], request);
	}
	assert.equal((await steps("Add upbeat music", { music: "upbeat" }, { photos: true }))?.[0].volume, 0.8, "nothing else is heard");
	assert.equal((await steps("Add upbeat music", { music: "upbeat" }, { sounds: { v1: 0, v2: 0, v3: 0 } }))?.[0].volume, 0.8, "they are muted");
	assert.equal((await steps("Add quiet music", { music: "calm" }, { photos: true }))?.[0].volume, 0.3);
});

test("a part of the video that the words tell is not asked for, and stretches that touch are one", async () => {
	const lastTwo: When = [{ start: 6, end: 12 }, { start: 12, end: 18 }];
	assert.equal(/until/.test(form("Add music for the last two clips", undefined, lastTwo)?.lines ?? ""), false);
	assert.deepEqual((await steps("Add music for the last two clips", { music: "calm" }, { when: lastTwo }))?.map(({ start, duration }) => [start, duration]), [[6, 12]]);
	assert.deepEqual((await steps("Add music to the first and the last clip", { music: "calm" }, { when: [{ start: 12, end: 18 }, { start: 0, end: 6 }] }))?.map(({ start, duration }) => [start, duration]), [[0, 6], [12, 6]]);
	// "To the end of the second clip" was given the end of the video.
	assert.match(form("Add music from the beginning to the end of the second clip", undefined, "unclear")?.lines ?? "", /clip 1 starts at 0 and ends at 6, clip 2 starts at 6 and ends at 12, clip 3/);
});

test("how loud and how it fades are not dropped", async () => {
	const [quarter] = (await steps("Add calm music at 25% volume", { music: "calm" })) ?? [];
	assert.equal(quarter.volume, 0.25);
	assert.equal((await steps("Add loud upbeat music", { music: "upbeat" }))?.[0].volume, 0.8);
	assert.equal((await steps("Add music for the last 20% of the video", { music: "calm" }, { when: [{ start: 14.4, end: 18 }] }))?.[0].volume, 0.3, "that is when, and not how loud");
	for (const request of ["Add background music that fades out at the end", "Pon música que se desvanezca al final", "Ajoute une musique avec un fondu à la fin", "最後にフェードアウトするBGMを追加して", "加一段最后淡出的背景音乐"]) {
		assert.deepEqual(Object.keys(form(request)?.schema.properties as object), ["music", "in", "out"], request);
		assert.deepEqual(await steps(request, { music: "calm", in: 0, out: 2 }), [{ op: "add", category: "music", search: "calm", start: 0, duration: 18, volume: 0.3, fadeOut: 2 }], request);
	}
	assert.equal("in" in (form("Add background music")?.schema.properties as object), false);
});

test("nothing is left after a sound that was asked for alone", () => {
	const added = (category?: string) => [{ tool: "editor_add_sound", args: { op: "add", category } }];
	for (const request of ["put a whoosh between the clips", "Add a whoosh at every cut", "Add a ding when the second title appears"]) assert.ok(isAllOfIt(request, added(), { words: [...film, title] }), request);
	for (const request of ["Add upbeat music", "Add music on the last clip", "Add background music that fades out at the end"]) assert.ok(isAllOfIt(request, added("music"), { words: [...film, title] }), request);
	for (const request of ["Add music that gets quieter when someone talks", "Add music with some echo", "Add upbeat music and make the title red"]) assert.equal(isAllOfIt(request, added("music"), { words: [...film, title] }), false, request);
});

test("music for a part of the video, and what cannot be", async () => {
	const asked = form("Add dramatic music to the last clip");
	assert.match(asked?.lines ?? "", /"from":0,"until":18/);
	assert.deepEqual(await steps("Add dramatic music to the last clip", { music: "dramatic", from: 12, until: 18 }), [{ op: "add", category: "music", search: "dramatic", start: 12, duration: 6, volume: 0.3 }]);
	assert.equal((await steps("Add music from the second clip on", { music: "calm", from: 6, until: 99 }))?.[0].duration, 12, "to the end of the video, and no further");
	assert.match(asked?.cannotBe?.({ from: 12, until: 12 }) ?? "", /"until" comes after "from"/);
	assert.match(form("Add a click at 20 seconds")?.cannotBe?.({ effect: "click", at: [20] }) ?? "", /the video ends at 18 s/);
});

test("other music takes the place of the music that is there, as long and as loud, and goes in first", async () => {
	const clips = [...film, song];
	for (const request of ["Replace the music with something calmer", "Cambia la música por algo más tranquilo", "Remplace la musique par quelque chose de calme", "BGMを落ち着いた曲に変えて", "把背景音乐换成轻松的"])
		assert.deepEqual(await steps(request, { music: "calm" }, { clips, sounds: { song: 0.5 } }), [{ op: "add", category: "music", search: "calm", start: 2, duration: 14, volume: 0.5 }, { op: "delete", clipIds: ["song"] }], request);
	for (const more of ["Add some music after the first clip", "Add another song after the first clip"]) assert.equal((await steps(more, { music: "calm", from: 6, until: 18 }, { clips }))?.length, 1, `nothing goes: ${more}`);
	assert.equal(form("Replace the music on the last clip with something calmer", clips)?.asksBack?.({ music: "calm" }), "director.failed", "all of it would go");
});

test("an effect, and other music, are known by their words: one was taken for a transition, the other for its volume", () => {
	for (const request of [
		"put a whoosh between the clips", "Add a whoosh sound at 6 seconds", "Replace the music with something calmer", "change the background music", "use a different song", "swap out the music for jazz", "Cambia la música por algo más tranquilo", "Pon otra música",
		"Remplace la musique par quelque chose de calme", "Ajoute un effet sonore au début", "Metti un'altra musica", "Troque a música por algo mais animado", "म्यूजिक को कुछ शांत से बदलो", "यहाँ साउंड इफेक्ट डालो", "BGMを落ち着いた曲に変えて", "効果音を入れて", "把背景音乐换成轻松的", "在开头加一个音效",
	]) assert.equal(toolByWords(request, 18, [...film, song, title]), "editor_add_sound", request);
	for (const request of [
		"Change the music volume to 50%", "Change the music to start at 5 seconds", "Switch the music off", "Replace the music with silence", "Replace the music with my song", "Remove the whoosh", "Put the whoosh at 6 seconds", "Add a whoosh transition", "Change the title to Music night",
		"Cambia el volumen de la música", "Baisse la musique", "音楽の音量を変えて", "把音乐的音量改成50%", "Fade the music out", "Swap the first two clips", "Add music to my video",
	]) assert.equal(asksForASound(request), false, request);
});

test("an effect at each second, at every cut, and never past the end of the video", async () => {
	assert.deepEqual(await steps("Add a whoosh sound at 6 seconds", { effect: "whoosh", at: [6] }), [{ op: "add", search: "whoosh", start: 6 }]);
	assert.deepEqual(await steps("Put a ding at 2 and at 9 seconds", { effect: "ding", at: [2, 9] }), [{ op: "add", search: "ding", start: [2, 9] }]);
	const everyCut = "Put a whoosh between the clips";
	assert.equal(/"at"/.test(form(everyCut)?.lines ?? ""), false);
	assert.deepEqual(await steps(everyCut, { effect: "whoosh" }), [{ op: "add", search: "whoosh", start: [5.75, 11.75] }], "loudest on the cut");
	assert.deepEqual(await steps("Add an epic hit at the end", { effect: "epic hit", at: [18] }), [{ op: "add", search: "epic hit", start: 14 }]);
});

test("a sound that is longer than the video ends with it, and room tone lies under all of it", async () => {
	assert.deepEqual(await steps("Add room tone", { effect: "room tone", at: [0] }), [{ op: "add", search: "room tone", start: 0, duration: 18 }]);
	assert.deepEqual(await steps("Add room tone from second 5", { effect: "room tone", at: [5] }), [{ op: "add", search: "room tone", start: 5, duration: 13 }]);
	assert.deepEqual(await steps("Add an epic hit sound effect at 16 seconds", { effect: "epic hit", at: [16] }), [{ op: "add", search: "epic hit", start: 14 }]);
});

test("a sound the library does not have is told, and no other one is put there", async () => {
	const asked = form("Add a train sound at the end");
	assert.equal(asked?.asksBack?.({ effect: "none of these", at: [17] }), "director.noSuchSound");
	assert.equal(asked?.asksBack?.({ effect: "whoosh", at: [17] }), undefined);
	// The model is not asked about these: it put a laser there for laughter, and moved the clip for a drum roll.
	for (const request of [
		"Add applause at the end", "add laughter at 4 seconds", "add a drum roll before the last clip", "add a cash register sound when the second title shows up", "Añade aplausos al final", "Ajoute des applaudissements à la fin", "Metti delle risate",
		"Coloque risadas no segundo 4", "अंत में तालियाँ जोड़ो", "最後に拍手を入れて", "在第4秒添加笑声",
	]) {
		const told = form(request);
		assert.ok(asksForASound(request), request);
		assert.deepEqual([onlyAnswer(told?.schema ?? {}, null), told?.asksBack?.({})], [{ effect: "none of these" }, "director.noSuchSound"], request);
	}
	assert.equal(form("Add a pop when the laughter starts")?.asksBack?.({ effect: "pop", at: [4] }), undefined, "that one is there");
	for (const request of ["add a laughing emoji at the end", "Add a title over the applause", "Añade un emoji de risas", "Make the applause louder", "Add a picture of a trumpet"]) assert.equal(asksForASound(request), false, request);
	const [step] = (await form("Add some sad piano music")?.steps({ music: "calm" }, async () => null)) ?? [];
	assert.match(step?.says ?? "", /is not in the library, this is the closest: say that/);
});

test("some music is music to add, and the music may be what is heard in the footage", () => {
	// The clips were to be played at 20%.
	for (const request of ["music at 20% volume please, something jazzy", "some chill music in the background", "Música alegre al 20%", "Musique douce en fond", "Musica allegra di sottofondo", "20%の音量でジャズっぽい音楽", "来点轻快的背景音乐"]) assert.equal(wantsMusic(request), true, request);
	for (const request of ["Turn the music down", "mute music", "Make music louder", "the music at 20%", "Baja la música", "Baisse la musique", "音楽を下げて", "把音乐调低", "no music", "Use my music at 20%", "Make it louder"]) assert.equal(wantsMusic(request), false, request);
});

test("a file of their own, or a voice, is not taken from the library", () => {
	for (const request of ["Add my own music", "Add my song", "Add song.mp3 as background music", "Use https://example.com/a.wav as the music", "Add a voiceover", "Pon mi canción", "我的音乐放进去"]) assert.equal(form(request), null, request);
	assert.ok(form("Add music to my video"), "the video is theirs, not the music");
});

test("a guest's list that says when and how loud is the sound itself, and a question stays a list", () => {
	const written = { op: "list", category: "music", subcategory: "upbeat", mood: "energetic", start: 0, duration: 24, volume: 0.3, fadeIn: 2 };
	for (const request of ["Add some upbeat background music", "Can you add some calm music please?", "I want some calm music", "Some jazzy music please", "Put a whoosh at the start", "Ponle música alegre de fondo", "पीछे कोई अच्छा संगीत जोड़ो", "明るいBGMを追加して", "加一段欢快的背景音乐"]) {
		assert.deepEqual(soundAsMeant(written, request), { ...written, op: "add" }, request);
	}
	for (const request of ["What music do you have?", "Which songs are upbeat?", "List the sounds", "¿Qué música tienes?", "どんな曲がありますか?", "有什么音乐?", "Find a calm song"]) {
		assert.equal(soundAsMeant(written, request), written, request);
	}
	const look = { op: "list", category: "music", mood: "energetic", minBpm: 120, limit: 5 };
	assert.equal(soundAsMeant(look, "Add some upbeat background music"), look, "a look before the choice");
	const add = { op: "add", soundId: "music-pop-upbeat-02", start: 0 };
	assert.equal(soundAsMeant(add, "Add some upbeat background music"), add);
});

test("a sound effect from the library is not the music", () => {
	const heard = ["Let's Go.wav", "Pop.wav", "Fast Whoosh.wav", "Alert Ding.wav"].map((name, i) => ({ id: String(i), kind: "media", on: "audio", name }));
	assert.deepEqual(clipsOfSound("music", heard), ["0"]);
	assert.deepEqual(clipsOfSound("music", [{ id: "a", kind: "media", on: "audio", name: "Pop Rhythm.wav" }]), ["a"]);
});
