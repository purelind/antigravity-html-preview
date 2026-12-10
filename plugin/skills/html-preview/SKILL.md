---
name: html-preview
description: >-
  Guidance for generating single-file interactive HTML prototypes and diagrams
  that open directly in the HTML Live Preview side-panel viewer, or diagnosing
  HTML preview behavior. Use when the user invokes /html-preview or asks about
  HTML side-panel previewing.
---

# HTML Live Preview (`html-preview`)

When `html-preview` is enabled, clicking any `.html` or `.htm` file link in chat
(such as `[index.html](file:///absolute/path/to/index.html)`) or in the Files
tree opens directly in **Preview** mode in the right side panel via the plugin's
`com.google.antigravity/ui` custom file viewer, with toolbar switches for:

- **Preview / Split / Source** views (with copy and local-file save support)
- **Viewport presets** (`Auto`, `Desktop 1440px`, `Tablet 768px`, `Mobile 390px`) and **Zoom** (`50%`–`125%`)
- **Backdrop modes** (`Auto`, `Light`, `Dark`) and one-click **Reload**
- **Bilingual UI** (`en` / `zh` auto-detected from host locale)

## Best Practices When Authoring HTML Prototypes

1. **Self-contained single file**: Inline CSS and JS into a single `.html` file;
   the host file viewer reads the clicked `.html` file via an opaque
   `antigravity-file://` URI. Relative local images (`<img src="cards/...">`)
   next to the `.html` file (up to `10 MiB`) are also hydrated automatically via
   chunked app-only RPCs.
2. **Clickable link in reply**: Always include a standard markdown `file://` link
   (e.g. `[prototype.html](file:///abs/path/prototype.html)`) so the user can
   open the live preview in one click.
