/**
 * What an error boundary caught, as one short block for a phone screenshot:
 * the message (with the error's name when it is not plain `Error`), then the
 * digest that finds a server error in the logs. In production a Server
 * Component error arrives with a generic message and only the digest is
 * useful; a Client Component error keeps its own message. Anything can be
 * thrown, so nothing is assumed, and this never throws itself.
 */
export function describeError(thrown: unknown): string {
	try {
		const error = (thrown ?? {}) as { name?: unknown; message?: unknown; digest?: unknown };
		const message = typeof error.message === "string" ? error.message.trim() : "";
		const name = typeof error.name === "string" && error.name !== "Error" ? error.name : "";
		const text = message ? (name ? `${name}: ${message}` : message) : String(thrown);
		const digest = typeof error.digest === "string" && error.digest ? `\ndigest: ${error.digest}` : "";
		return `${text.slice(0, 600)}${digest}`;
	} catch {
		return "Unknown error";
	}
}
