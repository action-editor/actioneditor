import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { clearScriptLang, detectScriptLang, kokoroVoiceLang, translationPair } from "../lib/speech/script-lang";
import { readSource } from "./helpers/read-source";

test("a Spanish line for an English Kokoro voice needs a translation", () => {
	assert.equal(detectScriptLang("Hola, esta es una prueba para el video"), "es");
	assert.equal(kokoroVoiceLang("af_heart"), "en");
	assert.deepEqual(
		translationPair("Hola, esta es una prueba para el video", "af_heart"),
		{ source: "es", target: "en" },
	);
});

test("a transcript's language is named only when it is clear", () => {
	const said: Array<[string, string]> = [
		["en", "we used to throw away thirty loaves a night that's about ninety dollars every night in the bin now we put whatever is left on one shelf and you pay what you want"],
		["es", "antes tirábamos treinta panes cada noche eso son unos noventa dólares todas las noches a la basura ahora a las cinco ponemos lo que queda en un estante y tú pagas lo que quieras"],
		["fr", "avant on jetait trente pains par nuit chaque soir à la poubelle maintenant à cinq heures on met tout ce qui reste sur une étagère et vous payez ce que vous voulez"],
		["it", "prima buttavamo via trenta pagnotte a notte sono circa novanta dollari adesso alle cinque mettiamo quello che resta su uno scaffale e c'è chi paga un dollaro e non buttiamo più niente"],
		["pt", "antes a gente jogava fora trinta pães por noite isso dá uns noventa dólares agora a gente coloca o que sobrou em uma prateleira e você paga quanto quiser e não sobra quase nada"],
		["hi", "एक बूढ़े बाबा रोज़ सुबह आते थे चाय पीते थे और पैसे नहीं देते थे"],
		["ja", "以前は毎晩三十個のパンを捨てていました 今は五時になると残ったパンを棚に並べます"],
		["zh", "我们用 TypeScript 和 React 做了一个 app 给 iOS 的用户 三个月就有一万人在用"],
		// One foreign word does not make it Chinese.
		["en", "the first thing I learned in Shanghai was how to say thank you which is 谢谢 and that opened every door because they saw that I was trying"],
		// Neighbours the app has no name for: German, Dutch, Catalan, Marathi, Korean.
		["", "früher haben wir jede Nacht dreißig Brote weggeworfen jetzt stellen wir alles was übrig ist auf ein Regal und du zahlst was du willst"],
		["", "vroeger gooiden we elke nacht dertig broden weg dat is ongeveer negentig dollar nu zetten we alles wat over is op een plank en je betaalt wat je wilt"],
		["", "abans llençàvem trenta pans cada nit ara a les cinc posem tot el que queda en un prestatge i tu pagues el que vulguis però ja no llencem res"],
		["", "एक म्हातारे बाबा रोज सकाळी यायचे चहा प्यायचे आणि पैसे द्यायचे नाहीत मी कधी मागितलेही नाहीत"],
		["", "예전에는 매일 밤 빵 서른 개를 버렸어요 지금은 다섯 시가 되면 남은 빵을 선반에 올려놓습니다"],
		["", "Rakesh Kumar, Jaipur Tea Stall, 600 cups"],
		["", ""],
	];
	for (const [lang, text] of said) assert.equal(clearScriptLang(text), lang, text);
});

test("the same language, and a voice clone, stay on the original script", () => {
	assert.equal(translationPair("Hello, this is a test for the video", "af_heart"), null);
	assert.equal(translationPair("Hola, esta es una prueba", "ef_dora"), null);
	assert.equal(translationPair("Hola, esta es una prueba", "clone:abc"), null);
	assert.equal(kokoroVoiceLang("11111111-2222-3333-4444-555555555555"), "");
});

test("speech tools accept an edited translation", () => {
	const editor = readSource("lib/mcp/tools/editor.ts");
	const voice = editor.slice(editor.indexOf('name: "editor_add_voiceover"'));
	const presenter = editor.slice(
		editor.indexOf('name: "editor_add_presenter"'),
		editor.indexOf('name: "editor_add_voiceover"'),
	);
	assert.match(voice, /translation:/);
	assert.match(presenter, /translation:/);
	const models = readFileSync("lib/mcp/tools/ai-models.ts", "utf8");
	assert.match(models, /name: "translate"/);
});
