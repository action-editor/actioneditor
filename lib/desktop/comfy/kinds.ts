/**
 * Local AI job kinds that code outside the desktop's ComfyUI setup asks about. Kept apart from
 * features.ts, which imports the workflow graphs: the editor's bundle reads these names without
 * pulling the graphs in (the AI Studio export ships no workflow JSON).
 */

/** Qwen Image Edit 2511, chosen with editModel "qwen-edit-2511". */
export const EDIT_2511_KIND = "image_edit_2511";
