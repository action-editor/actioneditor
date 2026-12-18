"use client";

import { useEffect, useRef } from "react";
import { loadYjs } from "./collab-doc";

function collectTextFields(doc: unknown): Record<string, string> {
	const out: Record<string, string> = {};
	const share = (doc as { share?: Map<string, unknown> } | null)?.share;
	if (!share) return out;
	for (const [key, value] of share) {
		if (value && typeof (value as { toString?: () => string }).toString === "function") {
			out[key] = String((value as { toString: () => string }).toString());
		}
	}
	return out;
}

/**
 * The offer's text fields as one Yjs document, held in this page. It starts
 * from the offer's stored snapshot, takes each field's text as it is typed,
 * and hands the whole document back to be saved a moment after the last edit.
 * Nothing is sent to other pages: a teammate sees an edit when their page
 * next reads the offer.
 */
export function useProductLabDoc(opts: {
	offerId: string | null;
	canEdit: boolean;
	snapshotB64?: string | null;
	onText?: (fieldId: string, text: string) => void;
	onFlushSnapshot?: (b64: string, fields: Record<string, string>) => void;
}) {
	const ydocRef = useRef<unknown>(null);
	const flushTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	const snapshotRef = useRef(opts.snapshotB64);
	snapshotRef.current = opts.snapshotB64;
	const canEditRef = useRef(opts.canEdit);
	canEditRef.current = opts.canEdit;
	const onTextRef = useRef(opts.onText);
	onTextRef.current = opts.onText;
	const onFlushRef = useRef(opts.onFlushSnapshot);
	onFlushRef.current = opts.onFlushSnapshot;

	useEffect(() => {
		if (!opts.offerId) return;
		let cancelled = false;

		void loadYjs()
			.then(({ Y }) => {
				if (cancelled) return;
				const doc = new Y.Doc();
				const snap = snapshotRef.current;
				if (snap) {
					try {
						const bin = Uint8Array.from(atob(snap), (c) => c.charCodeAt(0));
						Y.applyUpdate(doc, bin);
					} catch {
						/* ignore bad snapshot */
					}
				}
				ydocRef.current = doc;
				const emitText = () => {
					const fields = collectTextFields(doc);
					for (const [fieldId, text] of Object.entries(fields)) {
						onTextRef.current?.(fieldId, text);
					}
				};
				emitText();
				doc.on("update", () => {
					emitText();
					if (!canEditRef.current) return;
					if (flushTimer.current) clearTimeout(flushTimer.current);
					flushTimer.current = setTimeout(() => {
						const full = Y.encodeStateAsUpdate(doc);
						onFlushRef.current?.(
							btoa(String.fromCharCode(...full)),
							collectTextFields(doc),
						);
					}, 2500);
				});
			})
			.catch(() => {
				/* yjs optional until installed */
			});

		return () => {
			cancelled = true;
			if (flushTimer.current) clearTimeout(flushTimer.current);
			ydocRef.current = null;
		};
	}, [opts.offerId]);

	const setFieldText = (fieldId: string, text: string) => {
		const doc = ydocRef.current as {
			getText?: (k: string) => {
				delete: (i: number, n: number) => void;
				insert: (i: number, t: string) => void;
				length: number;
				toString: () => string;
			};
		} | null;
		if (!doc?.getText || !canEditRef.current) return;
		const ytext = doc.getText(fieldId);
		if (ytext.toString() === text) return;
		ytext.delete(0, ytext.length);
		ytext.insert(0, text);
	};

	return { setFieldText };
}
