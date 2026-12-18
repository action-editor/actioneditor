/** The page metadata shape pages declare: the fields of Next.js's `Metadata` that this app sets. */
export type Metadata = {
	title?: string | { default?: string; template?: string; absolute?: string };
	description?: string;
	robots?: string | { index?: boolean; follow?: boolean };
	icons?: { icon?: Array<{ url: string; type?: string }> | string };
	openGraph?: Record<string, unknown>;
	twitter?: Record<string, unknown>;
	alternates?: { canonical?: string };
	referrer?: string;
	metadataBase?: URL;
	other?: Record<string, string>;
};
