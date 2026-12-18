/**
 * Turns one of our locked ComfyUI workflows from the API ("prompt") format the
 * jobs send into the editor (litegraph, schema 0.4) format ComfyUI's workflow
 * sidebar opens, for "Copy workflows to my ComfyUI"
 * (the desktop ComfyUI plan, section 7, "Our workflows in their ComfyUI").
 *
 * The API format keeps only values and links, so the widget order, socket
 * types and defaults come from the person's own ComfyUI (`GET /object_info`).
 * That also means a copy matches the node versions they have installed. A
 * class their ComfyUI does not know throws, naming it, so the caller can say
 * which node pack is missing instead of writing a workflow that opens broken.
 *
 * Pure and dependency-free: the desktop main process fetches object_info and
 * posts the result to `userdataUrl(...)`.
 */

/** One input's spec in object_info: `[type, options?]`, where a combo's type is its list of choices. */
export type ObjectInfoInput = readonly [string | readonly unknown[], Record<string, unknown>?];

export interface ObjectInfoNode {
	input?: {
		required?: Record<string, ObjectInfoInput>;
		optional?: Record<string, ObjectInfoInput>;
		hidden?: Record<string, unknown>;
	};
	input_order?: { required?: string[]; optional?: string[] };
	output?: readonly (string | readonly unknown[])[];
	output_name?: readonly string[];
	display_name?: string;
	[key: string]: unknown;
}

export interface ApiNode {
	class_type: string;
	inputs: Record<string, unknown>;
	_meta?: { title?: string };
}

export type ApiWorkflow = Record<string, ApiNode>;

export interface UiNodeInput {
	name: string;
	type: string;
	link: number | null;
	widget?: { name: string };
}

export interface UiNodeOutput {
	name: string;
	type: string;
	links: number[];
	slot_index: number;
}

export interface UiNode {
	id: number;
	type: string;
	title?: string;
	pos: [number, number];
	size: [number, number];
	flags: Record<string, never>;
	order: number;
	mode: 0;
	inputs: UiNodeInput[];
	outputs: UiNodeOutput[];
	properties: { "Node name for S&R": string };
	widgets_values: unknown[];
}

/** `[id, originId, originSlot, targetId, targetSlot, type]`, as the frontend saves it. */
export type UiLink = [number, number, number, number, number, string];

export interface UiWorkflow {
	last_node_id: number;
	last_link_id: number;
	nodes: UiNode[];
	links: UiLink[];
	groups: [];
	config: Record<string, never>;
	extra: Record<string, unknown>;
	version: 0.4;
}

const WIDGET_TYPES = new Set(["INT", "FLOAT", "STRING", "BOOLEAN", "COMBO"]);
const COLUMN_GAP = 400;
const ROW_GAP = 250;

/** The copies land in their own folder so they never sit among, or overwrite, the person's own workflows. */
export const COMFY_WORKFLOW_FOLDER = "workflows/Action Editor";

function isLink(value: unknown): value is [string | number, number] {
	return (
		Array.isArray(value) &&
		value.length === 2 &&
		(typeof value[0] === "string" || typeof value[0] === "number") &&
		typeof value[1] === "number"
	);
}

function typeName(type: string | readonly unknown[]): string {
	return Array.isArray(type) ? "COMBO" : (type as string);
}

function widgetDefault(spec: ObjectInfoInput): unknown {
	const [type, options = {}] = spec;
	if ("default" in options) return options.default;
	if (Array.isArray(type)) return type[0];
	// Newer ComfyUI sends combos as ["COMBO", { options: [...] }].
	if (type === "COMBO" && Array.isArray(options.options)) return options.options[0];
	if (type === "INT" || type === "FLOAT") return typeof options.min === "number" ? options.min : 0;
	if (type === "BOOLEAN") return false;
	return "";
}

/** The frontend adds a "control after generate" widget after these, and expects its value saved next to the seed. */
function hasSeedControl(name: string, spec: ObjectInfoInput): boolean {
	const [type, options = {}] = spec;
	if (type !== "INT") return false;
	return name === "seed" || name === "noise_seed" || Boolean(options.control_after_generate);
}

function orderedInputs(info: ObjectInfoNode): [string, ObjectInfoInput][] {
	const required = info.input?.required ?? {};
	const optional = info.input?.optional ?? {};
	const requiredNames = info.input_order?.required ?? Object.keys(required);
	const optionalNames = info.input_order?.optional ?? Object.keys(optional);
	const out: [string, ObjectInfoInput][] = [];
	for (const name of requiredNames) if (required[name]) out.push([name, required[name]]);
	for (const name of optionalNames) if (optional[name]) out.push([name, optional[name]]);
	return out;
}

/** Numeric API ids keep their number, so a node is the same node in both formats; others get the next free one. */
function mapIds(api: ApiWorkflow): Map<string, number> {
	const ids = new Map<string, number>();
	let next = 0;
	for (const key of Object.keys(api)) {
		if (/^\d+$/.test(key)) {
			ids.set(key, Number(key));
			next = Math.max(next, Number(key));
		}
	}
	for (const key of Object.keys(api)) {
		if (!ids.has(key)) ids.set(key, ++next);
	}
	return ids;
}

export function apiToUiWorkflow(api: ApiWorkflow, objectInfo: Record<string, ObjectInfoNode>): UiWorkflow {
	const missing = [...new Set(Object.values(api).map((n) => n.class_type))].filter((c) => !objectInfo[c]);
	if (missing.length > 0) {
		throw new Error(`ComfyUI does not have these nodes: ${missing.join(", ")}`);
	}
	const ids = mapIds(api);
	const keys = Object.keys(api).sort((a, b) => (ids.get(a) ?? 0) - (ids.get(b) ?? 0));

	const originOf = (key: string, name: string, value: [string | number, number]) => {
		const originKey = String(value[0]);
		if (!api[originKey]) throw new Error(`Node ${key} input "${name}" links to missing node ${originKey}`);
		const outputs = objectInfo[api[originKey].class_type].output ?? [];
		if (value[1] < 0 || value[1] >= outputs.length) {
			throw new Error(`Node ${key} input "${name}" links to output ${value[1]} that ${api[originKey].class_type} does not have`);
		}
		return { originKey, slot: value[1], type: typeName(outputs[value[1]]) };
	};

	// Columns by longest path from a source, so every link points rightwards.
	const depth = new Map<string, number>();
	const visiting = new Set<string>();
	const depthOf = (key: string): number => {
		const known = depth.get(key);
		if (known !== undefined) return known;
		if (visiting.has(key)) throw new Error(`The workflow has a loop through node ${key}`);
		visiting.add(key);
		let d = 0;
		for (const [name, value] of Object.entries(api[key].inputs)) {
			if (isLink(value)) d = Math.max(d, depthOf(originOf(key, name, value).originKey) + 1);
		}
		visiting.delete(key);
		depth.set(key, d);
		return d;
	};
	for (const key of keys) depthOf(key);

	const nodes = new Map<string, UiNode>();
	const dropped: string[] = [];
	for (const key of keys) {
		const { class_type, inputs: values, _meta } = api[key];
		const info = objectInfo[class_type];
		const inputs: UiNodeInput[] = [];
		const widgets: unknown[] = [];
		const known = new Set<string>();
		for (const [name, spec] of orderedInputs(info)) {
			known.add(name);
			const type = typeName(spec[0]);
			const value = values[name];
			const linked = isLink(value);
			if (!WIDGET_TYPES.has(type) && !(name in values && !linked)) {
				// A socket. Unconnected optional sockets stay listed so the node looks as it does when added by hand.
				inputs.push({ name, type, link: null });
				continue;
			}
			if (linked) inputs.push({ name, type, link: null, widget: { name } });
			widgets.push(linked || !(name in values) ? widgetDefault(spec) : value);
			if (hasSeedControl(name, spec)) widgets.push("fixed");
		}
		for (const [name, value] of Object.entries(values)) {
			if (known.has(name)) continue;
			// Their ComfyUI's node lacks an input our copy sets (an older version of the pack, usually).
			// A link still gets a socket; a widget value has no slot to go in, so it is left out and reported.
			if (isLink(value)) inputs.push({ name, type: originOf(key, name, value).type, link: null });
			else dropped.push(`${key}.${name}`);
		}
		const outputTypes = info.output ?? [];
		nodes.set(key, {
			id: ids.get(key) as number,
			type: class_type,
			...(_meta?.title ? { title: _meta.title } : {}),
			pos: [0, 0],
			size: [320, 120 + 24 * widgets.length],
			flags: {},
			order: 0,
			mode: 0,
			inputs,
			outputs: outputTypes.map((type, slot) => ({
				name: info.output_name?.[slot] ?? typeName(type),
				type: typeName(type),
				links: [],
				slot_index: slot,
			})),
			properties: { "Node name for S&R": class_type },
			widgets_values: widgets,
		});
	}

	const links: UiLink[] = [];
	for (const key of keys) {
		const node = nodes.get(key) as UiNode;
		node.inputs.forEach((input, targetSlot) => {
			const value = api[key].inputs[input.name];
			if (!isLink(value)) return;
			const { originKey, slot, type } = originOf(key, input.name, value);
			const origin = nodes.get(originKey) as UiNode;
			const id = links.length + 1;
			links.push([id, origin.id, slot, node.id, targetSlot, type]);
			input.link = id;
			origin.outputs[slot].links.push(id);
		});
	}

	// Sorting by column then id is a valid run order, since every link goes to a later column.
	const rows = new Map<number, number>();
	const runOrder = [...keys].sort((a, b) => (depth.get(a) ?? 0) - (depth.get(b) ?? 0));
	runOrder.forEach((key, order) => {
		const node = nodes.get(key) as UiNode;
		const column = depth.get(key) ?? 0;
		const row = rows.get(column) ?? 0;
		rows.set(column, row + 1);
		node.pos = [column * COLUMN_GAP, row * ROW_GAP];
		node.order = order;
	});

	return {
		last_node_id: Math.max(0, ...[...nodes.values()].map((n) => n.id)),
		last_link_id: links.length,
		nodes: keys.map((key) => nodes.get(key) as UiNode),
		links,
		groups: [],
		config: {},
		extra: dropped.length > 0 ? { actionEditorDroppedInputs: dropped } : {},
		version: 0.4,
	};
}

/** The userdata path and body for one workflow; slashes in the name would make folders, so they become dashes. */
export function workflowForComfy(
	name: string,
	api: ApiWorkflow,
	objectInfo: Record<string, ObjectInfoNode>,
): { path: string; body: UiWorkflow } {
	const file = name.replace(/[\\/]/g, "-").replace(/\.json$/i, "");
	return { path: `${COMFY_WORKFLOW_FOLDER}/${file}.json`, body: apiToUiWorkflow(api, objectInfo) };
}

/** ComfyUI's userdata route takes the whole relative path as one segment, so its slashes must arrive as %2F. */
export function userdataUrl(origin: string, path: string): string {
	return `${origin.replace(/\/+$/, "")}/api/userdata/${encodeURIComponent(path)}`;
}
