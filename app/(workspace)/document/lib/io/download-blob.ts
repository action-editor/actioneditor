/** Trigger a browser download for an in-memory Blob (no upload). */

export function downloadBlob(blob: Blob, fileName: string): void {
	if (typeof window === "undefined") {
		throw new Error("downloadBlob must run in the browser");
	}
	const url = URL.createObjectURL(blob);
	const a = document.createElement("a");
	a.href = url;
	a.download = fileName;
	a.rel = "noopener";
	document.body.appendChild(a);
	a.click();
	a.remove();
	// Revoke after the click has a chance to start.
	window.setTimeout(() => URL.revokeObjectURL(url), 2_000);
}
