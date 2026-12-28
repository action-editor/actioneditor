/** The ready-made 3D characters' own files, for tests that run without a browser. */
import { readFileSync } from "node:fs";

export const CHARACTERS = ["rose", "robert", "olivia", "erika", "kate", "david", "chad", "astronaut"];

/** The file without its pictures, which need a browser to decode. */
export function withoutPictures(name: string, change?: (json: Record<string, unknown>) => void): ArrayBuffer {
	const file = readFileSync(`public/avatars/${name}.vrm`);
	const jsonLength = file.readUInt32LE(12);
	const json = JSON.parse(file.subarray(20, 20 + jsonLength).toString("utf8"));
	for (const key of ["images", "textures", "samplers"]) delete json[key];
	json.materials = json.materials.map((m: { name?: string }) => ({ name: m.name }));
	for (const m of json.extensions.VRM.materialProperties ?? []) m.textureProperties = {};
	delete json.extensions.VRM.meta?.texture;
	change?.(json);
	let text = JSON.stringify(json);
	while (Buffer.byteLength(text) % 4) text += " ";
	const chunk = Buffer.from(text, "utf8");
	const head = Buffer.alloc(20);
	file.copy(head, 0, 0, 20);
	head.writeUInt32LE(20 + chunk.length + (file.length - 20 - jsonLength), 8);
	head.writeUInt32LE(chunk.length, 12);
	const out = Buffer.concat([head, chunk, file.subarray(20 + jsonLength)]);
	return out.buffer.slice(out.byteOffset, out.byteOffset + out.length) as ArrayBuffer;
}
