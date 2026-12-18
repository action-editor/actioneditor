/*
 * A stand-in for Cisco's OpenH264 library: the same name and the same
 * functions, and no encoder in it. SPDX-License-Identifier: MIT
 *
 * The desktop app's FFmpeg for Windows and Linux is linked against this file
 * so that it holds no H.264 code of its own: OpenH264 compiled by anyone but
 * Cisco carries no patent licence. Cisco's own binary, downloaded by the app
 * onto the user's computer (desktop/src/native/openh264.ts), is loaded in this
 * one's place; until then libopenh264 reports that it cannot start, and the
 * app's encoder check (desktop/src/native/h264.ts) passes it over.
 *
 * Types come from Cisco's headers (codec/api/wels, BSD-2-Clause), so the
 * functions match the real library's exactly.
 */
#include <stddef.h>
#include <wels/codec_api.h>
#include <wels/codec_ver.h>

int WelsCreateSVCEncoder(ISVCEncoder **ppEncoder) {
	if (ppEncoder) *ppEncoder = NULL;
	return 1;
}

void WelsDestroySVCEncoder(ISVCEncoder *pEncoder) {
	(void)pEncoder;
}

int WelsGetDecoderCapability(SDecoderCapability *pDecCapability) {
	(void)pDecCapability;
	return 1;
}

long WelsCreateDecoder(ISVCDecoder **ppDecoder) {
	if (ppDecoder) *ppDecoder = NULL;
	return 1;
}

void WelsDestroyDecoder(ISVCDecoder *pDecoder) {
	(void)pDecoder;
}

OpenH264Version WelsGetCodecVersion(void) {
	OpenH264Version version = {OPENH264_MAJOR, OPENH264_MINOR, OPENH264_REVISION, OPENH264_RESERVED};
	return version;
}

void WelsGetCodecVersionEx(OpenH264Version *pVersion) {
	if (pVersion) *pVersion = WelsGetCodecVersion();
}
