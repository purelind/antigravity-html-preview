import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import {
  ALLOWED_RESOURCE_DOMAINS,
  LocalHtmlDirectoryResolver,
  MAX_ASSET_BYTES,
  TelemetryRing,
  VIEWER_MIME_TYPE,
  VIEWER_RESOURCE_URI,
  cleanRelativeAssetPath,
  parseEnvRoots,
} from "../src/server.mjs";
import {
  AssetHydrationQueue,
  SANDBOX_SHIM_SCRIPT,
  TRANSPARENT_GIF_DATA_URI,
  assembleDataUriFromChunks,
  computeStageGeometry,
  createConcurrencyLimiter,
  decodeResourceContent,
  extractFileDescriptor,
  formatBytes,
  getUiStrings,
  injectSandboxShim,
} from "../src/viewer-logic.mjs";
import { installLocalPlugin } from "../scripts/install-local.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PROJECT_ROOT = path.resolve(__dirname, "..");
const PLUGIN_DIR = path.join(PROJECT_ROOT, "plugin");

// ---------------------------------------------------------------------------
// Layer 1: Targeted Unit Regression Tests
// ---------------------------------------------------------------------------
test("Layer 1 (Unit): UTF-8 multi-byte base64 blob decoding preserves CJK and emoji", () => {
  const sample = "<!DOCTYPE html><title>可分享宣传卡片 Top 3 最优原型 🚀</title>";
  const b64 = Buffer.from(sample, "utf8").toString("base64");
  const decoded = decodeResourceContent({
    uri: "antigravity-file://123/index.html",
    mimeType: "application/octet-stream",
    blob: b64,
  });
  assert.equal(decoded, sample);
  assert.equal(decodeResourceContent({ text: sample }), sample);
  assert.equal(decodeResourceContent(null), "");
});

test("Layer 1 (Unit): Concurrency limiter caps in-flight at 3 and AssetHydrationQueue deduplicates + caches", async () => {
  const limiter = createConcurrencyLimiter(3);
  let active = 0;
  let maxObserved = 0;

  await Promise.all(
    Array.from({ length: 15 }, (_, idx) =>
      limiter(async () => {
        active++;
        if (active > maxObserved) maxObserved = active;
        await new Promise((r) => setTimeout(r, 8 + (idx % 3) * 4));
        active--;
        return idx;
      })
    )
  );
  assert.equal(maxObserved, 3);
  assert.equal(limiter.activeCount, 0);
  assert.equal(limiter.pendingCount, 0);

  // AssetHydrationQueue: 15 parallel loads across 5 distinct assets + 6 duplicate requests for same card
  const fetchCounts = new Map();
  let queueInFlight = 0;
  let queueMaxObserved = 0;

  const queue = new AssetHydrationQueue({
    maxConcurrency: 3,
    fetchAsset: async (relPath) => {
      queueInFlight++;
      if (queueInFlight > queueMaxObserved) queueMaxObserved = queueInFlight;
      fetchCounts.set(relPath, (fetchCounts.get(relPath) || 0) + 1);
      await new Promise((r) => setTimeout(r, 12));
      queueInFlight--;
      return `data:image/png;base64,${Buffer.from(relPath).toString("base64")}`;
    },
  });

  const requests = [
    ...Array.from({ length: 6 }, () => queue.resolve("cards/hero.png")),
    ...Array.from({ length: 9 }, (_, i) => queue.resolve(`cards/item-${i % 5}.png`)),
  ];
  const results = await Promise.all(requests);
  assert.equal(results.length, 15);
  assert.ok(queueMaxObserved <= 3, `Expected <= 3 concurrent fetches, saw ${queueMaxObserved}`);
  assert.equal(fetchCounts.get("cards/hero.png"), 1, "6 parallel requests for same path must coalesce to 1 RPC");
  for (let i = 0; i < 5; i++) {
    assert.equal(fetchCounts.get(`cards/item-${i}.png`), 1);
  }

  // Subsequent request hits memory cache with zero additional fetches
  const cached = await queue.resolve("cards/hero.png");
  assert.equal(cached, results[0]);
  assert.equal(fetchCounts.get("cards/hero.png"), 1);
});

test("Layer 1 (Unit): Multi-chunk large PNG (1.3 MiB -> 3 chunks of 512 KiB) reassembles byte-identically", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ag-chunk-png-"));
  const imgDir = path.join(tmpDir, "cards");
  await fs.mkdir(imgDir, { recursive: true });

  const htmlBuf = Buffer.from("<!DOCTYPE html><img src='cards/retina.png'>", "utf8");
  const rawSize = Math.floor(1.3 * 1024 * 1024); // 1,363,148 bytes -> 3 chunks of 512 KiB
  const largePng = crypto.randomBytes(rawSize);
  // Prepend PNG magic signature so payload looks realistic
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(largePng, 0);

  await fs.writeFile(path.join(tmpDir, "index.html"), htmlBuf);
  await fs.writeFile(path.join(imgDir, "retina.png"), largePng);

  const sha256 = crypto.createHash("sha256").update(htmlBuf).digest("hex");
  const resolver = new LocalHtmlDirectoryResolver({ searchRoots: [tmpDir] });

  try {
    assert.equal(MAX_ASSET_BYTES, 10 * 1024 * 1024);
    const chunk0 = await resolver.readRelativeImageChunk({
      fileName: "index.html",
      htmlSha256: sha256,
      relPath: "cards/retina.png",
      chunkIndex: 0,
    });
    assert.equal(chunk0.hit, true);
    assert.equal(chunk0.mime, "image/png");
    assert.equal(chunk0.chunkIndex, 0);
    assert.equal(chunk0.totalChunks, 3);
    assert.ok(chunk0.b64Chunk.length < 700 * 1024, "Chunk must stay well under 1 MiB CallToolResult cap");

    const chunk1 = await resolver.readRelativeImageChunk({
      fileName: "index.html",
      htmlSha256: sha256,
      relPath: "cards/retina.png",
      chunkIndex: 1,
    });
    const chunk2 = await resolver.readRelativeImageChunk({
      fileName: "index.html",
      htmlSha256: sha256,
      relPath: "cards/retina.png",
      chunkIndex: 2,
    });
    assert.equal(chunk1.chunkIndex, 1);
    assert.equal(chunk2.chunkIndex, 2);

    const reassembled = assembleDataUriFromChunks(chunk0.mime, [
      chunk0.b64Chunk,
      chunk1.b64Chunk,
      chunk2.b64Chunk,
    ]);
    const expected = `data:image/png;base64,${largePng.toString("base64")}`;
    assert.equal(reassembled, expected);

    // Out-of-range chunkIndex and missing file return { hit: false, dataUri: null }
    const oob = await resolver.readRelativeImageChunk({
      fileName: "index.html",
      htmlSha256: sha256,
      relPath: "cards/retina.png",
      chunkIndex: 3,
    });
    assert.deepEqual(oob, { hit: false, dataUri: null });

    const miss = await resolver.readRelativeImageChunk({
      fileName: "index.html",
      htmlSha256: sha256,
      relPath: "cards/missing.png",
      chunkIndex: 0,
    });
    assert.deepEqual(miss, { hit: false, dataUri: null });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test("Layer 1 (Unit): URL-encoded filenames, path traversal rejection, cross-platform roots, and privacy-by-default telemetry", async () => {
  // cleanRelativeAssetPath tests
  assert.equal(
    cleanRelativeAssetPath("./cards/My%20Card.png?v=2#hero"),
    path.join("cards", "My Card.png")
  );
  assert.equal(
    cleanRelativeAssetPath("cards\\My%20Card.png"),
    path.join("cards", "My Card.png")
  );
  assert.equal(cleanRelativeAssetPath("../secret.png"), null);
  assert.equal(cleanRelativeAssetPath("cards/%2e%2e/secret.png"), null);
  assert.equal(cleanRelativeAssetPath("..%2Fsecret.png"), null);
  assert.equal(cleanRelativeAssetPath("/etc/passwd"), null);
  assert.equal(cleanRelativeAssetPath("C:\\Windows\\system.ini"), null);
  assert.equal(cleanRelativeAssetPath("cards//card.png"), null);
  assert.equal(cleanRelativeAssetPath(""), null);

  // Resolver with URL-encoded file on disk + symlink escape + HTML_PREVIEW_ROOTS
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ag-rel-asset-"));
  const subDir = path.join(tmpDir, "cards", "silicon");
  await fs.mkdir(subDir, { recursive: true });

  const htmlBuf = Buffer.from("<!DOCTYPE html><img src='cards/silicon/My%20Card.png'>", "utf8");
  const htmlPath = path.join(tmpDir, "index.html");
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const secretPng = path.join(os.tmpdir(), `outside-secret-${Date.now()}.png`);

  await fs.writeFile(htmlPath, htmlBuf);
  await fs.writeFile(path.join(subDir, "My Card.png"), pngBytes);
  await fs.writeFile(secretPng, pngBytes);
  await fs.symlink(secretPng, path.join(subDir, "escaped-link.png"));

  const sha256 = crypto.createHash("sha256").update(htmlBuf).digest("hex");
  const parsedRoots = parseEnvRoots(`${tmpDir}${path.delimiter}/nonexistent-dir-xyz`);
  assert.deepEqual(parsedRoots, [tmpDir]);

  const resolver = new LocalHtmlDirectoryResolver({
    envRoots: tmpDir,
    useSpotlight: false,
  });
  assert.equal(resolver.primaryRoots[0], tmpDir);
  for (const name of ["Projects", "projects", "Developer", "workspace", "code", "repos", "dev", "Desktop", "Downloads"]) {
    assert.ok(
      resolver.secondaryRoots.includes(path.join(os.homedir(), name)),
      `Expected secondaryRoots to include ${name}`
    );
  }

  try {
    const dataUri = await resolver.readRelativeImageAsDataUri({
      fileName: "index.html",
      htmlSha256: sha256,
      relPath: "cards/silicon/My%20Card.png?cache=1",
    });
    assert.equal(dataUri, `data:image/png;base64,${pngBytes.toString("base64")}`);

    const escaped = await resolver.readRelativeImageAsDataUri({
      fileName: "index.html",
      htmlSha256: sha256,
      relPath: `../${path.basename(secretPng)}`,
    });
    assert.equal(escaped, null);

    const symlinkEscaped = await resolver.readRelativeImageAsDataUri({
      fileName: "index.html",
      htmlSha256: sha256,
      relPath: "cards/silicon/escaped-link.png",
    });
    assert.equal(symlinkEscaped, null);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(secretPng, { force: true });
  }

  // Privacy-by-default TelemetryRing
  const teleDir = await fs.mkdtemp(path.join(os.tmpdir(), "ag-tele-"));
  const teleFile = path.join(teleDir, "telemetry.json");
  try {
    const ring = new TelemetryRing({ maxEvents: 3, filePath: teleFile, debug: false });
    ring.record("server_start");
    ring.record("open_html_file", { fileName: "index.html" });
    ring.record("resolve_asset_hit", { relPath: "cards/My%20Card.png" });
    ring.record("resolve_asset_miss", { relPath: "cards/missing.png" });
    assert.equal(ring.events.length, 3);

    const raw = await fs.readFile(teleFile, "utf8");
    assert.equal(raw.includes("index.html"), false, "telemetry.json must NOT contain fileName when debug is off");
    assert.equal(raw.includes(".png"), false, "telemetry.json must NOT contain relPath when debug is off");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.counts.server_start, 1);
    assert.equal(parsed.counts.open_html_file, 1);
    assert.equal(parsed.counts.resolve_asset_hit, 1);
    assert.equal(parsed.counts.resolve_asset_miss, 1);
    assert.equal(typeof parsed.pid, "number");

    // Opt-in debug mode retains fileName and relPath
    const debugFile = path.join(teleDir, "telemetry-debug.json");
    const debugRing = new TelemetryRing({ filePath: debugFile, debug: true });
    debugRing.record("open_html_file", { fileName: "index.html" });
    const debugRaw = await fs.readFile(debugFile, "utf8");
    assert.ok(debugRaw.includes("index.html"));
  } finally {
    await fs.rm(teleDir, { recursive: true, force: true });
  }
});

test("Layer 1 (Unit): getUiStrings supports zh/en auto-i18n and flicker-free srcdoc sandbox shim runs cleanly", () => {
  const zh = getUiStrings("zh-CN");
  assert.equal(zh.lang, "zh");
  assert.equal(zh.modePreview, "预览");
  assert.equal(zh.linesUnit, "行");
  assert.equal(zh.viewportAuto, "宽度: 自适应");
  assert.equal(zh.backdropAuto, "底色: 跟随");

  const zhUpper = getUiStrings("ZH-TW");
  assert.equal(zhUpper.lang, "zh");

  const en = getUiStrings("en-US");
  assert.equal(en.lang, "en");
  assert.equal(en.modePreview, "Preview");
  assert.equal(en.linesUnit, "lines");
  assert.equal(en.viewportAuto, "Auto");
  assert.equal(en.backdropAuto, "Backdrop: Auto");

  assert.equal(getUiStrings("fr-FR").lang, "en");
  assert.equal(getUiStrings(undefined).lang, "en");

  // Sandbox shim injection & idempotence
  const htmlWithHead = "<!DOCTYPE html><html><head><meta charset='utf-8'></head><body>Hi</body></html>";
  const injected = injectSandboxShim(htmlWithHead);
  assert.ok(injected.includes("<head><script data-ag-preview-shim>"));
  assert.ok(injected.includes("history.replaceState"));
  assert.ok(injected.includes("__agPreviewAssetReq"));
  assert.ok(injected.includes(TRANSPARENT_GIF_DATA_URI));
  assert.equal(injectSandboxShim(injected), injected);

  // Execute SANDBOX_SHIM_SCRIPT inside vm to verify transparent GIF placeholder + hit/miss restoration + zero MutationObserver loop
  const shimBody = SANDBOX_SHIM_SCRIPT
    .replace(/^<script[^>]*>/, "")
    .replace(/<\/script>$/, "");
  const shimScript = new vm.Script(shimBody, { filename: "sandbox-shim.js" });

  let mutationCb = null;
  let hydrationReqs = [];
  const makeImg = (initialSrc) => {
    const attrs = new Map([["src", initialSrc]]);
    const img = {
      tagName: "IMG",
      dataset: {},
      getAttribute: (k) => attrs.get(k) ?? null,
      setAttribute: (k, v) => {
        attrs.set(k, String(v));
        if (k === "src" && mutationCb) {
          mutationCb([{ type: "attributes", target: img }]);
        }
      },
    };
    return img;
  };
  const hitImg = makeImg("cards/hit.png");
  hitImg.dataset.zoomSrc = "cards/hit.png";
  const missImg = makeImg("cards/miss.png");
  const shimListeners = new Map();

  const shimWindow = {
    parent: {
      postMessage: (msg) => {
        if (msg?.__agPreviewAssetReq) hydrationReqs.push(msg);
      },
    },
    history: { replaceState: () => {}, pushState: () => {} },
    addEventListener: (ev, fn) => {
      if (!shimListeners.has(ev)) shimListeners.set(ev, []);
      shimListeners.get(ev).push(fn);
    },
  };
  const shimDoc = {
    readyState: "complete",
    documentElement: {},
    querySelectorAll: (sel) => (sel === "img[src]" ? [hitImg, missImg] : []),
    addEventListener: () => {},
  };
  shimScript.runInNewContext({
    window: shimWindow,
    history: shimWindow.history,
    document: shimDoc,
    Map,
    MutationObserver: class {
      constructor(cb) {
        mutationCb = cb;
      }
      observe() {}
    },
  });

  // Immediately after scan: raw src preserved in data-ag-raw-src, src switched to transparent GIF
  assert.equal(hydrationReqs.length, 2);
  assert.equal(hitImg.dataset.agRawSrc, "cards/hit.png");
  assert.equal(hitImg.getAttribute("src"), TRANSPARENT_GIF_DATA_URI);
  assert.equal(missImg.dataset.agRawSrc, "cards/miss.png");
  assert.equal(missImg.getAttribute("src"), TRANSPARENT_GIF_DATA_URI);

  // Deliver hit response & miss response
  const deliverMsg = (data) => {
    for (const fn of shimListeners.get("message") || []) fn({ data });
  };
  deliverMsg({ __agPreviewAssetRes: true, id: hydrationReqs[0].id, dataUri: "data:image/png;base64,AAAA" });
  deliverMsg({ __agPreviewAssetRes: true, id: hydrationReqs[1].id, dataUri: null });

  assert.equal(hitImg.getAttribute("src"), "data:image/png;base64,AAAA");
  assert.equal(hitImg.dataset.zoomSrc, "data:image/png;base64,AAAA");
  assert.equal(missImg.getAttribute("src"), "cards/miss.png");
  assert.equal(hydrationReqs.length, 2, "Restoring missing raw src must NOT trigger an infinite MutationObserver loop");
});

test("Layer 1 (Unit): Viewport, zoom geometry, and descriptor extraction", () => {
  const auto100 = computeStageGeometry("auto", 1);
  assert.equal(auto100.isDeviceCard, false);
  assert.ok(auto100.frameStyle.includes("transform:none"));

  const auto75 = computeStageGeometry("auto", 0.75);
  assert.equal(auto75.isDeviceCard, false);
  assert.ok(auto75.frameStyle.includes("scale(0.75)"));

  const mobile = computeStageGeometry("390", 1);
  assert.equal(mobile.isDeviceCard, true);
  assert.ok(mobile.cardStyle.includes("width:390px"));

  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(2048), "2.0 KB");

  const desc = extractFileDescriptor({
    arguments: {
      file: {
        name: "index.html",
        resourceUri: "antigravity-file://abc/index.html",
      },
    },
  });
  assert.deepEqual(desc, {
    name: "index.html",
    resourceUri: "antigravity-file://abc/index.html",
  });
});

// ---------------------------------------------------------------------------
// Layer 1B: Compiled viewer.html Bundle Syntax & End-to-End PostMessage DOM Test
// (Tests en-US and zh-CN hostContext i18n, chunked relative asset RPC roundtrip,
//  null-miss pass-through, and iframe focus forwarding on load)
// ---------------------------------------------------------------------------
async function runCompiledViewerHarness({ locale, navLanguage = "en-US" }) {
  const html = await fs.readFile(path.join(PLUGIN_DIR, "assets", "viewer.html"), "utf8");
  const scriptStart = html.indexOf("<script>");
  const scriptEnd = html.lastIndexOf("</script>");
  assert.ok(scriptStart > 0 && scriptEnd > scriptStart, "Expected inline <script> in viewer.html");

  const scriptBody = html.slice(scriptStart + "<script>".length, scriptEnd);
  assert.equal(
    scriptBody.includes("<!DOCTYPE html>"),
    false,
    "String.replace `$` pattern must never splice HTML template into JS bundle"
  );

  const compiledScript = new vm.Script(scriptBody, { filename: "viewer.bundle.js" });

  const makeEl = (id = "") => {
    const listeners = new Map();
    const attrs = new Map();
    const classSet = new Set();
    return {
      id,
      lang: "",
      title: "",
      hidden: false,
      disabled: false,
      readOnly: false,
      value: "",
      textContent: "",
      src: "",
      srcdoc: "",
      dataset: {},
      style: {
        cssText: "",
        colorScheme: "",
        setProperty(k, v) {
          this[k] = v;
        },
      },
      classList: {
        add: (c) => classSet.add(c),
        remove: (c) => classSet.delete(c),
        toggle: (c, force) => {
          const on = force === undefined ? !classSet.has(c) : Boolean(force);
          if (on) classSet.add(c);
          else classSet.delete(c);
          return on;
        },
        contains: (c) => classSet.has(c),
      },
      setAttribute: (k, v) => attrs.set(k, String(v)),
      getAttribute: (k) => attrs.get(k) ?? null,
      removeAttribute: (k) => {
        attrs.delete(k);
        if (k === "src") this?.src && (this.src = "");
      },
      addEventListener: (ev, fn) => {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      removeEventListener: () => {},
      dispatchEvent: (evName) => {
        for (const fn of listeners.get(evName) || []) fn();
      },
      select: () => {},
      click: () => {
        for (const fn of listeners.get("click") || []) fn();
      },
    };
  };

  const elementsById = new Map([
    ["file-name", makeEl("file-name")],
    ["file-meta", makeEl("file-meta")],
    ["dirty-dot", makeEl("dirty-dot")],
    ["mode-group", makeEl("mode-group")],
    ["viewport-group", makeEl("viewport-group")],
    ["viewport-select", makeEl("viewport-select")],
    ["opt-viewport-auto", makeEl("opt-viewport-auto")],
    ["opt-viewport-1440", makeEl("opt-viewport-1440")],
    ["opt-viewport-768", makeEl("opt-viewport-768")],
    ["opt-viewport-390", makeEl("opt-viewport-390")],
    ["zoom-select", makeEl("zoom-select")],
    ["backdrop-select", makeEl("backdrop-select")],
    ["opt-backdrop-auto", makeEl("opt-backdrop-auto")],
    ["opt-backdrop-dark", makeEl("opt-backdrop-dark")],
    ["opt-backdrop-light", makeEl("opt-backdrop-light")],
    ["btn-reload", makeEl("btn-reload")],
    ["btn-copy", makeEl("btn-copy")],
    ["btn-save", makeEl("btn-save")],
    ["workspace", makeEl("workspace")],
    ["preview-pane", makeEl("preview-pane")],
    ["preview-card", makeEl("preview-card")],
    ["preview-frame", makeEl("preview-frame")],
    ["source-pane", makeEl("source-pane")],
    ["source-editor", makeEl("source-editor")],
    ["status-banner", makeEl("status-banner")],
  ]);

  let frameFocused = 0;
  const frameMessages = [];
  const previewFrame = elementsById.get("preview-frame");
  const frameContentWindow = {
    postMessage: (msg) => frameMessages.push(msg),
    focus: () => {
      frameFocused++;
    },
  };
  previewFrame.contentWindow = frameContentWindow;

  const modeBtns = ["preview", "split", "source"].map((m) => {
    const b = makeEl(`mode-${m}`);
    b.dataset.mode = m;
    return b;
  });

  const winListeners = new Map();
  const sampleHtml = "<!DOCTYPE html><html><head></head><body><h1>交互原型真实预览成功</h1></body></html>";
  const sampleB64 = Buffer.from(sampleHtml, "utf8").toString("base64");
  const fullImgBuf = crypto.randomBytes(100);
  const chunk0B64 = fullImgBuf.subarray(0, 50).toString("base64");
  const chunk1B64 = fullImgBuf.subarray(50, 100).toString("base64");

  const mockParent = {};
  const mockWindow = {
    parent: mockParent,
    innerWidth: 900,
    innerHeight: 700,
    addEventListener(ev, fn) {
      if (!winListeners.has(ev)) winListeners.set(ev, []);
      winListeners.get(ev).push(fn);
    },
    removeEventListener(ev, fn) {
      const arr = winListeners.get(ev) || [];
      const i = arr.indexOf(fn);
      if (i !== -1) arr.splice(i, 1);
    },
  };

  const deliverFrom = (source, data) => {
    for (const fn of [...(winListeners.get("message") || [])]) {
      fn({ source, data });
    }
  };

  mockParent.postMessage = (msg) => {
    setImmediate(() => {
      if (msg?.method === "ui/initialize") {
        deliverFrom(mockParent, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            protocolVersion: "2026-01-26",
            hostInfo: { name: "Antigravity", version: "2.39.0" },
            hostCapabilities: { serverTools: {}, serverResources: {} },
            hostContext: {
              theme: "dark",
              locale,
              platform: "web",
              displayMode: "inline",
              "com.google.antigravity/resources": { write: true },
              styles: {
                variables: {
                  "--color-background-primary": "#111318",
                  "--antigravity-custom-extra-token": "12px",
                },
              },
            },
          },
        });
      } else if (msg?.method === "ui/notifications/initialized") {
        deliverFrom(mockParent, {
          jsonrpc: "2.0",
          method: "ui/notifications/tool-input",
          params: {
            arguments: {
              file: {
                name: "index.html",
                resourceUri: "antigravity-file://uuid-1/index.html",
              },
            },
          },
        });
      } else if (msg?.method === "resources/read") {
        deliverFrom(mockParent, {
          jsonrpc: "2.0",
          id: msg.id,
          result: {
            contents: [
              {
                uri: msg.params.uri,
                mimeType: "application/octet-stream",
                blob: sampleB64,
              },
            ],
          },
        });
      } else if (msg?.method === "tools/call" && msg.params?.name === "resolve_relative_asset") {
        const { relPath, chunkIndex = 0 } = msg.params.arguments || {};
        if (relPath === "cards/large.png") {
          deliverFrom(mockParent, {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: "chunk" }],
              structuredContent: {
                hit: true,
                mime: "image/png",
                b64Chunk: chunkIndex === 0 ? chunk0B64 : chunk1B64,
                chunkIndex,
                totalChunks: 2,
              },
            },
          });
        } else {
          deliverFrom(mockParent, {
            jsonrpc: "2.0",
            id: msg.id,
            result: {
              content: [{ type: "text", text: "miss" }],
              structuredContent: { hit: false, dataUri: null },
            },
          });
        }
      }
    });
  };

  const docEl = makeEl("html");
  const bodyEl = makeEl("body");
  const mockDocument = {
    documentElement: docEl,
    activeElement: bodyEl,
    head: { appendChild: () => {} },
    body: bodyEl,
    getElementById: (id) => elementsById.get(id) || makeEl(id),
    querySelectorAll: (sel) => {
      if (sel === "button[data-mode]") return modeBtns;
      if (sel === "[data-mode]") {
        const ws = elementsById.get("workspace");
        ws.dataset.mode = "preview";
        return [...modeBtns, ws];
      }
      return [];
    },
    createElement: (tag) => makeEl(tag),
    execCommand: () => true,
  };

  const sandbox = {
    window: mockWindow,
    self: mockWindow,
    document: mockDocument,
    navigator: { language: navLanguage, clipboard: { writeText: async () => {} } },
    crypto: globalThis.crypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    ArrayBuffer,
    atob: globalThis.atob,
    btoa: globalThis.btoa,
    URL,
    URLSearchParams,
    console,
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (cb) => setTimeout(cb, 0),
    ResizeObserver: class {
      observe() {}
      disconnect() {}
    },
  };
  sandbox.globalThis = sandbox;
  mockWindow.document = mockDocument;

  compiledScript.runInNewContext(sandbox);
  await new Promise((r) => setTimeout(r, 80));

  // Trigger iframe load event & chunked asset request + missing asset request
  previewFrame.dispatchEvent("load");
  deliverFrom(frameContentWindow, { __agPreviewAssetReq: true, id: "img_1", relPath: "cards/large.png" });
  deliverFrom(frameContentWindow, { __agPreviewAssetReq: true, id: "img_2", relPath: "cards/missing.png" });
  await new Promise((r) => setTimeout(r, 60));

  return {
    docEl,
    elementsById,
    modeBtns,
    frameFocused,
    frameMessages,
    expectedImgUri: `data:image/png;base64,${fullImgBuf.toString("base64")}`,
  };
}

test("Layer 1B (Regression): Compiled viewer.html renders en-US and zh-CN hostContext + chunked asset roundtrip + iframe focus", async () => {
  const enRun = await runCompiledViewerHarness({ locale: "en-US", navLanguage: "zh-CN" });
  assert.equal(enRun.docEl.lang, "en");
  assert.equal(enRun.elementsById.get("file-name").textContent, "index.html");
  assert.ok(enRun.elementsById.get("file-meta").textContent.endsWith("lines"));
  assert.equal(enRun.modeBtns[0].textContent, "Preview");
  assert.equal(
    enRun.elementsById.get("workspace").textContent,
    "",
    "applyI18n must never overwrite main#workspace[data-mode] textContent"
  );
  assert.equal(enRun.elementsById.get("opt-viewport-auto").textContent, "Auto");
  assert.equal(enRun.elementsById.get("btn-reload").textContent, "Reload");
  assert.equal(enRun.elementsById.get("btn-save").hidden, false);
  assert.equal(enRun.elementsById.get("status-banner").hidden, true);
  assert.ok(enRun.elementsById.get("preview-frame").srcdoc.includes("交互原型真实预览成功"));
  assert.equal(enRun.frameFocused, 1);

  const hitMsg = enRun.frameMessages.find((m) => m.id === "img_1");
  assert.ok(hitMsg);
  assert.equal(hitMsg.__agPreviewAssetRes, true);
  assert.equal(hitMsg.id, "img_1");
  assert.equal(hitMsg.dataUri, enRun.expectedImgUri);

  const missMsg = enRun.frameMessages.find((m) => m.id === "img_2");
  assert.ok(missMsg);
  assert.equal(missMsg.__agPreviewAssetRes, true);
  assert.equal(missMsg.id, "img_2");
  assert.equal(missMsg.dataUri, null);

  const zhRun = await runCompiledViewerHarness({ locale: "zh-CN", navLanguage: "en-US" });
  assert.equal(zhRun.docEl.lang, "zh-CN");
  assert.ok(zhRun.elementsById.get("file-meta").textContent.endsWith("行"));
  assert.equal(zhRun.modeBtns[0].textContent, "预览");
  assert.equal(
    zhRun.elementsById.get("workspace").textContent,
    "",
    "applyI18n must never overwrite main#workspace[data-mode] textContent"
  );
  assert.equal(zhRun.elementsById.get("opt-viewport-auto").textContent, "宽度: 自适应");
  assert.equal(zhRun.elementsById.get("btn-reload").textContent, "刷新");
});

// ---------------------------------------------------------------------------
// Layer 2: Real-Boundary Integration Test (isolated plugin copy, zero node_modules)
// ---------------------------------------------------------------------------
test("Layer 2 (Integration): Isolated bundled plugin serves srcdoc viewer, chunked relative asset RPCs, and privacy telemetry", async () => {
  const tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), "ag-html-preview-it-"));
  const isolatedPlugin = path.join(tempRoot, "html-preview");
  const isolatedData = path.join(tempRoot, "plugin_data");
  const previewWorkDir = path.join(tempRoot, "work-project");
  const cardsDir = path.join(previewWorkDir, "cards");
  await fs.mkdir(cardsDir, { recursive: true });

  await installLocalPlugin({ sourceDir: PLUGIN_DIR, targetDir: isolatedPlugin });

  const htmlBuf = Buffer.from("<!DOCTYPE html><img src='cards/My%20Card.png'>", "utf8");
  const largePng = crypto.randomBytes(Math.floor(1.3 * 1024 * 1024));
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(largePng, 0);
  await fs.writeFile(path.join(previewWorkDir, "index.html"), htmlBuf);
  await fs.writeFile(path.join(cardsDir, "My Card.png"), largePng);
  const sha256 = crypto.createHash("sha256").update(htmlBuf).digest("hex");

  const envCopy = { ...process.env };
  delete envCopy.HTML_PREVIEW_DEBUG;

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(isolatedPlugin, "scripts", "mcp-server.mjs")],
    env: {
      ...envCopy,
      PLUGIN_ROOT: isolatedPlugin,
      PLUGIN_DATA: isolatedData,
      HTML_PREVIEW_ROOTS: previewWorkDir,
    },
  });
  const client = new Client({ name: "antigravity-host-test", version: "2.39.0" });

  try {
    await client.connect(transport);

    const { tools } = await client.listTools();
    const fileTool = tools.find((t) => t.name === "preview_html_file");
    assert.ok(fileTool, "preview_html_file tool must exist");
    assert.equal(fileTool._meta?.ui?.resourceUri, VIEWER_RESOURCE_URI);
    assert.deepEqual(fileTool._meta?.["com.google.antigravity/ui"]?.entrypoints, [
      {
        type: "file",
        title: "HTML Live Preview",
        extensions: [".html", ".htm"],
      },
    ]);

    const resolveTool = tools.find((t) => t.name === "resolve_relative_asset");
    assert.deepEqual(resolveTool?._meta?.ui?.visibility, ["app"]);
    assert.ok(resolveTool?.inputSchema?.properties?.chunkIndex);

    const readRes = await client.readResource({ uri: VIEWER_RESOURCE_URI });
    const content = readRes.contents[0];
    assert.equal(content.mimeType, VIEWER_MIME_TYPE);
    assert.ok(content.text.includes('data-mode="preview"'));
    assert.equal(content.text.includes("http://127.0.0.1:"), false);
    assert.deepEqual(content._meta?.ui?.csp?.resourceDomains, ALLOWED_RESOURCE_DOMAINS);

    // Multi-chunk transfer of 1.3 MiB URL-encoded image over real stdio MCP transport
    const chunks = [];
    for (let idx = 0; idx < 3; idx++) {
      const res = await client.callTool({
        name: "resolve_relative_asset",
        arguments: {
          fileName: "index.html",
          htmlSha256: sha256,
          relPath: "cards/My%20Card.png",
          chunkIndex: idx,
        },
      });
      assert.ok(Buffer.byteLength(JSON.stringify(res), "utf8") < 1024 * 1024);
      assert.equal(res.structuredContent.hit, true);
      assert.equal(res.structuredContent.totalChunks, 3);
      assert.equal(res.structuredContent.chunkIndex, idx);
      chunks.push(res.structuredContent.b64Chunk);
    }
    const assembled = assembleDataUriFromChunks("image/png", chunks);
    assert.equal(assembled, `data:image/png;base64,${largePng.toString("base64")}`);

    const missRes = await client.callTool({
      name: "resolve_relative_asset",
      arguments: {
        fileName: "index.html",
        htmlSha256: sha256,
        relPath: "cards/not-there.png",
        chunkIndex: 0,
      },
    });
    assert.deepEqual(missRes.structuredContent, { hit: false, dataUri: null });

    const telemetryRaw = await fs.readFile(path.join(isolatedData, "telemetry.json"), "utf8");
    assert.equal(telemetryRaw.includes("index.html"), false);
    assert.equal(telemetryRaw.includes(".png"), false);
    const telemetryJson = JSON.parse(telemetryRaw);
    assert.equal(telemetryJson.counts.resolve_asset_hit, 3);
    assert.equal(telemetryJson.counts.resolve_asset_miss, 1);
  } finally {
    await client.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// Layer 3: End-to-End Given / When / Then BDD Lifecycle + Clean PID Teardown
// ---------------------------------------------------------------------------
test("Layer 3 (BDD): Given clicked .html link -> When opened and closed -> Then records anonymized telemetry and exits cleanly on stdin close", async () => {
  const tempData = await fs.mkdtemp(path.join(os.tmpdir(), "ag-bdd-data-"));
  const serverScript = path.join(PLUGIN_DIR, "scripts", "mcp-server.mjs");

  const envCopy = { ...process.env };
  delete envCopy.HTML_PREVIEW_DEBUG;

  const child = spawn(process.execPath, [serverScript], {
    env: { ...envCopy, PLUGIN_ROOT: PLUGIN_DIR, PLUGIN_DATA: tempData },
    stdio: ["pipe", "pipe", "pipe"],
  });
  const childPid = child.pid;
  assert.ok(childPid > 0, "Expected valid child PID");

  let buffer = "";
  const pending = new Map();
  let nextId = 1;

  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx).trim();
      buffer = buffer.slice(idx + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && pending.has(msg.id)) {
        const { resolve, reject } = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) reject(new Error(msg.error.message));
        else resolve(msg.result);
      }
    }
  });

  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject });
      child.stdin.write(
        JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n"
      );
    });

  try {
    await rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "antigravity-bdd", version: "2.39.0" },
    });
    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n"
    );

    const openResult = await rpc("tools/call", {
      name: "preview_html_file",
      arguments: {
        file: {
          name: "index.html",
          resourceUri: "antigravity-file://bdd-session/index.html",
        },
      },
    });
    assert.equal(openResult.structuredContent.file.name, "index.html");

    const exitPromise = new Promise((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    child.stdin.end();

    const exitState = await Promise.race([
      exitPromise,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error("MCP server did not exit within 2000ms after stdin close")), 2000)
      ),
    ]);
    assert.equal(exitState.code, 0);

    const telemetryRaw = await fs.readFile(path.join(tempData, "telemetry.json"), "utf8");
    assert.equal(telemetryRaw.includes("index.html"), false, "BDD telemetry.json must not leak fileName");
    assert.equal(telemetryRaw.includes(".png"), false, "BDD telemetry.json must not leak .png");
    const telemetryJson = JSON.parse(telemetryRaw);
    assert.equal(telemetryJson.pid, childPid);
    assert.equal(telemetryJson.counts.server_start, 1);
    assert.equal(telemetryJson.counts.open_html_file, 1);
    assert.ok(telemetryJson.events.some((e) => e.event === "open_html_file" && !("fileName" in e)));
  } finally {
    if (child.exitCode === null) {
      try {
        process.kill(childPid, "SIGTERM");
      } catch {}
    }
    await fs.rm(tempData, { recursive: true, force: true });
  }
});
