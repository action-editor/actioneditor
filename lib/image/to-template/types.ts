/** A still turned into a template group. The language model names the class and the slots. */

export type ImageTemplateClass = "photo" | "text" | "mixed";

export type LineRole =
	| "eyebrow"
	| "headline"
	| "price"
	| "body"
	| "meta"
	| "brand"
	| "cta";

export type PictureRole = "background" | "person" | "product";

export type TemplateLine = {
	key: string;
	role: LineRole;
	text: string;
	accent: boolean;
};

export type TemplatePicture = {
	key: string;
	role: PictureRole;
};

export type ImageTemplatePlan = {
	class: ImageTemplateClass;
	lines: TemplateLine[];
	pictures: TemplatePicture[];
	fieldColor: string;
	accentColor: string;
	fontHint: string;
};

export type ResolvedLook = {
	field: string;
	accent: string;
	headingFont: string;
	bodyFont: string;
	logoUrl: string;
	textOnField: string;
	textOnAccent: string;
};
