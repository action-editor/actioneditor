/**
 * A value that follows one request's work (Node's AsyncLocalStorage), made
 * without a static import of a Node module: the store's modules are also
 * reachable from client chunks as lazy ones (write.ts says how), and a
 * static `node:` import there fails the browser build.
 *
 * On the server the class comes from the runtime (process.getBuiltinModule,
 * as lib/rss/pinned-socket-workers.ts loads its modules), or from
 * `provideAsyncLocalStorage`, which the server entry calls with the class it
 * already imports. In a browser nothing provides it and the first use
 * throws: no browser code sets a store account.
 */

// No `enterWith`: the site's host (Cloudflare Workers) does not implement it, so a value is only ever set around a call.
type Als<T> = { run<R>(store: T, fn: () => R): R; getStore(): T | undefined };
type AlsClass = new <T>() => Als<T>;

let given: AlsClass | null = null;

/** The server entry hands over the class it imports, for a runtime without process.getBuiltinModule. */
export function provideAsyncLocalStorage(cls: unknown): void {
	given = cls as AlsClass;
}

/** A Node built-in, loaded when first needed; null where there is none (a browser). */
export function builtin<T>(name: string): T | null {
	const proc = (globalThis as { process?: { getBuiltinModule?: (id: string) => unknown } }).process;
	return (proc?.getBuiltinModule?.(name) as T | undefined) ?? null;
}

/** A request-following value. Nothing is loaded until it is first used. */
export function serverContext<T>(): Als<T> {
	let made: Als<T> | null = null;
	const get = (): Als<T> => {
		if (made) return made;
		const cls = given ?? builtin<{ AsyncLocalStorage: AlsClass }>("node:async_hooks")?.AsyncLocalStorage;
		if (!cls) throw new Error("the search store's account is set on the server only");
		made = new cls<T>();
		return made;
	};
	return {
		run: (store, fn) => get().run(store, fn),
		// Reading where nothing was ever set (a browser, or before the first request) answers nothing.
		getStore: () => (made ? made.getStore() : given || builtin("node:async_hooks") ? get().getStore() : undefined),
	};
}
