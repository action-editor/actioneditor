"use client";

import { useSyncExternalStore } from "react";
import { listOwnModels, noOwnModels, type OwnModel, subscribeOwnModels } from "@/lib/llm/backends/own-models";

/** The models the person added themselves in this browser, followed as the list changes, in another tab too. */
export function useOwnModels(): readonly OwnModel[] {
	return useSyncExternalStore(subscribeOwnModels, listOwnModels, noOwnModels);
}
