"""The studio's look: Action Editor's own colours and type, as a Gradio theme.

The values are the editor's (app/theme/colors.css: Radix Colors 3.0.0, MIT, Copyright (c) 2021 Radix; app/theme/tokens.css:
the green brand), the same ones the worker Space's page uses (workers/browser-editor-space/node-direct/panel/theme.ts).
test/space-page-theme.test.ts checks this file against that one, so the two Spaces and the editor stay alike.
"""

import gradio as gr

# Radix steps, light and dark (the same keys and values as RADIX_STEPS in theme.ts).
LIGHT = {
    "--gray-1": "#fcfcfc", "--gray-2": "#f9f9f9", "--gray-3": "#f0f0f0", "--gray-4": "#e8e8e8", "--gray-5": "#e0e0e0",
    "--gray-6": "#d9d9d9", "--gray-7": "#cecece", "--gray-8": "#bbbbbb", "--gray-11": "#646464", "--gray-12": "#202020",
    "--blue-11": "#0d74ce", "--green-3": "#e6f6eb", "--red-11": "#ce2c31",
}
DARK = {
    "--gray-1": "#111111", "--gray-2": "#191919", "--gray-3": "#222222", "--gray-4": "#2a2a2a", "--gray-5": "#313131",
    "--gray-6": "#3a3a3a", "--gray-7": "#484848", "--gray-8": "#606060", "--gray-11": "#b4b4b4", "--gray-12": "#eeeeee",
    "--blue-11": "#70b8ff", "--green-3": "#132d21", "--red-11": "#ff9592",
}
# The editor's brand (BRAND in theme.ts).
BRAND = {"light": {"brand": "#15803d", "contrast": "#ffffff", "text": "#166534"},
         "dark": {"brand": "#22c55e", "contrast": "#000000", "text": "#22c55e"}}

FONT = ["-apple-system", "BlinkMacSystemFont", "Segoe UI", "Roboto", "Helvetica Neue", "system-ui", "sans-serif"]
MONO = ["ui-monospace", "SFMono-Regular", "Menlo", "Consolas", "monospace"]


def theme():
    L, D, B = LIGHT, DARK, BRAND
    return gr.themes.Base(primary_hue=gr.themes.colors.green, secondary_hue=gr.themes.colors.blue,
                          neutral_hue=gr.themes.colors.neutral, font=FONT, font_mono=MONO,
                          radius_size=gr.themes.sizes.radius_md, text_size=gr.themes.sizes.text_md).set(
        body_background_fill="#ffffff", body_background_fill_dark=D["--gray-1"],
        background_fill_primary="#ffffff", background_fill_primary_dark=D["--gray-2"],
        background_fill_secondary=L["--gray-2"], background_fill_secondary_dark=D["--gray-3"],
        block_background_fill="#ffffff", block_background_fill_dark=D["--gray-2"],
        block_label_background_fill=L["--gray-2"], block_label_background_fill_dark=D["--gray-3"],
        border_color_primary=L["--gray-6"], border_color_primary_dark=D["--gray-6"],
        block_border_color=L["--gray-6"], block_border_color_dark=D["--gray-6"],
        input_background_fill="#ffffff", input_background_fill_dark=D["--gray-1"],
        # a 1px outline (the worker page's --field-line): white fields on a white card are otherwise invisible
        input_border_width="1px",
        input_border_color=L["--gray-7"], input_border_color_dark=D["--gray-7"],
        input_border_color_hover=L["--gray-8"], input_border_color_hover_dark=D["--gray-8"],
        input_border_color_focus=B["light"]["brand"], input_border_color_focus_dark=B["dark"]["brand"],
        body_text_color=L["--gray-12"], body_text_color_dark=D["--gray-12"],
        body_text_color_subdued=L["--gray-11"], body_text_color_subdued_dark=D["--gray-11"],
        block_label_text_color=L["--gray-11"], block_label_text_color_dark=D["--gray-11"],
        block_title_text_color=L["--gray-11"], block_title_text_color_dark=D["--gray-11"],
        link_text_color=L["--blue-11"], link_text_color_dark=D["--blue-11"],
        link_text_color_hover=L["--blue-11"], link_text_color_hover_dark=D["--blue-11"],
        link_text_color_visited=L["--blue-11"], link_text_color_visited_dark=D["--blue-11"],
        link_text_color_active=L["--blue-11"], link_text_color_active_dark=D["--blue-11"],
        button_primary_background_fill=B["light"]["brand"], button_primary_background_fill_dark=B["dark"]["brand"],
        button_primary_background_fill_hover=B["light"]["text"], button_primary_background_fill_hover_dark="#4ade80",
        button_primary_border_color=B["light"]["brand"], button_primary_border_color_dark=B["dark"]["brand"],
        button_primary_border_color_hover=B["light"]["text"], button_primary_border_color_hover_dark="#4ade80",
        button_primary_text_color=B["light"]["contrast"], button_primary_text_color_dark=B["dark"]["contrast"],
        button_secondary_background_fill="#ffffff", button_secondary_background_fill_dark=D["--gray-2"],
        button_secondary_background_fill_hover=L["--gray-3"], button_secondary_background_fill_hover_dark=D["--gray-4"],
        button_secondary_border_color=L["--gray-7"], button_secondary_border_color_dark=D["--gray-7"],
        button_secondary_border_color_hover=L["--gray-8"], button_secondary_border_color_hover_dark=D["--gray-8"],
        button_secondary_text_color=L["--gray-12"], button_secondary_text_color_dark=D["--gray-12"],
        color_accent=B["light"]["brand"], color_accent_soft=L["--green-3"], color_accent_soft_dark=D["--green-3"],
        checkbox_border_width="1px", checkbox_border_color=L["--gray-8"], checkbox_border_color_dark=D["--gray-8"],
        checkbox_background_color="#ffffff", checkbox_background_color_dark=D["--gray-1"],
        checkbox_background_color_selected=B["light"]["brand"], checkbox_background_color_selected_dark=B["dark"]["brand"],
        checkbox_border_color_selected=B["light"]["brand"], checkbox_border_color_selected_dark=B["dark"]["brand"],
        slider_color=B["light"]["brand"], slider_color_dark=B["dark"]["brand"],
        loader_color=B["light"]["brand"], loader_color_dark=B["dark"]["brand"],
        block_radius="12px", input_radius="8px", button_large_radius="8px", button_small_radius="6px",
    )


# A visible focus ring in the brand colour (the editor's focus-visible ring), and calmer motion for those who ask.
CSS = f"""
:root {{ --ae-brand: {BRAND["light"]["brand"]}; }}
.dark {{ --ae-brand: {BRAND["dark"]["brand"]}; }}
.gradio-container :focus-visible {{ outline: 2px solid var(--ae-brand) !important; outline-offset: 2px; }}
.gradio-container a {{ text-underline-offset: 2px; }}
@media (prefers-reduced-motion: reduce) {{ .gradio-container * {{ transition: none !important; animation: none !important; }} }}
"""

# Three things Gradio's own markup leaves for assistive technology, mended as the page draws them: the sign-in
# button's avatar has no alt text, the hidden strip Gradio measures overflowing tabs with can still take focus, and
# an empty image box carries aria-label without a role that allows it.
HEAD = """<script>
(() => {
  const mend = (root) => {
    for (const img of root.querySelectorAll('img[src*="/avatar"]:not([alt])')) img.alt = "";
    for (const strip of root.querySelectorAll('.tab-container.visually-hidden[aria-hidden="true"]')) strip.inert = true;
    for (const box of root.querySelectorAll('.empty[aria-label]:not([role])')) box.setAttribute("role", "img");
    // a dropdown's text box is a combobox (an input may not be a listbox); its options keep role="listbox"
    for (const input of root.querySelectorAll('input[role="listbox"]')) input.setAttribute("role", "combobox");
    // an icon beside its own words says nothing more
    for (const img of root.querySelectorAll("footer img[alt]")) {
      if (img.alt && img.parentElement && img.parentElement.textContent.includes(img.alt)) img.alt = "";
    }
  };
  const start = () => { mend(document); new MutationObserver(() => mend(document)).observe(document.body, { childList: true, subtree: true }); };
  if (document.body) start(); else document.addEventListener("DOMContentLoaded", start, { once: true });
})();
</script>"""
