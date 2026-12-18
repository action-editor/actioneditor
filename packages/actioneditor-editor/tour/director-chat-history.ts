/**
 * Where the Director box keeps its conversations: the account
 * (`ai_director_chats`, lib/ai-director/hub-chats.ts) when signed in, this
 * browser (services/local-director-chats.ts) for a guest and for the Claude
 * artifact, which runs as one.
 */

import {
	deleteAccountDirectorChat,
	type DirectorChat,
	type DirectorChatMessage,
	type DirectorChatState,
	type DirectorChatSummary,
	listAccountDirectorChats,
	loadAccountDirectorChat,
	saveAccountDirectorChat,
} from "@/lib/ai-director/hub-chats";
import { getEditorHost } from "@/packages/editor-host";
import {
	deleteLocalDirectorChat,
	listLocalDirectorChats,
	loadLocalDirectorChat,
	saveLocalDirectorChat,
} from "../services/local-director-chats";

export interface SavedDirectorChatInput {
	id: string | null;
	title: string;
	messages: DirectorChatMessage[];
	state: DirectorChatState;
}

export function listDirectorChats(): Promise<DirectorChatSummary[]> {
	return !getEditorHost().storage.account ? listLocalDirectorChats() : listAccountDirectorChats();
}

export function loadDirectorChat(id: string): Promise<DirectorChat | null> {
	return !getEditorHost().storage.account ? loadLocalDirectorChat(id) : loadAccountDirectorChat(id);
}

/** Returns the chat's id, or null when it could not be kept. */
export async function saveDirectorChat(chat: SavedDirectorChatInput): Promise<string | null> {
	if (!getEditorHost().storage.account) return saveLocalDirectorChat(chat);
	return saveAccountDirectorChat(chat);
}

export function deleteDirectorChat(id: string): Promise<void> {
	return !getEditorHost().storage.account ? deleteLocalDirectorChat(id) : deleteAccountDirectorChat(id);
}
