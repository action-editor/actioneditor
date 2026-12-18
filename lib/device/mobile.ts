/**
 * lib/device/mobile.ts — synchronous "is this a phone/tablet?" for gates that cannot
 * await `getDeviceProfile()` (the relay's claim filter, the AI Director fallback).
 *
 * Same test as actioneditor-core's detectPlatform and llm-engine's isMobileDevice:
 * a mobile UA, or iPadOS 13+ which reports a desktop Mac UA but has touch points.
 * iOS in-app webviews (WKWebView) match the iPhone/iPad UA too.
 */

const MOBILE_UA =
	/Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini|Mobile|Silk|Kindle/i;

export function isMobileUserAgent(ua: string, maxTouchPoints = 0): boolean {
	if (MOBILE_UA.test(ua)) return true;
	return /Macintosh/i.test(ua) && maxTouchPoints > 1;
}

/** iPhone, iPad or iPod (iPadOS 13+ too): every browser there is WebKit, with its memory limits. */
export function isAppleMobileUserAgent(ua: string, maxTouchPoints = 0): boolean {
	if (/iPhone|iPad|iPod/i.test(ua)) return true;
	return /Macintosh/i.test(ua) && maxTouchPoints > 1;
}

/** A tablet rather than a phone: an iPad, or Android without "Mobile" in its UA. */
export function isTabletUserAgent(ua: string, maxTouchPoints = 0): boolean {
	if (/iPad/i.test(ua) || (/Macintosh/i.test(ua) && maxTouchPoints > 1)) return true;
	return /Android/i.test(ua) && !/Mobile/i.test(ua);
}

/** True in a phone/tablet browser. False on the server and when unknown. */
export function isMobileBrowser(): boolean {
	if (typeof navigator === "undefined") return false;
	const touch =
		(navigator as unknown as { maxTouchPoints?: number }).maxTouchPoints ?? 0;
	return isMobileUserAgent(navigator.userAgent || "", touch);
}
