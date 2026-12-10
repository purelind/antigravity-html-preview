# html-preview for Antigravity

In the Antigravity desktop app, clicking a `.md` link opens a rendered preview, while clicking an `.html` file in a workspace or git worktree opens raw source code. There is no built-in setting to change that default.

`html-preview` is a small plugin built on Antigravity's public MCP Apps `file` entrypoint (`com.google.antigravity/ui`). Once installed, clicking any `.html` or `.htm` link in chat, the Overview panel, or the file tree opens the rendered page directly in the right side panel.

在 Antigravity 桌面端里，点击 `.md` 会直接渲染预览，但点击工作区或子 Agent Worktree 生成的 `.html` 默认只会打开源码编辑器。这个插件通过官方公开的 `MCP Apps` `file` 接口接管 `.html` / `.htm` 打开动作，点击链接直接在右侧渲染交互页面，顶栏保留一键切回分栏或源码。

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./docs/before-after-dark.png" />
  <source media="(prefers-color-scheme: light)" srcset="./docs/before-after-light.png" />
  <img alt="Before and after enabling html-preview in Antigravity App" src="./docs/before-after-light.png" width="100%" />
</picture>

## Quick install (copy to your Antigravity agent)

Paste this single prompt into an Antigravity conversation and let the agent install and verify it for you:

```text
Read https://raw.githubusercontent.com/purelind/antigravity-html-preview/main/AGENT_INSTALL.md and install the html-preview plugin into my Antigravity setup, then give me a clickable demo .html link to verify the right-panel live preview.
```

中文一键安装提示词（直接复制发给你的 Antigravity 会话）：

```text
请阅读 https://raw.githubusercontent.com/purelind/antigravity-html-preview/main/AGENT_INSTALL.md 并按步骤为我的 Antigravity 安装启用 html-preview 插件，装好后给我一个可点击的测试 .html 链接验证右侧实时预览。
```

## Manual CLI install

`plugin/` ships prebuilt bundles with zero runtime dependencies, so you do not need `npm install` to use it.

With the Antigravity CLI (`Antigravity App v2.34.0+`):

```bash
git clone https://github.com/purelind/antigravity-html-preview.git
cd antigravity-html-preview
agy plugin install ./plugin
```

Without `agy` in `PATH` (copies `./plugin` to `~/.gemini/config/plugins/html-preview` on macOS, Linux, and Windows):

```bash
node scripts/install-local.mjs
```

Note: if an `.html` file is already open as a source tab in the right panel before installation, close that tab (`Cmd+W` / `Ctrl+W`) and click the link again.

## What is in the toolbar

- **Preview / Split / Source.** Opens in Preview by default. Split puts live preview next to an editable source pane (`240ms` debounce). On writable local files, Save (`Cmd+S` / `Ctrl+S`) writes edits back through `com.google.antigravity/resources/write`.
- **Viewport and zoom.** Presets for `Auto`, `1440px`, `768px`, and `390px` at `50%` to `125%` scale, plus `Auto`, `Dark`, and `Light` canvas backdrops. Helpful when inspecting wide desktop prototypes inside a narrow side panel.
- **Relative local images up to 10 MiB.** Antigravity passes custom file viewers an opaque `antigravity-file://` URI without a filesystem path. When a prototype references relative images like `cards/v1.png` or `shots/My%20Card.png`, the server matches the HTML file by exact `SHA-256`, confines lookups with `fs.realpath`, and streams images in `512 KiB` chunks with a 3-request concurrency cap so pages with dozens of Retina PNGs stay under Antigravity's `1 MiB` result limit and `4`-call concurrency ceiling.
- **Bilingual UI (`en` / `zh`).** Reads `hostContext.locale` (falling back to `navigator.language`) and switches labels between English and Chinese automatically.
- **Zero prompt tokens.** Tools using the `file` entrypoint and `visibility: ["app"]` stay hidden from the model, so keeping the plugin enabled adds zero tokens to your conversations.

## Security and privacy defaults

- The preview runs inside `<iframe sandbox="allow-scripts allow-forms allow-modals allow-popups">` via `srcdoc`, deliberately omitting `allow-same-origin`. Previewed HTML runs in an opaque `null` origin and cannot read the parent frame or call MCP endpoints.
- An injected shim catches `SecurityError` on `localStorage`, `sessionStorage`, and `history.replaceState` / `pushState` inside `about:srcdoc` so interactive prototypes do not crash before rendering.
- Relative asset resolution rejects `..` segments, absolute paths, and symlink escapes outside the matched HTML directory.
- Local telemetry in `PLUGIN_DATA/telemetry.json` records aggregate counters only. File names and relative asset paths are omitted unless you opt in with `HTML_PREVIEW_DEBUG=1`.

## Optional environment variables

- `HTML_PREVIEW_ROOTS`: extra directories to search for relative local images, separated by `:` on macOS/Linux or `;` on Windows. By default the server checks `~/.gemini/antigravity/{worktrees,brain}` and common project folders under your home directory (`Projects`, `Developer`, `workspace`, `code`, `repos`, `dev`, `Desktop`, `Downloads`).
- `HTML_PREVIEW_DEBUG=1`: include `fileName` and `relPath` in local `telemetry.json` while troubleshooting path lookups.

## Build and test from source

Requires Node.js 20+.

```bash
npm install
npm run build
npm test
npm run verify
agy plugin validate --strict ./plugin
```

## Uninstall or disable

Toggle **HTML Live Preview** off under **Customizations > Installed** in Antigravity (takes effect immediately without restarting), or remove `~/.gemini/config/plugins/html-preview`.

## License

MIT. See [LICENSE](./LICENSE).
