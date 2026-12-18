/**
 * XML parsing that works in a browser, Node and Workers.
 *
 * A browser has DOMParser; a server does not, so there we load @xmldom/xmldom
 * (MIT) on first use. The browser never downloads it.
 */

type XmlParser = { parseFromString(xml: string, type: string): XmlDocument };

/** The parts of a DOM document the Office readers use (DOM and xmldom both have them). */
export type XmlDocument = {
	getElementsByTagName(name: string): ArrayLike<XmlElement>;
	textContent?: string | null;
	childNodes?: ArrayLike<XmlNode>;
};
export type XmlNode = {
	nodeType: number;
	textContent?: string | null;
	childNodes?: ArrayLike<XmlNode>;
};
export type XmlElement = XmlNode & {
	getElementsByTagName(name: string): ArrayLike<XmlElement>;
	getAttribute(name: string): string | null;
};

let serverParser: XmlParser | null = null;

async function getParser(): Promise<XmlParser> {
	const Browser = (globalThis as { DOMParser?: new () => XmlParser }).DOMParser;
	if (Browser) return new Browser();
	if (!serverParser) {
		const { DOMParser } = await import("@xmldom/xmldom");
		serverParser = new DOMParser() as unknown as XmlParser;
	}
	return serverParser;
}

export async function parseXml(xml: string): Promise<XmlDocument> {
	return (await getParser()).parseFromString(xml, "application/xml");
}

const TEXT_NODE = 3;

/** All text under a node, in document order. */
export function textOfNode(node: XmlNode): string {
	if (node.nodeType === TEXT_NODE) return node.textContent ?? "";
	let s = "";
	const children = node.childNodes;
	if (children) {
		for (let i = 0; i < children.length; i++) s += textOfNode(children[i]!);
	}
	return s;
}
