/**
 * The query of the address a page was opened on, exactly as written
 * ("?a=1&b=2", or "" when there is none).
 *
 * The router's own `search` reads `?state=0123` or a long run of digits as a
 * number, and `searchStr` is that reading written out again, so neither gives
 * back what a signed token, a one-time code or another service's `state` was.
 * `publicHref` is the address as it arrived (the router keeps it untouched
 * while it has rewrite rules, src/router.tsx). Pages that hand such values on
 * read them from here and parse them with URLSearchParams.
 */
export function addressQuery(location: { publicHref: string }): string {
	const href = location.publicHref;
	const hash = href.indexOf("#");
	const withoutHash = hash === -1 ? href : href.slice(0, hash);
	const at = withoutHash.indexOf("?");
	return at === -1 ? "" : withoutHash.slice(at);
}
