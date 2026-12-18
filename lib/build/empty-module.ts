/**
 * Stand-in for optional dependencies a bundled package requires lazily and we
 * never call (the aliases in vite.config.mts). The bundler resolves every
 * `require()` at build time, so an uninstalled optional package fails the
 * build even inside a function that never runs.
 */
export {};
