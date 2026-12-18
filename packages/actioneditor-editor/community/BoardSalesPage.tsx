"use client";

/**
 * A locked board's sales page (../access/SalesPage.tsx), shown while the
 * member's chosen board is one they may not read. Paying reads the boards
 * again, and the open board's threads take this page's place.
 */

import { useCallback } from "react";
import { SalesPage } from "../access/SalesPage";
import { lockedBoard, useCommunityStore } from "./community-store";

export function BoardSalesPage() {
	const board = useCommunityStore(lockedBoard);
	const linked = useCommunityStore((s) => s.linked);
	const selectBoard = useCommunityStore((s) => s.selectBoard);
	const onUnlocked = useCallback(() => {
		void useCommunityStore.getState().load(true);
	}, []);
	if (!board) return null;
	return (
		<SalesPage
			target={`board:${board.id}`}
			title={board.title}
			summary={board.summary}
			source={board.source}
			linked={board.source ? linked[board.source] === true : false}
			onUnlocked={onUnlocked}
			onClose={() => selectBoard(null)}
		/>
	);
}
