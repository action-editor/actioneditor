import { BrowserAiModelPicker } from "../components/browser-ai/BrowserAiModelPicker";

/**
 * The content-writing model, inline. A thin name over the shared picker
 * (components/browser-ai/BrowserAiModelPicker) for the review rail and the
 * review card, which only ever needed the compact form.
 */
export function ContentWritingModelPicker({
	disabled = false,
	tone = "editor",
}: {
	disabled?: boolean;
	/** `editor` uses pipeline tokens; `surface` matches the light review card. */
	tone?: "editor" | "surface";
}) {
	return <BrowserAiModelPicker scope="contentWriting" variant="compact" tone={tone} disabled={disabled} showLoad={false} />;
}
