# Agent installation and configuration guide (`html-preview`)

This file is an installation and configuration runbook for an AI agent running inside Google Antigravity (`Antigravity App v2.34.0+`). Follow the steps below to install, verify, and configure the `html-preview` plugin for the user.

## 1. Prerequisites check

`html-preview` ships prebuilt, zero-dependency bundles under `plugin/` (`plugin/scripts/mcp-server.mjs` and `plugin/assets/viewer.html`). Do not run `npm install` or `npm run build` unless the user explicitly asks to modify the source code.

Verify `git` and `node` (`v20+`) are available. Check whether the `agy` CLI is in `PATH`:

```bash
git --version && node -v
command -v agy && agy --version || true
```

## 2. Clone, validate, and install

Clone the repository into a temporary directory, validate `./plugin` if `agy` is available, and install it into `~/.gemini/config/plugins/html-preview`.

### macOS and Linux

```bash
TMP_DIR="$(mktemp -d)"
git clone --depth 1 https://github.com/purelind/antigravity-html-preview.git "$TMP_DIR/antigravity-html-preview"
cd "$TMP_DIR/antigravity-html-preview"

if command -v agy >/dev/null 2>&1; then
  agy plugin validate --strict ./plugin
  agy plugin install ./plugin
else
  node scripts/install-local.mjs
fi

rm -rf "$TMP_DIR"
```

### Windows (PowerShell)

```powershell
$TmpDir = Join-Path ([System.IO.Path]::GetTempPath()) ("ag-html-preview-" + [guid]::NewGuid().ToString("N"))
git clone --depth 1 https://github.com/purelind/antigravity-html-preview.git $TmpDir
Push-Location $TmpDir

if (Get-Command agy -ErrorAction SilentlyContinue) {
  agy plugin validate --strict ./plugin
  agy plugin install ./plugin
} else {
  node scripts/install-local.mjs
}

Pop-Location
Remove-Item -Recurse -Force $TmpDir
```

> Note on permissions: installing into `~/.gemini/config/plugins/html-preview` writes outside the active project workspace. If your session's outside-workspace file policy is set to `Ask`, Antigravity will prompt the user once to approve the install command.

## 3. Refresh the MCP server

If `ANTIGRAVITY_LS_ADDRESS` and `ANTIGRAVITY_CSRF_TOKEN` are present in your shell environment, ask the running Language Server to load or refresh `html-preview_viewer` immediately:

```bash
if [ -n "${ANTIGRAVITY_CSRF_TOKEN:-}" ]; then
  curl -sf -X POST \
    "http://${ANTIGRAVITY_LS_ADDRESS:-localhost:5387}/exa.language_server_pb.LanguageServerService/RefreshMcpServers" \
    -H "Content-Type: application/json" \
    -H "x-codeium-csrf-token: ${ANTIGRAVITY_CSRF_TOKEN}" \
    -d '{"serverName": "html-preview_viewer"}' || true
fi
```

## 4. Verify and hand back to the user

1. Confirm `~/.gemini/config/plugins/html-preview/plugin.json` exists (or run `agy plugin list` if `agy` is installed).
2. If the user asked for a test link, create a small self-contained `.html` file in the current workspace (or scratch folder) and include a standard clickable `file://` Markdown link such as `[preview-test.html](file:///absolute/path/to/preview-test.html)` in your reply.
3. Include the management link `[HTML Live Preview](customization://html-preview)` so the user can toggle the plugin on or off from Customizations anytime.
4. Remind the user of one UI detail: if an `.html` file was already open as a source-code tab in the right side panel before installation, close that old tab (`Cmd+W` on macOS, `Ctrl+W` on Windows/Linux) and click the `.html` link again so Antigravity opens it with the new viewer.

## 5. Optional configuration (only when requested)

By default, no extra configuration is needed.

- **Custom relative image directories (`HTML_PREVIEW_ROOTS`)**: When an `.html` prototype references relative local images (for example `cards/v1.png`), `html-preview` searches `~/.gemini/antigravity/{worktrees,brain}` and common home project directories (`Projects`, `projects`, `Developer`, `workspace`, `code`, `repos`, `dev`, `Desktop`, `Downloads`). If the user stores prototypes on another volume or custom path (such as `/Volumes/Work` or `D:\Repos`), add an `env` block to `~/.gemini/config/plugins/html-preview/mcp_config.json` and refresh `html-preview_viewer`:
  ```json
  {
    "mcpServers": {
      "viewer": {
        "command": "node",
        "args": ["${PLUGIN_ROOT}/scripts/mcp-server.mjs"],
        "env": {
          "HTML_PREVIEW_ROOTS": "/Volumes/Work/Prototypes"
        }
      }
    }
  }
  ```
  Separate multiple paths with `:` on macOS/Linux or `;` on Windows.
- **Debug telemetry (`HTML_PREVIEW_DEBUG`)**: Off by default (zero filenames or asset paths are written to disk). Set `"HTML_PREVIEW_DEBUG": "1"` in `env` above only when diagnosing a missing relative image path.
- **Disable or uninstall**: Tell the user to open `[HTML Live Preview](customization://html-preview)` to toggle it off or uninstall it from the Antigravity UI, or run `agy plugin uninstall html-preview`.
