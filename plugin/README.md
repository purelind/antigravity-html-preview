# HTML Live Preview

Opens `.html` and `.htm` files directly as rendered web previews in the Antigravity right side panel instead of raw source code.

## Included controls

- **Preview / Split / Source.** Starts in rendered preview mode. Switch to Split or Source anytime, copy HTML in one click, or save edits back to writable local files (`Cmd+S` / `Ctrl+S`).
- **Viewport and zoom.** Test `Auto`, `1440px`, `768px`, and `390px` widths at `50%` to `125%` zoom with `Auto`, `Dark`, or `Light` backdrops.
- **Relative local images.** Loads sibling and subfolder images up to `10 MiB` in `512 KiB` chunks with `realpath` directory confinement and a 3-call concurrency queue.
- **Auto English / Chinese UI.** Follows your Antigravity locale automatically.

## Optional environment variables

- `HTML_PREVIEW_ROOTS`: delimiter-separated (`:` on macOS/Linux, `;` on Windows) extra directories for relative image lookup.
- `HTML_PREVIEW_DEBUG=1`: opt-in filename logging in local `telemetry.json` (off by default).
