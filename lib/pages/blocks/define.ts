import { sanitizeFields } from "../fields";
import type { BlockDefinition, BlockField, PageProps } from "../types";

/** A block whose props are exactly its fields: sanitize checks each one (lib/pages/fields.ts). */
export function defineBlock(input: {
	type: string;
	label: string;
	summary: string;
	fields: readonly BlockField[];
	empty: () => PageProps;
}): BlockDefinition {
	return { ...input, sanitize: (props) => sanitizeFields(input.fields, props, input.empty()) };
}
