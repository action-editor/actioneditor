/**
 * Pure: the first `max` characters of a text, without half an emoji at the cut. A service can send such a
 * half itself, or a NUL. The database and Claude refuse whatever holds one, with all that is sent beside it.
 */
export const cutText = (text: string, max: number): string => text.slice(0, max).replace(/\p{Cs}/gu, "").replaceAll("\0", "");
