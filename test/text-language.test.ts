/**
 * Which language a text is in (lib/translate/text-language.ts), for a translation that somebody pays for: the right one
 * or "not certain". The models are told that language, and with a wrong one they write a text that makes no sense.
 */
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { hasWords, textLanguage } from "../lib/translate/text-language";

test("messages, captions and hooks of a few words are read in all eight languages", () => {
	const said: Record<string, string[]> = {
		en: ["Hello", "Thanks!", "See you tomorrow", "Book your free call today!", "Hi {{contact.first_name}}, your appointment is tomorrow at 3 PM.", "3 hooks that doubled our views", "STOP SCROLLING. This is for you", "Just listed: 4 beds, 3 baths in Brooklyn", "What’s your best price?", "I don't know", "Reply YES to confirm"],
		es: ["Hola", "¡Gracias!", "Nos vemos mañana", "Reserva tu llamada gratis hoy", "Hola {{contact.first_name}}, tu cita es mañana a las 3.", "¿Cuánto cuesta?", "¿Sigue disponible?", "Abrimos a las 9", "Responde SÍ para confirmar", "No sé"],
		fr: ["Bonjour", "Merci !", "À demain", "Réservez votre appel gratuit aujourd’hui", "Bonjour {{contact.first_name}}, votre rendez-vous est demain à 15 h.", "Combien ça coûte ?", "Nous ouvrons à 9 h", "Répondez OUI pour confirmer", "C’est parti"],
		it: ["Ciao", "Grazie!", "Ci vediamo domani", "Prenota oggi la tua chiamata gratuita", "Ciao {{contact.first_name}}, il tuo appuntamento è domani alle 15.", "Quanto costa?", "È ancora disponibile?", "Apriamo alle 9", "Rispondi SÌ per confermare"],
		pt: ["Olá", "Obrigado!", "Até amanhã", "Reserve hoje a sua chamada grátis", "Olá {{contact.first_name}}, a sua consulta é amanhã às 15h.", "Quanto custa?", "Ainda está disponível?", "Abrimos às 9h", "Responda SIM para confirmar"],
		hi: ["नमस्ते", "धन्यवाद!", "आपकी अपॉइंटमेंट कल दोपहर 3 बजे है।", "Zoom link भेज दीजिए कृपया"],
		ja: ["こんにちは", "ありがとうございます", "ご予約は明日の午後3時です。", "Zoomのリンクを送ってください", "本日限定セール"],
		zh: ["你好", "谢谢！", "您的预约是明天下午三点。", "请把 Zoom 链接发给我", "請把連結發給我"],
	};
	for (const [language, texts] of Object.entries(said)) for (const text of texts) assert.equal(textLanguage(text), language, text);
});

test("a text in a language the models do not know, or in none, is not certain", () => {
	const others = ["Guten Tag, wie geht es Ihnen?", "Hallo, ich möchte gerne mehr Informationen", "Hoeveel kost het?", "Bedankt en tot morgen", "Dzień dobry, ile to kosztuje?", "Tack så mycket, vi ses i morgon", "Merhaba, fiyat nedir?", "Xin chào, giá bao nhiêu?", "Magkano po ito?", "Terima kasih banyak", "Bună ziua, cât costă?", "Bon dia, quant costa això?", "Привет, сколько это стоит?", "안녕하세요 얼마예요?", "مرحبا كم السعر", "Habari yako, bei gani?"];
	const none = ["https://example.com/a/b", "{{contact.name}}", "12345", "", "OK", "Zumba", "Ann Lee", "Taco Tuesday", "#shorts #viral", "😀😀"];
	for (const text of [...others, ...none]) assert.equal(textLanguage(text), "", text);
});

test("a text without a word has nothing to translate", () => {
	for (const text of ["👍", "😀😀 !!", "12.50 €", "https://example.com/a/b", "{{contact.name}}", "#shorts @ann", "ann@example.com", " "]) assert.equal(hasWords(text), false, text);
	for (const text of ["OK", "E-mail", "你好 👍", "3 hooks", "¿Qué?", "Look: https://example.com"]) assert.equal(hasWords(text), true, text);
});

test("the app's own texts from thirteen words on: hardly any is not certain, and none is taken for another language", () => {
	const folder = "lib/i18n/messages/";
	const strings = (value: unknown): string[] => (typeof value === "string" ? [value] : value && typeof value === "object" ? Object.values(value).flatMap(strings) : []);
	for (const language of ["en", "es", "fr", "it", "pt", "hi", "ja", "zh"]) {
		const files = readdirSync(folder + language).filter((name) => name.endsWith(".json"));
		const texts = files
			.flatMap((name) => strings(JSON.parse(readFileSync(`${folder}${language}/${name}`, "utf8"))))
			.filter((text) => !/\{[a-z]+, (plural|select)/i.test(text))
			.map((text) => text.replace(/<[^>]+>/g, " ").replace(/\{\w+\}/g, " "))
			.filter((text) => text.split(/\s+/).filter((word) => /\p{L}/u.test(word)).length >= 13);
		const found = texts.map((text) => ({ text, language: textLanguage(text) }));
		assert.deepEqual(found.filter((f) => f.language && f.language !== language), [], language);
		assert.ok(found.filter((f) => f.language).length >= 0.9 * texts.length, `${language}: ${found.filter((f) => !f.language).length} of ${texts.length} are not certain`);
	}
});
