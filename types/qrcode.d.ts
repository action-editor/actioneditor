declare module "qrcode" {
	export function toDataURL(
		text: string,
		options?: { margin?: number; width?: number },
	): Promise<string>;
	export function toBuffer(
		text: string,
		options?: { margin?: number; width?: number; type?: "png" },
	): Promise<Buffer>;
}
