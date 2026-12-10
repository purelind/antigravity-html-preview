import {
  App,
  McpUiHostStylesSchema,
  PostMessageTransport,
  applyDocumentTheme,
  applyHostFonts,
  applyHostStyleVariables,
} from "@modelcontextprotocol/ext-apps";
import {
  AssetHydrationQueue,
  assembleDataUriFromChunks,
  computeStageGeometry,
  decodeResourceContent,
  extractFileDescriptor,
  formatBytes,
  getUiStrings,
  injectSandboxShim,
} from "./viewer-logic.mjs";

const PASSTHROUGH_SCHEMA = {
  "~standard": {
    version: 1,
    vendor: "html-preview",
    validate: (value) => ({ value: value ?? {} }),
  },
};

const els = {
  fileName: document.getElementById("file-name"),
  fileMeta: document.getElementById("file-meta"),
  dirtyDot: document.getElementById("dirty-dot"),
  modeGroup: document.getElementById("mode-group"),
  modeButtons: Array.from(document.querySelectorAll("button[data-mode]")),
  viewportGroup: document.getElementById("viewport-group"),
  viewportSelect: document.getElementById("viewport-select"),
  optViewportAuto: document.getElementById("opt-viewport-auto"),
  optViewport1440: document.getElementById("opt-viewport-1440"),
  optViewport768: document.getElementById("opt-viewport-768"),
  optViewport390: document.getElementById("opt-viewport-390"),
  zoomSelect: document.getElementById("zoom-select"),
  backdropSelect: document.getElementById("backdrop-select"),
  optBackdropAuto: document.getElementById("opt-backdrop-auto"),
  optBackdropDark: document.getElementById("opt-backdrop-dark"),
  optBackdropLight: document.getElementById("opt-backdrop-light"),
  btnReload: document.getElementById("btn-reload"),
  btnCopy: document.getElementById("btn-copy"),
  btnSave: document.getElementById("btn-save"),
  workspace: document.getElementById("workspace"),
  previewPane: document.getElementById("preview-pane"),
  previewCard: document.getElementById("preview-card"),
  previewFrame: document.getElementById("preview-frame"),
  sourcePane: document.getElementById("source-pane"),
  sourceEditor: document.getElementById("source-editor"),
  statusBanner: document.getElementById("status-banner"),
};

  const app = new App(
  { name: "HTML Live Preview", version: "1.2.1" },
  {},
  { autoResize: false }
);

const state = {
  file: null,
  loadedUri: null,
  loadingPromise: null,
  originalHtml: "",
  originalBytes: null,
  htmlSha256: null,
  currentHtml: "",
  dirty: false,
  canWrite: false,
  locale: globalThis.navigator?.language || "en",
  mode: "preview", // "preview" | "split" | "source"
  viewport: "auto", // "auto" | "1440" | "768" | "390"
  zoom: 1,
  backdrop: "auto", // "auto" | "light" | "dark"
  copyFeedback: false,
  saveState: "idle", // "idle" | "saving" | "saved"
  debounceTimer: null,
  assetQueue: null,
};

function currentStrings() {
  return getUiStrings(state.locale);
}

async function fetchRelativeAssetChunked(relPath) {
  const targetSha = state.htmlSha256;
  const targetFileName = state.file?.name || "index.html";
  if (!targetSha) return null;

  const first = await app.callServerTool({
    name: "resolve_relative_asset",
    arguments: {
      fileName: targetFileName,
      htmlSha256: targetSha,
      relPath,
      chunkIndex: 0,
    },
  });
  const sc0 = first?.structuredContent;
  if (!sc0 || sc0.hit === false) {
    return sc0?.dataUri ?? null;
  }
  if (typeof sc0.dataUri === "string" && sc0.dataUri && (!sc0.totalChunks || sc0.totalChunks <= 1)) {
    return sc0.dataUri;
  }
  const mime = sc0.mime;
  const totalChunks = Number(sc0.totalChunks) || 1;
  if (!mime || typeof sc0.b64Chunk !== "string") {
    return null;
  }

  const chunks = [sc0.b64Chunk];
  for (let i = 1; i < totalChunks; i++) {
    if (state.htmlSha256 !== targetSha) {
      return null;
    }
    const nextRes = await app.callServerTool({
      name: "resolve_relative_asset",
      arguments: {
        fileName: targetFileName,
        htmlSha256: targetSha,
        relPath,
        chunkIndex: i,
      },
    });
    const sci = nextRes?.structuredContent;
    if (!sci || sci.hit === false || typeof sci.b64Chunk !== "string") {
      return null;
    }
    chunks.push(sci.b64Chunk);
  }
  return assembleDataUriFromChunks(mime, chunks);
}

state.assetQueue = new AssetHydrationQueue({
  maxConcurrency: 3,
  fetchAsset: fetchRelativeAssetChunked,
});

async function sha256Hex(uint8Bytes) {
  try {
    if (globalThis.crypto?.subtle) {
      const digest = await globalThis.crypto.subtle.digest("SHA-256", uint8Bytes);
      return Array.from(new Uint8Array(digest))
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("");
    }
  } catch {}
  return null;
}

function setBanner(text, isError = false) {
  if (!text) {
    els.statusBanner.hidden = true;
    els.statusBanner.textContent = "";
    els.statusBanner.classList.remove("is-error");
    return;
  }
  els.statusBanner.hidden = false;
  els.statusBanner.textContent = text;
  els.statusBanner.classList.toggle("is-error", Boolean(isError));
}

function applySelectOptionLabels(selectEl, labelByValue) {
  if (!selectEl?.options) return;
  for (const opt of Array.from(selectEl.options)) {
    if (Object.prototype.hasOwnProperty.call(labelByValue, opt.value)) {
      opt.textContent = labelByValue[opt.value];
    }
  }
}

function applyI18n() {
  const s = currentStrings();
  if (document.documentElement) {
    document.documentElement.lang = s.htmlLang;
  }

  els.dirtyDot.title = s.dirtyTooltip;
  els.modeGroup.setAttribute("aria-label", s.modeGroupAria);

  const modeLabels = {
    preview: s.modePreview,
    split: s.modeSplit,
    source: s.modeSource,
  };
  for (const btn of els.modeButtons) {
    const label = modeLabels[btn.dataset.mode];
    if (label) btn.textContent = label;
  }

  els.viewportSelect.setAttribute("aria-label", s.viewportAria);
  els.viewportSelect.title = s.viewportAria;
  if (els.optViewportAuto) els.optViewportAuto.textContent = s.viewportAuto;
  if (els.optViewport1440) els.optViewport1440.textContent = s.viewportDesktop;
  if (els.optViewport768) els.optViewport768.textContent = s.viewportTablet;
  if (els.optViewport390) els.optViewport390.textContent = s.viewportMobile;
  applySelectOptionLabels(els.viewportSelect, {
    auto: s.viewportAuto,
    "1440": s.viewportDesktop,
    "768": s.viewportTablet,
    "390": s.viewportMobile,
  });

  els.zoomSelect.setAttribute("aria-label", s.zoomAria);
  els.zoomSelect.title = s.zoomAria;

  els.backdropSelect.setAttribute("aria-label", s.backdropAria);
  els.backdropSelect.title = s.backdropAria;
  if (els.optBackdropAuto) els.optBackdropAuto.textContent = s.backdropAuto;
  if (els.optBackdropDark) els.optBackdropDark.textContent = s.backdropDark;
  if (els.optBackdropLight) els.optBackdropLight.textContent = s.backdropLight;
  applySelectOptionLabels(els.backdropSelect, {
    auto: s.backdropAuto,
    dark: s.backdropDark,
    light: s.backdropLight,
  });

  els.btnReload.textContent = s.reloadLabel;
  els.btnReload.title = s.reloadTitle;

  els.btnCopy.textContent = state.copyFeedback ? s.copiedLabel : s.copyLabel;
  els.btnCopy.title = s.copyTitle;

  if (state.saveState === "saving") {
    els.btnSave.textContent = s.savingLabel;
  } else if (state.saveState === "saved") {
    els.btnSave.textContent = s.savedLabel;
  } else {
    els.btnSave.textContent = s.saveLabel;
  }
  els.btnSave.title = s.saveTitle;

  els.previewPane.setAttribute("aria-label", s.previewPaneAria);
  els.sourcePane.setAttribute("aria-label", s.sourcePaneAria);
  els.sourceEditor.setAttribute("aria-label", s.sourceEditorAria);
}

function syncHostContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
  if (ctx.styles?.css?.fonts) {
    applyHostFonts(ctx.styles.css.fonts);
  }
  if (typeof ctx.locale === "string" && ctx.locale.trim()) {
    state.locale = ctx.locale.trim();
  }
  const writeFlag = Boolean(ctx["com.google.antigravity/resources"]?.write);
  state.canWrite = writeFlag;
  applyI18n();
  updateChrome();
}

function updateChrome() {
  const s = currentStrings();
  const bytes = new TextEncoder().encode(state.currentHtml || "").byteLength;
  const lines = state.currentHtml ? state.currentHtml.split("\n").length : 0;

  els.fileName.textContent = state.file?.name || s.defaultTitle;
  els.fileMeta.textContent = state.currentHtml
    ? `${formatBytes(bytes)} · ${lines} ${s.linesUnit}`
    : "";
  els.dirtyDot.hidden = !state.dirty;

  for (const btn of els.modeButtons) {
    const active = btn.dataset.mode === state.mode;
    btn.classList.toggle("is-active", active);
    btn.setAttribute("aria-pressed", String(active));
  }

  const showPreview = state.mode === "preview" || state.mode === "split";
  const showSource = state.mode === "source" || state.mode === "split";

  els.previewPane.hidden = !showPreview;
  els.sourcePane.hidden = !showSource;
  els.workspace.dataset.mode = state.mode;
  els.viewportGroup.hidden = !showPreview;

  els.previewPane.dataset.backdrop = state.backdrop;
  const geom = computeStageGeometry(state.viewport, state.zoom);
  els.previewPane.classList.toggle("is-device-stage", geom.isDeviceCard);
  els.previewCard.style.cssText = geom.cardStyle;
  els.previewFrame.style.cssText = geom.frameStyle;

  els.btnSave.hidden = !state.canWrite;
  els.btnSave.disabled = state.saveState === "saving" || !state.dirty;
}

/**
 * Renders directly via `<iframe srcdoc>` with injected storage/history/asset-bridge shim.
 * Unlike `src="http://127.0.0.1:..."`, `srcdoc` is never blocked by `frame-src 'none'`,
 * HTTPS Mixed Content, or Chromium Private Network Access inside Antigravity's `ui://` frame.
 */
function renderHtmlIntoFrame(html) {
  const prepared = injectSandboxShim(typeof html === "string" ? html : "");
  els.previewFrame.removeAttribute("src");
  els.previewFrame.srcdoc = prepared;
}

// Forward focus into the previewed prototype so keyboard shortcuts (`1/2/3`, arrows) work immediately
els.previewFrame.addEventListener("load", () => {
  if (state.mode === "preview" && document.activeElement !== els.sourceEditor) {
    try {
      els.previewFrame.contentWindow?.focus?.();
    } catch {}
  }
});

// Handle relative image hydration requests from the sandboxed srcdoc iframe
window.addEventListener("message", async (e) => {
  const d = e?.data;
  if (!d || !d.__agPreviewAssetReq || e.source !== els.previewFrame.contentWindow) {
    return;
  }
  const { id, relPath } = d;
  if (!id || typeof relPath !== "string") return;

  let dataUri = null;
  if (state.htmlSha256) {
    try {
      dataUri = await state.assetQueue.resolve(relPath);
    } catch {
      dataUri = null;
    }
  }

  if (els.previewFrame.contentWindow) {
    els.previewFrame.contentWindow.postMessage(
      { __agPreviewAssetRes: true, id, dataUri: dataUri || null },
      "*"
    );
  }
});

async function loadFileFromHost(fileDesc, { force = false } = {}) {
  if (!fileDesc?.resourceUri) return;
  if (!force && state.loadedUri === fileDesc.resourceUri && state.loadingPromise) {
    return state.loadingPromise;
  }
  if (!force && state.loadedUri === fileDesc.resourceUri && state.originalHtml) {
    return;
  }

  const s = currentStrings();
  state.file = fileDesc;
  state.loadedUri = fileDesc.resourceUri;
  state.assetQueue.clear();
  updateChrome();
  setBanner(s.loadingBanner, false);

  const task = (async () => {
    try {
      const readRes = await app.readServerResource({ uri: fileDesc.resourceUri });
      const firstContent = readRes?.contents?.[0];
      if (!firstContent) {
        throw new Error(currentStrings().emptyContentsError);
      }
      const html = decodeResourceContent(firstContent);
      const utf8Bytes = new TextEncoder().encode(html);
      state.originalBytes = utf8Bytes;
      state.htmlSha256 = await sha256Hex(utf8Bytes);
      state.originalHtml = html;
      state.currentHtml = html;
      state.dirty = false;
      els.sourceEditor.value = html;
      updateChrome();
      renderHtmlIntoFrame(html);
      setBanner("", false);
    } catch (err) {
      setBanner(
        `${currentStrings().readErrorPrefix}${err instanceof Error ? err.message : String(err)}`,
        true
      );
    } finally {
      state.loadingPromise = null;
    }
  })();

  state.loadingPromise = task;
  return task;
}

// Bind UI events
for (const btn of els.modeButtons) {
  btn.addEventListener("click", () => {
    state.mode = btn.dataset.mode || "preview";
    updateChrome();
  });
}

els.viewportSelect.addEventListener("change", () => {
  state.viewport = els.viewportSelect.value;
  updateChrome();
});

els.zoomSelect.addEventListener("change", () => {
  state.zoom = Number(els.zoomSelect.value) || 1;
  updateChrome();
});

els.backdropSelect.addEventListener("change", () => {
  state.backdrop = els.backdropSelect.value;
  updateChrome();
});

els.btnReload.addEventListener("click", async () => {
  if (!state.file?.resourceUri) return;
  await loadFileFromHost(state.file, { force: true });
});

els.btnCopy.addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(state.currentHtml || "");
  } catch {
    const prevHidden = els.sourcePane.hidden;
    els.sourcePane.hidden = false;
    els.sourceEditor.select();
    document.execCommand("copy");
    els.sourcePane.hidden = prevHidden;
  }
  state.copyFeedback = true;
  applyI18n();
  setTimeout(() => {
    state.copyFeedback = false;
    applyI18n();
  }, 1400);
});

els.sourceEditor.addEventListener("input", () => {
  state.currentHtml = els.sourceEditor.value;
  state.dirty = state.currentHtml !== state.originalHtml;
  updateChrome();

  if (state.debounceTimer) clearTimeout(state.debounceTimer);
  state.debounceTimer = setTimeout(() => {
    if (state.mode === "split" || state.mode === "preview") {
      renderHtmlIntoFrame(state.currentHtml);
    }
  }, 240);
});

els.btnSave.addEventListener("click", async () => {
  if (!state.canWrite || !state.file?.resourceUri || !state.dirty) return;
  state.saveState = "saving";
  applyI18n();
  updateChrome();
  try {
    const res = await app.request(
      {
        method: "com.google.antigravity/resources/write",
        params: {
          uri: state.file.resourceUri,
          text: state.currentHtml,
        },
      },
      PASSTHROUGH_SCHEMA
    );
    if (res?.isError) {
      throw new Error(currentStrings().saveRejectedError);
    }
    state.originalHtml = state.currentHtml;
    state.htmlSha256 = await sha256Hex(new TextEncoder().encode(state.currentHtml));
    state.dirty = false;
    state.saveState = "saved";
    applyI18n();
    updateChrome();
    renderHtmlIntoFrame(state.currentHtml);
    setTimeout(() => {
      state.saveState = "idle";
      applyI18n();
      updateChrome();
    }, 1200);
  } catch (err) {
    state.saveState = "idle";
    applyI18n();
    updateChrome();
    setBanner(
      `${currentStrings().saveErrorPrefix}${err instanceof Error ? err.message : String(err)}`,
      true
    );
  }
});

window.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
    if (state.canWrite && state.dirty) {
      e.preventDefault();
      els.btnSave.click();
    }
  }
});

// Register MCP App lifecycle handlers BEFORE app.connect()
let pendingFileBeforeConnect = null;

app.addEventListener("toolinput", (params) => {
  const fileDesc = extractFileDescriptor(params);
  if (!fileDesc) return;
  if (!app.getHostContext()) {
    pendingFileBeforeConnect = fileDesc;
    return;
  }
  void loadFileFromHost(fileDesc);
});

app.addEventListener("toolresult", (params) => {
  const fileDesc = extractFileDescriptor(params);
  if (!fileDesc) return;
  void loadFileFromHost(fileDesc);
});

app.addEventListener("hostcontextchanged", (ctx) => {
  syncHostContext(ctx);
});

function sanitizeHostContextStyles(ctx) {
  if (!ctx || typeof ctx !== "object" || !ctx.styles?.variables) return ctx;
  const rawVars = ctx.styles.variables;
  // Apply all raw CSS variables (including any Antigravity-specific custom tokens) directly
  applyHostStyleVariables(rawVars);
  // Filter variables for ext-apps@2.0.4 strict McpUiStyleVariableKey union schema
  const parsed = McpUiHostStylesSchema.safeParse(ctx.styles);
  if (parsed.success) return ctx;
  const cleanVars = {};
  for (const [k, v] of Object.entries(rawVars)) {
    if (McpUiHostStylesSchema.safeParse({ variables: { [k]: v } }).success) {
      cleanVars[k] = v;
    }
  }
  return {
    ...ctx,
    styles: {
      ...ctx.styles,
      variables: cleanVars,
    },
  };
}

function createResilientTransport() {
  const inner = new PostMessageTransport(window.parent, window.parent);
  return {
    start: () => inner.start(),
    send: (msg, opts) => inner.send(msg, opts),
    close: () => inner.close(),
    get onclose() {
      return inner.onclose;
    },
    set onclose(fn) {
      inner.onclose = fn;
    },
    get onerror() {
      return inner.onerror;
    },
    set onerror(fn) {
      inner.onerror = fn;
    },
    get onmessage() {
      return inner.onmessage;
    },
    set onmessage(fn) {
      if (!fn) {
        inner.onmessage = undefined;
        return;
      }
      inner.onmessage = (msg) => {
        if (msg && typeof msg === "object") {
          if (msg.result?.hostContext) {
            msg = {
              ...msg,
              result: {
                ...msg.result,
                hostContext: sanitizeHostContextStyles(msg.result.hostContext),
              },
            };
          } else if (
            msg.method === "ui/notifications/host-context-changed" &&
            msg.params
          ) {
            msg = {
              ...msg,
              params: sanitizeHostContextStyles(msg.params),
            };
          }
        }
        fn(msg);
      };
    },
  };
}

async function boot() {
  applyI18n();
  updateChrome();
  try {
    await app.connect(createResilientTransport());
    const ctx = app.getHostContext();
    syncHostContext(ctx);
    // Fallback check in case file descriptor was attached on hostContext or arrived early
    const ctxFile = extractFileDescriptor(ctx);
    const initialFile = pendingFileBeforeConnect || ctxFile;
    pendingFileBeforeConnect = null;
    if (initialFile) {
      await loadFileFromHost(initialFile);
    }
  } catch (err) {
    setBanner(
      `${currentStrings().connectErrorPrefix}${err instanceof Error ? err.message : String(err)}`,
      true
    );
  }
}

void boot();
