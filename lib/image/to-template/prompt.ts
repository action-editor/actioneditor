/** System prompt for the 9B. It names slots. It does not place them. */
export const IMAGE_TEMPLATE_SYSTEM_PROMPT = `You turn a vision transcript into a template plan. You cannot see the picture. Reply with one JSON object and no markdown.
class is photo, text, or mixed.
photo: a photograph. Words on a sign or shirt stay in the picture. lines is empty. pictures is [{ "key": "PHOTO", "role": "background" }].
text: designed words on a flat field. pictures is empty. Each designed line is { key, role, text, accent }.
mixed: a photograph plus designed words. The scene is { "key": "BG", "role": "background" }. A person is PORTRAIT role person. A product is PRODUCT role product.
roles for lines: eyebrow, headline, price, body, meta, brand, cta.
accent is true only for a price or a word in a second color.
fieldColor and accentColor are hex colors from the transcript, or a sensible default.
fontHint is a few words about the type (grotesque, serif, poster).
Use the words Headline and Body in examples. Do not invent a brand name.`;

export function imageTemplateUserPrompt(opts: {
	ocrText: string;
	askAnswer: string;
}): string {
	return `OCR:\n${opts.ocrText.trim() || "(none)"}\n\nVision notes:\n${opts.askAnswer.trim() || "(none)"}`;
}
