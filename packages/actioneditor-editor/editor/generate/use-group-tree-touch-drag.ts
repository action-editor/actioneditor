"use client";

/**
 * Touch / pen drag for the group tree. Mouse keeps native HTML5 DnD;
 * iOS and Android never fire those events from a finger.
 */

import { useCallback, useRef } from "react";
import {
	GROUP_DROP_ROOT_ID,
	dropTargetFromPoint,
	type GroupDropHint,
	type GroupDropWhere,
} from "@/lib/bulk-generate/group-tree-drag";

const DRAG_SLOP_PX = 8;

export function isFinePointer(e: { pointerType: string }): boolean {
	return e.pointerType === "mouse";
}

export function useGroupTreeTouchDrag(opts: {
	enabled: boolean;
	onDragId: (id: string | null) => void;
	onHint: (hint: GroupDropHint | null) => void;
	onDrop: (sourceId: string, targetId: string, where: GroupDropWhere) => void;
	onExpand?: (id: string) => void;
}) {
	const sourceRef = useRef<string | null>(null);
	const draggingRef = useRef(false);
	const startRef = useRef<{ x: number; y: number } | null>(null);
	const hintRef = useRef<GroupDropHint | null>(null);
	const optsRef = useRef(opts);
	optsRef.current = opts;

	const finish = useCallback((e: React.PointerEvent) => {
		if (isFinePointer(e)) return;
		const source = sourceRef.current;
		const wasDragging = draggingRef.current;
		const hint = hintRef.current;
		sourceRef.current = null;
		draggingRef.current = false;
		startRef.current = null;
		hintRef.current = null;
		if (e.currentTarget.hasPointerCapture(e.pointerId)) {
			e.currentTarget.releasePointerCapture(e.pointerId);
		}
		const { onDragId, onHint, onDrop } = optsRef.current;
		onDragId(null);
		onHint(null);
		if (!wasDragging || !source || !hint) return;
		onDrop(source, hint.id, hint.where);
	}, []);

	const onPointerDown = useCallback(
		(groupId: string) => (e: React.PointerEvent) => {
			if (!optsRef.current.enabled || isFinePointer(e) || e.button !== 0) {
				return;
			}
			e.preventDefault();
			e.currentTarget.setPointerCapture(e.pointerId);
			sourceRef.current = groupId;
			draggingRef.current = false;
			startRef.current = { x: e.clientX, y: e.clientY };
			hintRef.current = null;
		},
		[],
	);

	const onPointerMove = useCallback((e: React.PointerEvent) => {
		if (isFinePointer(e) || !sourceRef.current || !startRef.current) return;
		const dx = e.clientX - startRef.current.x;
		const dy = e.clientY - startRef.current.y;
		if (!draggingRef.current) {
			if (dx * dx + dy * dy < DRAG_SLOP_PX * DRAG_SLOP_PX) return;
			draggingRef.current = true;
			optsRef.current.onDragId(sourceRef.current);
		}
		e.preventDefault();
		const hit = dropTargetFromPoint(e.clientX, e.clientY);
		hintRef.current = hit;
		optsRef.current.onHint(hit);
		if (
			hit &&
			hit.where === "into" &&
			hit.id !== GROUP_DROP_ROOT_ID &&
			hit.id !== sourceRef.current
		) {
			optsRef.current.onExpand?.(hit.id);
		}
	}, []);

	return {
		onPointerDown,
		onPointerMove,
		onPointerUp: finish,
		onPointerCancel: finish,
	};
}
