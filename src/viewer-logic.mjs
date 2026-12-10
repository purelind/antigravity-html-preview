/**
 * Pure helper functions for the HTML Live Preview MCP App UI & Server.
 */

export const TRANSPARENT_GIF_DATA_URI =
  "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7";

const UI_STRINGS = {
  zh: {
    lang: "zh",
    htmlLang: "zh-CN",
    defaultTitle: "HTML Preview",
    dirtyTooltip: "有未保存的源码修改",
    modeGroupAria: "视图模式",
    modePreview: "预览",
    modeSplit: "分栏",
    modeSource: "源码",
    viewportAria: "视口宽度",
    viewportAuto: "宽度: 自适应",
    viewportDesktop: "桌面 1440px",
    viewportTablet: "平板 768px",
    viewportMobile: "手机 390px",
    zoomAria: "缩放比例",
    backdropAria: "画布底色",
    backdropAuto: "底色: 跟随",
    backdropDark: "底色: 深色",
    backdropLight: "底色: 浅色",
    reloadLabel: "刷新",
    reloadTitle: "从磁盘重新读取 HTML",
    copyLabel: "复制源码",
    copyTitle: "复制 HTML 源码",
    copiedLabel: "已复制",
    saveLabel: "保存",
    saveTitle: "保存源码修改 (⌘S)",
    savingLabel: "保存中…",
    savedLabel: "已保存",
    linesUnit: "行",
    previewPaneAria: "网页效果预览",
    sourcePaneAria: "HTML 源码",
    sourceEditorAria: "HTML 源码编辑器",
    loadingBanner: "正在加载网页预览…",
    emptyContentsError: "未读取到文件内容（contents 为空）",
    readErrorPrefix: "读取 HTML 文件失败：",
    saveRejectedError: "宿主拒绝写入该文件",
    saveErrorPrefix: "保存失败：",
    connectErrorPrefix: "连接 Antigravity 宿主失败：",
  },
  en: {
    lang: "en",
    htmlLang: "en",
    defaultTitle: "HTML Preview",
    dirtyTooltip: "Unsaved source changes",
    modeGroupAria: "View mode",
    modePreview: "Preview",
    modeSplit: "Split",
    modeSource: "Source",
    viewportAria: "Viewport width",
    viewportAuto: "Auto",
    viewportDesktop: "Desktop 1440px",
    viewportTablet: "Tablet 768px",
    viewportMobile: "Mobile 390px",
    zoomAria: "Zoom scale",
    backdropAria: "Canvas backdrop",
    backdropAuto: "Backdrop: Auto",
    backdropDark: "Backdrop: Dark",
    backdropLight: "Backdrop: Light",
    reloadLabel: "Reload",
    reloadTitle: "Reload HTML from disk",
    copyLabel: "Copy",
    copyTitle: "Copy HTML source",
    copiedLabel: "Copied",
    saveLabel: "Save",
    saveTitle: "Save changes (Cmd/Ctrl+S)",
    savingLabel: "Saving…",
    savedLabel: "Saved",
    linesUnit: "lines",
    previewPaneAria: "HTML Live Preview",
    sourcePaneAria: "HTML Source",
    sourceEditorAria: "HTML Source Editor",
    loadingBanner: "Loading HTML preview…",
    emptyContentsError: "File content is empty",
    readErrorPrefix: "Failed to read HTML file: ",
    saveRejectedError: "Host rejected file write",
    saveErrorPrefix: "Save failed: ",
    connectErrorPrefix: "Failed to connect to Antigravity host: ",
  },
};

/**
 * Returns localized UI strings (`zh` when locale starts with "zh", otherwise `en`).
 */
export function getUiStrings(locale) {
  const isZh = typeof locale === "string" && locale.trim().toLowerCase().startsWith("zh");
  return isZh ? { ...UI_STRINGS.zh } : { ...UI_STRINGS.en };
}

/**
 * Creates a FIFO async concurrency limiter capping simultaneous in-flight tasks.
 * Callable both as `limit(fn)` and `limit.run(fn)`.
 */
export function createConcurrencyLimiter(maxConcurrency = 3) {
  const parsed = Number(maxConcurrency);
  const limit = Number.isFinite(parsed) && parsed >= 1 ? Math.floor(parsed) : 3;
  let active = 0;
  const queue = [];

  const start = (fn, resolve, reject) => {
    active++;
    let taskPromise;
    try {
      taskPromise = Promise.resolve(fn());
    } catch (err) {
      taskPromise = Promise.reject(err);
    }
    taskPromise.then(resolve, reject).finally(() => {
      active--;
      if (queue.length > 0 && active < limit) {
        const next = queue.shift();
        start(next.fn, next.resolve, next.reject);
      }
    });
  };

  const schedule = (fn) =>
    new Promise((resolve, reject) => {
      if (active < limit) {
        start(fn, resolve, reject);
      } else {
        queue.push({ fn, resolve, reject });
      }
    });

  schedule.run = schedule;
  Object.defineProperties(schedule, {
    activeCount: { get: () => active },
    pendingCount: { get: () => queue.length },
    maxConcurrency: { value: limit },
  });
  return schedule;
}

/**
 * Deduplicates concurrent relative-asset requests, caches resolved data URIs,
 * and caps simultaneous RPC sequences at `maxConcurrency` (default 3).
 */
export class AssetHydrationQueue {
  constructor({ maxConcurrency = 3, fetchAsset = null } = {}) {
    this.limit = createConcurrencyLimiter(maxConcurrency);
    this.fetchAsset = fetchAsset;
    this.cache = new Map();
    this.inflight = new Map();
    this._epoch = 0;
  }

  clear() {
    this._epoch++;
    this.cache.clear();
    this.inflight.clear();
  }

  async resolve(relPath, customFetcher = null) {
    if (!relPath || typeof relPath !== "string") return null;
    if (this.cache.has(relPath)) {
      return this.cache.get(relPath);
    }
    if (this.inflight.has(relPath)) {
      return this.inflight.get(relPath);
    }
    const fn = customFetcher || this.fetchAsset;
    if (typeof fn !== "function") {
      throw new Error("AssetHydrationQueue requires a fetchAsset function");
    }
    const epochAtStart = this._epoch;
    const task = this.limit(async () => {
      const dataUri = await fn(relPath);
      if (dataUri && this._epoch === epochAtStart) {
        this.cache.set(relPath, dataUri);
      }
      return dataUri ?? null;
    }).finally(() => {
      if (this.inflight.get(relPath) === task) {
        this.inflight.delete(relPath);
      }
    });

    this.inflight.set(relPath, task);
    return task;
  }
}

const B64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64ToBytes(b64) {
  if (typeof Buffer !== "undefined") {
    return new Uint8Array(Buffer.from(b64, "base64"));
  }
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function bytesToBase64(bytes) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let out = "";
  const len = bytes.length;
  for (let i = 0; i < len; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < len;
    const has2 = i + 2 < len;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const n = (b0 << 16) | (b1 << 8) | b2;
    out +=
      B64_ALPHABET[(n >> 18) & 63] +
      B64_ALPHABET[(n >> 12) & 63] +
      (has1 ? B64_ALPHABET[(n >> 6) & 63] : "=") +
      (has2 ? B64_ALPHABET[n & 63] : "=");
  }
  return out;
}

/**
 * Reassembles an array of base64 chunks into a valid `data:${mime};base64,...` URI.
 * Handles both 3-byte-aligned chunks (direct join) and arbitrary raw byte slices
 * (e.g. 512 KiB chunks whose intermediate base64 chunks carry `=` padding).
 */
export function assembleDataUriFromChunks(mime, b64Chunks) {
  if (!mime || !Array.isArray(b64Chunks) || b64Chunks.length === 0) {
    return null;
  }
  if (b64Chunks.length === 1) {
    return `data:${mime};base64,${b64Chunks[0]}`;
  }
  let needsReencode = false;
  for (let i = 0; i < b64Chunks.length - 1; i++) {
    const chunk = b64Chunks[i];
    if (typeof chunk !== "string") return null;
    if (chunk.endsWith("=") || chunk.length % 4 !== 0) {
      needsReencode = true;
      break;
    }
  }
  if (!needsReencode) {
    return `data:${mime};base64,${b64Chunks.join("")}`;
  }

  const decodedParts = [];
  let totalLength = 0;
  for (const chunk of b64Chunks) {
    if (typeof chunk !== "string") return null;
    const bytes = base64ToBytes(chunk);
    decodedParts.push(bytes);
    totalLength += bytes.length;
  }
  const combined = new Uint8Array(totalLength);
  let offset = 0;
  for (const part of decodedParts) {
    combined.set(part, offset);
    offset += part.length;
  }
  return `data:${mime};base64,${bytesToBase64(combined)}`;
}

export const SANDBOX_SHIM_SCRIPT = `<script data-ag-preview-shim>
(function(){
  function makeMemStorage(){
    var s = Object.create(null);
    return {
      get length(){ return Object.keys(s).length; },
      key: function(i){ return Object.keys(s)[i] ?? null; },
      getItem: function(k){ return Object.prototype.hasOwnProperty.call(s, k) ? s[k] : null; },
      setItem: function(k, v){ s[String(k)] = String(v); },
      removeItem: function(k){ delete s[String(k)]; },
      clear: function(){ s = Object.create(null); }
    };
  }
  try { void window.localStorage.length; } catch (_) {
    try { Object.defineProperty(window, "localStorage", { value: makeMemStorage(), configurable: true }); } catch (_) {}
  }
  try { void window.sessionStorage.length; } catch (_) {
    try { Object.defineProperty(window, "sessionStorage", { value: makeMemStorage(), configurable: true }); } catch (_) {}
  }
  // Prevent SecurityError on history.replaceState / pushState inside about:srcdoc
  try {
    var origReplace = history.replaceState;
    history.replaceState = function(){
      try { return origReplace.apply(this, arguments); } catch (_) {}
    };
    var origPush = history.pushState;
    history.pushState = function(){
      try { return origPush.apply(this, arguments); } catch (_) {}
    };
  } catch (_) {}

  // Bridge relative <img src="..."> requests to parent MCP App viewer for flicker-free data: URI hydration
  var TRANSPARENT_GIF = "${TRANSPARENT_GIF_DATA_URI}";
  var pendingImgs = new Map();
  var reqSeq = 0;
  function isRelativeAsset(src){
    if (!src || typeof src !== "string") return false;
    var t = src.trim();
    if (!t || t === TRANSPARENT_GIF || t.startsWith("data:") || t.startsWith("blob:") || t.startsWith("http://") || t.startsWith("https://") || t.startsWith("//") || t.startsWith("#")) {
      return false;
    }
    return true;
  }
  function requestImgHydration(img){
    var rawAttr = img.getAttribute("src");
    if (!isRelativeAsset(rawAttr)) return;
    if (img.dataset.agResolvedFor === rawAttr) return;
    img.dataset.agResolvedFor = rawAttr;
    img.dataset.agRawSrc = rawAttr;
    img.setAttribute("src", TRANSPARENT_GIF);
    var id = "img_" + (++reqSeq);
    pendingImgs.set(id, { img: img, rawAttr: rawAttr });
    try {
      window.parent.postMessage({ __agPreviewAssetReq: true, id: id, relPath: rawAttr }, "*");
    } catch (_) {}
  }
  window.addEventListener("message", function(e){
    var d = e && e.data;
    if (!d || !d.__agPreviewAssetRes) return;
    var item = pendingImgs.get(d.id);
    if (!item) return;
    pendingImgs.delete(d.id);
    if (item.img.dataset.agRawSrc !== item.rawAttr) return;
    var currentSrc = item.img.getAttribute("src");
    if (currentSrc !== TRANSPARENT_GIF && currentSrc !== item.rawAttr) return;
    if (d.dataUri) {
      item.img.dataset.agResolvedFor = d.dataUri;
      item.img.setAttribute("src", d.dataUri);
      if (item.img.dataset.zoomSrc === item.rawAttr) {
        item.img.dataset.zoomSrc = d.dataUri;
      }
    } else {
      // Restore original relative src on miss so standard broken-image state is visible (agResolvedFor prevents retry loop)
      item.img.setAttribute("src", item.rawAttr);
    }
  });
  function scanImages(root){
    if (!root || !root.querySelectorAll) return;
    var imgs = root.querySelectorAll("img[src]");
    for (var i = 0; i < imgs.length; i++) requestImgHydration(imgs[i]);
  }
  function startObserver(){
    scanImages(document);
    var mo = new MutationObserver(function(muts){
      for (var i = 0; i < muts.length; i++) {
        var m = muts[i];
        if (m.type === "attributes" && m.target && m.target.tagName === "IMG") {
          requestImgHydration(m.target);
        } else if (m.addedNodes) {
          for (var j = 0; j < m.addedNodes.length; j++) {
            var n = m.addedNodes[j];
            if (n && n.tagName === "IMG") requestImgHydration(n);
            else if (n && n.querySelectorAll) scanImages(n);
          }
        }
      }
    });
    if (document.documentElement) {
      mo.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        attributeFilter: ["src"]
      });
    }
  }
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", startObserver);
  } else {
    startObserver();
  }
})();
</script>`;

/**
 * Injects storage, history.replaceState, and relative-image bridge shim into HTML
 * so about:srcdoc renders interactive prototypes cleanly without network iframes.
 */
export function injectSandboxShim(rawHtml) {
  const html = typeof rawHtml === "string" ? rawHtml : String(rawHtml ?? "");
  if (html.includes("data-ag-preview-shim")) {
    return html;
  }
  const headMatch = /<head(\s[^>]*)?>/i.exec(html);
  if (headMatch) {
    const insertIdx = headMatch.index + headMatch[0].length;
    return html.slice(0, insertIdx) + SANDBOX_SHIM_SCRIPT + html.slice(insertIdx);
  }
  const htmlMatch = /<html(\s[^>]*)?>/i.exec(html);
  if (htmlMatch) {
    const insertIdx = htmlMatch.index + htmlMatch[0].length;
    return html.slice(0, insertIdx) + SANDBOX_SHIM_SCRIPT + html.slice(insertIdx);
  }
  return SANDBOX_SHIM_SCRIPT + html;
}

/**
 * Decodes an MCP ReadResourceResult content item (base64 `blob` or UTF-8 `text`)
 * into a UTF-8 JavaScript string without corrupting multi-byte CJK/Emoji characters.
 */
export function decodeResourceContent(contentItem) {
  if (!contentItem || typeof contentItem !== "object") {
    return "";
  }
  if (typeof contentItem.text === "string") {
    return contentItem.text;
  }
  if (typeof contentItem.blob === "string") {
    const cleanB64 = contentItem.blob.replace(/\s+/g, "");
    if (typeof Buffer !== "undefined") {
      return Buffer.from(cleanB64, "base64").toString("utf8");
    }
    const binary = atob(cleanB64);
    const bytes = new Uint8Array(binary.length);
    for (let i = 0; i < binary.length; i++) {
      bytes[i] = binary.charCodeAt(i);
    }
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
  return "";
}

/**
 * Formats byte size into a compact human-readable string (B / KB / MB).
 */
export function formatBytes(bytes) {
  const n = Number(bytes) || 0;
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(2)} MB`;
}

/**
 * Computes inline CSS dimensions for the preview wrapper and iframe
 * given a viewport preset ("auto" | "1440" | "768" | "390") and zoom factor.
 */
export function computeStageGeometry(viewport = "auto", zoom = 1) {
  const z = Number(zoom) > 0 ? Number(zoom) : 1;
  if (viewport === "auto") {
    if (Math.abs(z - 1) < 0.001) {
      return {
        isDeviceCard: false,
        cardStyle: "width:100%;height:100%;",
        frameStyle: "width:100%;height:100%;transform:none;",
      };
    }
    const invPct = (100 / z).toFixed(4);
    return {
      isDeviceCard: false,
      cardStyle: "width:100%;height:100%;overflow:hidden;",
      frameStyle: `width:${invPct}%;height:${invPct}%;transform:scale(${z});transform-origin:0 0;`,
    };
  }

  const px = Number(viewport) || 1440;
  const scaledW = Math.round(px * z);
  const invH = (100 / z).toFixed(4);
  return {
    isDeviceCard: true,
    cardStyle: `width:${scaledW}px;height:100%;overflow:hidden;`,
    frameStyle: `width:${px}px;height:${invH}%;transform:scale(${z});transform-origin:0 0;`,
  };
}

/**
 * Extracts file descriptor `{ name, resourceUri }` from tool input or tool result payload.
 */
export function extractFileDescriptor(payload) {
  if (!payload || typeof payload !== "object") return null;
  const candidate =
    payload?.arguments?.file ??
    payload?.structuredContent?.file ??
    payload?.file ??
    null;
  if (
    candidate &&
    typeof candidate === "object" &&
    typeof candidate.resourceUri === "string" &&
    candidate.resourceUri.length > 0
  ) {
    return {
      name: typeof candidate.name === "string" && candidate.name ? candidate.name : "index.html",
      resourceUri: candidate.resourceUri,
    };
  }
  return null;
}
