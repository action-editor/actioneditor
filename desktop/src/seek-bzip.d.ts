/** seek-bzip (MIT) ships no types; the app uses one function of it. */
declare module "seek-bzip" {
	/** Unpacks a whole .bz2 file held in memory. */
	export function decode(input: Buffer, output?: Buffer): Buffer;
	const Bunzip: { decode: typeof decode };
	export default Bunzip;
}
