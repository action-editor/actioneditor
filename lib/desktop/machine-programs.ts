/**
 * The desktop app's own programs that the editor may hand work to: the
 * language model program (llama-server) and the captions program
 * (whisper.cpp). Each is there only when the page is inside the app and the
 * app has it, and used only when the installed EditorHost says yes
 * (`machine` in packages/editor-host). Null means the work stays in the tab.
 */
import { getEditorHost } from "../../packages/editor-host";
import { type DesktopBridge, desktopBridge } from "./bridge";

export type MachineLlm = NonNullable<DesktopBridge["llm"]>;
export type MachineStt = NonNullable<DesktopBridge["stt"]>;

/** The app's language model program, or null to run models in the tab. */
export function machineLlm(): MachineLlm | null {
	if (!getEditorHost().machine.languageModel) return null;
	return desktopBridge()?.llm ?? null;
}

/** The app's captions program, or null to caption in the tab. */
export function machineStt(): MachineStt | null {
	if (!getEditorHost().machine.captions) return null;
	return desktopBridge()?.stt ?? null;
}
