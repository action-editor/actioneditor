/** Python files bundled as text by esbuild's ".py" loader (scripts/desktop/build-main.mjs), for Local AI's node pack. */
declare module "*.py" {
	const text: string;
	export default text;
}

/** Licence texts beside vendored Python (desktop/vendor), bundled the same way. */
declare module "*.txt" {
	const text: string;
	export default text;
}
