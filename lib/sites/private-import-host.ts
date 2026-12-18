/** Hosts that must not be fetched from the server (loopback, link-local, RFC1918). */
export function isPrivateImportHost(hostname: string): boolean {
	const h = hostname.toLowerCase();
	if (
		h === "localhost" ||
		h.endsWith(".localhost") ||
		h.endsWith(".local") ||
		h === "127.0.0.1" ||
		h === "::1" ||
		h === "0.0.0.0" ||
		h === "[::1]"
	) {
		return true;
	}
	if (h === "metadata.google.internal" || h.endsWith(".internal")) return true;
	if (/^169\.254\./.test(h)) return true;
	if (/^10\./.test(h)) return true;
	if (/^192\.168\./.test(h)) return true;
	if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
	return false;
}
