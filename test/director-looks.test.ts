/**
 * How a clip looks, by the words of an edit (lib/ai-director/edit-words.ts), and what that makes of the filters the clip
 * has (lib/ai-director/looks.ts). "Make it less bright" made it brighter, "a bit brighter" darker, and "take the blur
 * off" took the background away, or every other look with it (Qwen 3.5 4B and Qwen3 4B, 2026-12-31).
 *
 *   pnpm exec tsx test/director-looks.test.ts
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { worksOn } from "../lib/ai-director/clip-places";
import { asAnOrder } from "../lib/ai-director/complaints";
import { looksNamed, strengthsSaid, toolOfTheEdit, withoutTheEdit } from "../lib/ai-director/edit-words";
import { looksMeant } from "../lib/ai-director/look-direction";
import { type Filter, LOOK_NAMES, withLook } from "../lib/ai-director/looks";
import { offeredFor } from "../lib/ai-director/open-video-questions";
import { onlyAnswer, plainForm, toolByWords } from "../lib/ai-director/plain-steps";
import type { TimelineState } from "../lib/ai-director/timeline-since";

const CLIPS = [{ id: "video-1", kind: "media", start: 0, duration: 6 }, { id: "video-2", kind: "media", start: 6, duration: 6 }];
const one = (type: string, value: number, more: Record<string, unknown> = {}): Filter => ({ type, params: { [type === "blur" ? "radius" : /^(?:sharpen|vignette|grain)$/.test(type) ? "amount" : "value"]: value, ...more } });
const chain = (filters: readonly Filter[] | null) => filters?.map(({ type, params }) => `${type} ${Object.values(params)[0]}`).join(", ");

test("which look, and which way it goes, is said by the words", () => {
	for (const [look, strength, ...messages] of [
		["no blur", "normal",
			"Remove the blur from the last clip", "Take the blur off the last clip", "Get rid of the blur on the last clip", "Turn the blur off", "Can you take the blur off the last clip?", "Remove the blur effect from both clips", "No more blur on the last clip please",
			"Quita el desenfoque del último clip", "Enlève le flou du dernier clip", "Togli la sfocatura dall'ultima clip", "Remova o desfoque do último clipe", "आखिरी क्लिप से ब्लर हटाओ", "आखिरी क्लिप का ब्लर हटा दो",
			"最後のクリップのぼかしを消して", "最後のクリップのぼかしを外してください", "去掉最后一个片段的模糊效果", "把最后一个片段的模糊去掉"],
		["no black and white", "normal", "Take the black and white off the last clip", "Quítale el blanco y negro al último clip", "Enlève le noir et blanc du dernier clip", "Togli il bianco e nero", "Tire o preto e branco do último clipe", "ब्लैक एंड व्हाइट हटाओ", "白黒をやめて", "取消黑白"],
		["no dark edges", "normal", "Remove the vignette from the last clip"],
		["no film grain", "normal", "Get rid of the grain in the last clip", "Remove the film grain"],
		["no vintage", "normal", "Remove the vintage look from the last clip"],
		["less blur", "normal", "Reduce the blur on the last clip", "Make the last clip less blurry", "Turn the blur of the last clip down", "最後のクリップのぼかしを弱くして"],
		["darker", "normal", "Make the last clip less bright", "Turn the brightness of the last clip down", "Baisse la luminosité du dernier clip", "आखिरी क्लिप की चमक कम करो", "最後のクリップを暗くしてください"],
		["darker", "a little", "Bring the brightness down a little", "Haz el último clip un poco más oscuro", "最後のクリップを少し暗くして", "把最后一个片段再调暗一些"],
		["darker", "a lot", "Make the last clip really dark"],
		["brighter", "normal", "Make the last clip less dark", "Haz el último clip menos oscuro", "Rends le dernier clip moins sombre", "Rendi l'ultima clip meno scura", "Deixe o último clipe menos escuro", "आखिरी क्लिप को कम गहरा करो", "最後のクリップの明るさを上げて", "提高最后一个片段的亮度"],
		["brighter", "a little", "Turn the brightness of the last clip up a bit", "Rends le dernier clip un peu plus clair", "आखिरी क्लिप को थोड़ा और चमकदार करो", "把最后一个片段调亮一点"],
		["brighter", "a lot", "Make the last clip much brighter", "Haz el último clip mucho más claro"],
		["more contrast", "normal", "Add more contrast to the last clip", "Augmente le contraste"],
		["less contrast", "normal", "Lower the contrast of the last clip", "Baja el contraste del último clip", "最後のクリップのコントラストを下げて", "降低最后一个片段的对比度"],
		["stronger colours", "normal", "Make the last clip more saturated"],
		["weaker colours", "normal", "Make the last clip less saturated", "Desaturate the last clip"],
		["cooler", "normal", "Make the last clip less warm"],
		["dark edges", "normal", "Add a vignette to the last clip"],
	]) {
		for (const message of messages) {
			assert.equal(toolByWords(message, 12), "editor_set_effects", message);
			assert.deepEqual([looksNamed(message), strengthsSaid(message)], [[look], [strength]], message);
		}
	}
});

test("a clip that looks so, two looks at once, and what a look is not to be, are no such edits", () => {
	for (const message of ["Remove the dark clip", "Delete the blurry clip", "Delete the black and white one", "Remove the dark part", "Delete the black and white photo", "Lower the dark clip", "Borra el clip oscuro", "Supprime le clip flou", "धुंधला क्लिप हटाओ", "白黒のクリップを消して", "删除黑白片段", "删除最后一个模糊的片段", "Remove the blur and the grain from the last clip", "Make a dark video", "Don't remove the blur from the last clip", "Quita todo menos el desenfoque", "不要去掉模糊", "ब्लर मत हटाओ"]) {
		assert.deepEqual([toolByWords(message, 12) === "editor_set_effects", looksNamed(message)], [false, []], message);
	}
	const offered = (message: string) => (plainForm("editor_set_effects", message, CLIPS, 12)?.schema as { properties: { look: { enum: string[] } } }).properties.look.enum;
	for (const [message, ...not] of [
		["The last clip is too dark, can you fix that", "darker", "remove the background"], ["Es demasiado oscuro, arréglalo", "darker"], ["最後のクリップが暗すぎるから直して", "darker"], ["最后一个片段太暗了，改一下", "darker"],
		// Its background went with "take the blur off".
		["Take the blur and the grain off the last clip", "remove the background", "blur the background", "green screen"],
	]) for (const look of not) assert.ok(!offered(message).includes(look), `${message}: ${look}`);
	assert.ok(offered("Make the last clip darker but not too dark").includes("darker"));
	assert.ok(["remove the background", "the background as it was"].every((look) => offered("Take the blurred background off the last clip").includes(look)));
	assert.deepEqual(strengthsSaid("Make the last clip 20% darker"), ["a little", "normal", "a lot"]);
});

test("a look on a clip is that clip's, and what else lies on it is not", () => {
	const state = { duration: 18, tracks: [{ id: "t", type: "text", clips: [{ id: "text-1", kind: "text", start: 0, duration: 4, text: "Sale" }] }, { id: "v", type: "video", clips: [1, 2, 3].map((i) => ({ id: `video-${i}`, kind: "media", start: (i - 1) * 6, duration: 6 })) }] } as unknown as TimelineState;
	const meant = (message: string) => worksOn(message, state) ?? worksOn(withoutTheEdit(message) ?? "", state);
	for (const message of ["Reduce the blur on the last clip", "Take the black and white off the last clip", "Remove the black and white from the last clip", "Lower the contrast on the last clip", "Turn the volume on the last clip down", "Put a vignette on the last clip", "Enlève le noir et blanc du dernier clip", "Togli il bianco e nero dall'ultima clip", "Baja el volumen en el último clip", "Tire o preto e branco do último clipe"]) assert.deepEqual(meant(message), ["video-3"], message);
	for (const message of ["Make the logo on the last clip darker", "Blur the face on the last clip", "Lower the music on the last clip", "Make the text on the last clip darker"]) assert.equal(meant(message), null, message);
});

test("a look goes on from what the clip has", () => {
	const now = [one("blur", 10, { type: "gaussian" }), one("brightness", 20)];
	assert.equal(chain(withLook("brighter", 0, now)), "blur 10, brightness 30");
	assert.equal(chain(withLook("darker", 0, now)), "blur 10, brightness 10");
	assert.equal(chain(withLook("darker", 1, now)), "blur 10", "as it was recorded: no filter is left for it");
	assert.equal(chain(withLook("darker", 2, now)), "blur 10, brightness -20");
	assert.equal(chain(withLook("brighter", 1, [one("brightness", 95)])), "brightness 100");
	assert.equal(chain(withLook("brighter", 1, [{ ...one("brightness", 60), enabled: false }])), "brightness 20", "one that is switched off is not seen");
	assert.equal(chain(withLook("more contrast", 1, [one("contrast", 1.3)])), "contrast 1.69");
	assert.equal(chain(withLook("less contrast", 1, [])), "contrast 0.75");
	// Black and white has no colour to make stronger.
	assert.equal(chain(withLook("stronger colours", 1, [one("saturation", 0)])), "saturation 1.4");
	assert.equal(chain(withLook("weaker colours", 1, [one("saturation", 0)])), "saturation 0");
	// "Blur it a little" is how much, "a bit more" is from now.
	assert.equal(chain(withLook("blur", 0, now)), "brightness 20, blur 4");
	assert.deepEqual(withLook("blur", 0, now, true), [now[1], one("blur", 14, { type: "gaussian" })]);
});

test("less of a look, and none of it, leave the others alone", () => {
	const now = [one("blur", 10), one("brightness", 20), one("grain", 20, { size: 1 })];
	assert.equal(chain(withLook("less blur", 1, now)), "blur 5, brightness 20, grain 20");
	assert.equal(chain(withLook("less blur", 2, now)), "blur 3, brightness 20, grain 20");
	assert.equal(chain(withLook("less blur", 1, now.slice(1))), "brightness 20, grain 20, sharpen 60", "it was filmed so");
	assert.deepEqual(withLook("less film grain", 1, now)?.[2], one("grain", 10, { size: 1 }));
	assert.equal(chain(withLook("no blur", 1, now)), "brightness 20, grain 20");
	assert.equal(chain(withLook("no effects", 1, now)), "");
	assert.equal(chain(withLook("no vintage", 1, [...(withLook("vintage", 1, [one("blur", 4)]) ?? [])])), "blur 4");
	// Nothing to take away: the chain stays as it is, and that is told.
	for (const look of ["no sepia", "lighter edges"]) assert.deepEqual(withLook(look, 1, now), now, look);
	assert.equal(withLook("other", 1, now), null);
	for (const look of LOOK_NAMES) assert.ok(withLook(look, 1, [])?.length, look);
});

test("the whole step: nothing is asked, and the other looks of the clip stay", async () => {
	const clip = { effects: [{ id: "fx-1", type: "blur", params: { radius: 10 }, enabled: true }, { id: "fx-2", type: "brightness", params: { value: 20 }, enabled: true }] };
	for (const [message, filters] of [
		["Take the blur off the last clip", "brightness 20"],
		["Make the last clip a bit brighter", "blur 10, brightness 30"],
		["Blur the last clip a bit more", "brightness 20, blur 14"],
		["Make the last clip less bright", "blur 10"],
	]) {
		const form = plainForm("editor_set_effects", message, CLIPS.slice(1), 12);
		const answer = form && onlyAnswer(form.schema, ["video-2"]);
		assert.ok(answer, message);
		const steps = await form.steps(answer, async () => clip);
		assert.equal(chain(steps?.[0]?.args.effects as Filter[]), filters, message);
	}
});

test("what is wrong with how a clip looks is the order it means, in every language", () => {
	for (const [look, strength, ...messages] of [
		["brighter", "a little",
			"The last clip is a bit dark", "The last clip is a bit too dark", "I think the last clip is a little dark", "It's a bit dark", "El último clip está un poco oscuro", "Le dernier clip est un peu sombre", "L'ultima clip è un po' scura", "O último clipe está um pouco escuro",
			"आखिरी क्लिप थोड़ा अंधेरा है", "最後のクリップ、ちょっと暗いかも", "最後のクリップは少し暗いです", "最后一个片段有点暗"],
		["brighter", "normal", "The last clip is too dark, can you fix that", "El último clip está muy oscuro", "O último clipe está escuro demais", "最后一个片段很暗"],
		["darker", "normal", "The last clip is overexposed", "The last clip is way too bright"],
		["less blur", "normal",
			"The last clip is too blurry", "The last clip is blurry", "It looks blurry", "The blur is too strong on the last clip", "The blur on the last clip is too strong", "El último clip está demasiado borroso", "El desenfoque es demasiado fuerte en el último clip", "Le dernier clip est trop flou",
			"L'ultima clip è troppo sfocata", "O último clipe está muito desfocado", "आखिरी क्लिप बहुत धुंधला है", "आखिरी क्लिप में ब्लर बहुत ज़्यादा है", "最後のクリップがぼやけすぎ", "最後のクリップのぼかしが強すぎる", "最后一个片段太模糊了"],
		["less film grain", "normal", "Too much grain in the last clip", "Demasiado grano en el último clip", "Trop de grain dans le dernier clip", "Troppa grana nell'ultima clip"],
		["less contrast", "normal", "There's too much contrast in the last clip", "The last clip has too much contrast", "Il contrasto è troppo alto", "Muito contraste no último clipe", "最后一个片段的对比度太高了"],
		["stronger colours", "normal", "The last clip looks washed out", "Can you make the last clip look less washed out?", "आखिरी क्लिप फीका लग रहा है", "最後のクリップが色あせている"],
		["stronger colours", "a little", "The last clip looks a bit dull", "El último clip se ve un poco descolorido", "L'image est un peu terne", "最后一个片段有点灰"],
		["cooler", "a little", "The last clip is a bit yellow"],
	]) {
		for (const message of messages) {
			const order = asAnOrder(message) ?? message;
			assert.deepEqual([toolByWords(order, 12), looksNamed(order), strengthsSaid(order)], ["editor_set_effects", [look], [strength]], `${message} → ${order}`);
		}
	}
	// It says how it is, or speaks of a story: what is to be done is the model's to find.
	for (const message of ["The last clip is dark", "El último clip está oscuro", "L'ultima clip è scura", "O último clipe está escuro", "Le dernier clip est sombre", "आखिरी क्लिप गहरा है", "The story is flat", "The video is dull", "The music is a bit dark"])
		assert.deepEqual([asAnOrder(message), looksNamed(message)], [null, []], message);
	assert.equal(asAnOrder("The first clip is too long and the last one is too dark"), "Make the first clip shorter and make the last one brighter");
	assert.equal(asAnOrder("Why is the last clip a bit dark?"), null);
});

test("all looks at once are taken off by one order, and no other thing with them", () => {
	const state = { duration: 12, tracks: [{ id: "v", type: "video", clips: CLIPS }] } as unknown as TimelineState;
	for (const message of [
		"Clear all the filters", "Reset the look of the last clip", "Remove all effects from the last clip", "Remove the filter from the last clip", "Quita todos los filtros del último clip", "Enlève tous les filtres du dernier clip", "Togli tutti i filtri dall'ultima clip", "Remova todos os efeitos do último clipe",
		"आखिरी क्लिप के सारे इफ़ेक्ट हटाओ", "最後のクリップのエフェクトを全部消して", "去掉最后一个片段的所有滤镜",
	]) {
		assert.deepEqual([toolByWords(message, 12), looksNamed(message)], ["editor_set_effects", ["no effects"]], message);
		assert.deepEqual(worksOn(withoutTheEdit(message) || "the last clip", state), ["video-2"], message);
	}
	for (const message of ["Remove the sound effects", "Remove the effect between the first and the second clip", "Remove the text effects"]) assert.notEqual(toolByWords(message, 12), "editor_set_effects", message);
	assert.deepEqual([looksNamed("Remove the last clip's blur"), worksOn(withoutTheEdit("Remove the last clip's blur") ?? "", state)], [["no blur"], ["video-2"]]);
});

test("a blurred clip that is to be sharper loses its blur first", () => {
	assert.equal(chain(withLook("sharper", 1, [one("blur", 10), one("brightness", 20)])), "blur 5, brightness 20");
	assert.equal(chain(withLook("sharper", 1, [one("brightness", 20)])), "brightness 20, sharpen 60");
});

test("which way a look is to go is read from how the message speaks of it", () => {
	for (const [wanted, ...messages] of [
		["brighter", "I can barely see anything in the last clip, it is so dark", "Could use more light on the last clip", "The last clip needs to be brighter", "There is too little light in the last clip", "A la última toma le falta luz", "El último clip quedó muy oscuro, acláralo", "On ne voit rien dans le dernier clip, c'est trop sombre", "Le dernier clip manque de lumière", "L'ultima clip è venuta scura", "L'ultima clip non è abbastanza luminosa", "O último clipe ficou escuro demais", "आखिरी क्लिप में रोशनी कम है", "आखिरी क्लिप बहुत अंधेरी है", "最後のクリップが暗くて見えない", "最後のクリップの明るさが足りない", "最后一个片段看不清，太暗了", "最后一个片段不够亮"],
		["darker", "Make the last clip dark and moody", "There is too much light in the last clip", "Quiero el último clip oscuro", "Le dernier clip est trop clair", "最后一个片段太亮了"],
		["sharper", "The last clip isn't sharp enough", "The last clip is not clear", "आखिरी क्लिप साफ़ नहीं दिख रहा"],
		["less blur", "Everything's blurry in the last clip", "The last clip should not be blurry", "Not so blurry please", "El último clip se ve borroso", "Le dernier clip est tout flou", "L'ultima clip è sfocata", "आखिरी क्लिप धुंधली लग रही है", "最後のクリップがぼやけて見える", "最后一个片段有点模糊"],
		["film grain", "Add grain, not too much"],
		["less film grain", "The grain is distracting in the last clip", "Way too grainy, the last clip", "Not too much grain"],
		["stronger colours", "The colors in the last clip are too weak", "The last clip looks lifeless", "最後のクリップの色が薄い", "最后一个片段颜色太淡了"],
		["weaker colours", "The colors of the last clip are a bit much", "Too much colour in the last clip"],
		["less contrast", "Nell'ultima clip c'è troppo contrasto", "最后一个片段对比度太高"],
		["warmer", "The last clip looks icy", "Je veux le dernier clip plus chaud"],
		["cooler", "Give the last clip a cold look", "O último clipe está muito quente, deixa mais frio"],
		// What was given to a clip is there or not.
		["no film grain", "The grain needs to go", "Can we do without the grain?", "Via la grana"],
		["no dark edges", "Lose the vignette"],
		["no blur", "The blur has to go", "Stop blurring the last clip", "Undo the blur", "Sin el desenfoque", "Chega de desfoque"],
		["no sepia", "The last clip without the sepia", "The sepia doesn't fit", "El sepia no me gusta", "Niente seppia"],
		["no black and white", "Why is the last clip black and white?", "I don't want the last clip in black and white", "Sans le noir et blanc", "Não quero mais o preto e branco", "别用黑白"],
		["blur", "Blur the last clip without the title", "Blur the last clip but not the first one"],
		["black and white,no sepia", "Make the last clip black and white, not sepia"],
		// Nothing is asked for, or it is left open.
		["", "The last clip is bright enough", "The last clip is not too dark, leave it", "The last clip should be darker than the first", "Don't remove the blur", "Leave the grain on the last clip", "Don't touch the vignette", "No quites el desenfoque", "N'enlève pas le flou", "Non togliere la grana", "Não tire o desfoque", "ब्लर मत हटाओ", "ぼかしは消さないで", "不要去掉模糊", "Make the last clip clear"],
	]) for (const message of messages) assert.equal(looksMeant(message).join(), wanted, message);
	for (const message of ["I like the sepia", "Me gusta el sepia", "J'aime le sépia", "セピアが好き", "我喜欢黑白"]) assert.equal(toolOfTheEdit(message), null, message);
	assert.equal(toolOfTheEdit("I'd like the last clip in sepia"), "editor_set_effects");
	const offered = (message: string) => offeredFor(message, ["editor_set_audio", "editor_set_effects"]).join();
	assert.equal(offered("The last clip is far too dark"), "editor_set_effects");
	assert.equal(offered("Make the last clip dark and silent"), "editor_set_audio,editor_set_effects");
});
