import crypto from "node:crypto";
import { execFile } from "node:child_process";
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { injectSandboxShim } from "./viewer-logic.mjs";

export { injectSandboxShim };

export const VIEWER_RESOURCE_URI = "ui://html-preview/viewer.html";
export const VIEWER_MIME_TYPE = "text/html;profile=mcp-app";
export const MAX_HTML_BYTES = 10 * 1024 * 1024; // 10 MiB host limit
export const MAX_ASSET_BYTES = 10 * 1024 * 1024; // 10 MiB single image cap
export const DEFAULT_CHUNK_RAW_BYTES = 512 * 1024; // 512 KiB raw slice -> <= 683 KB base64 (< 1 MiB CallToolResult cap)
export const MAX_TELEMETRY_EVENTS = 50;

export const ALLOWED_RESOURCE_DOMAINS = [
  "https://www.gstatic.com",
  "https://cdn.tailwindcss.com",
  "https://cdn.jsdelivr.net",
  "https://unpkg.com",
  "https://cdnjs.cloudflare.com",
  "https://fonts.googleapis.com",
  "https://fonts.gstatic.com",
];

const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
};

const DEFAULT_SECONDARY_DIR_NAMES = [
  "Projects",
  "projects",
  "Developer",
  "workspace",
  "code",
  "repos",
  "dev",
  "Desktop",
  "Downloads",
];

const SENSITIVE_META_KEYS = new Set(["fileName", "relPath", "resourceUri", "filePath"]);

/**
 * Bounded local telemetry ring buffer (persisted to PLUGIN_DATA/telemetry.json when configured).
 * Privacy-by-default: strips fileName/relPath unless `HTML_PREVIEW_DEBUG === "1"` (or `debug: true`).
 */
export class TelemetryRing {
  constructor({
    maxEvents = MAX_TELEMETRY_EVENTS,
    filePath = null,
    debug = process.env.HTML_PREVIEW_DEBUG === "1",
    pid = process.pid,
  } = {}) {
    this.maxEvents = maxEvents;
    this.filePath = filePath;
    this.debug = Boolean(debug);
    this.pid = pid;
    this.counts = {
      server_start: 0,
      tools_list: 0,
      resources_read_viewer: 0,
      open_html_file: 0,
      resolve_asset_hit: 0,
      resolve_asset_miss: 0,
    };
    this.events = [];
  }

  record(event, meta = {}) {
    if (typeof event === "string" && event) {
      this.counts[event] = (this.counts[event] || 0) + 1;
    }
    const sanitizedMeta = {};
    if (meta && typeof meta === "object") {
      for (const [k, v] of Object.entries(meta)) {
        if (!this.debug && SENSITIVE_META_KEYS.has(k)) {
          continue;
        }
        sanitizedMeta[k] = v;
      }
    }
    this.events.push({
      ts: new Date().toISOString(),
      event,
      ...sanitizedMeta,
    });
    if (this.events.length > this.maxEvents) {
      this.events.splice(0, this.events.length - this.maxEvents);
    }
    this.flushSync();
  }

  flushSync() {
    if (!this.filePath) return;
    try {
      fsSync.mkdirSync(path.dirname(this.filePath), { recursive: true });
      fsSync.writeFileSync(
        this.filePath,
        JSON.stringify(
          {
            updatedAt: new Date().toISOString(),
            pid: this.pid,
            counts: this.counts,
            events: this.events,
          },
          null,
          2
        ),
        "utf8"
      );
    } catch {}
  }
}

const SKIP_SCAN_DIRS = new Set([
  "node_modules",
  ".git",
  ".build",
  ".swiftpm",
  ".venv",
  "venv",
  "__pycache__",
  "target",
  "DerivedData",
  "Pods",
  "vendor",
  "build",
  "dist",
  "out",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  ".gradle",
  "Library",
  ".Trash",
]);

/**
 * Parses `HTML_PREVIEW_ROOTS` (delimiter-separated directories) into existing resolved directories.
 */
export function parseEnvRoots(raw = process.env.HTML_PREVIEW_ROOTS) {
  if (!raw || typeof raw !== "string") return [];
  const out = [];
  const seen = new Set();
  for (const part of raw.split(path.delimiter)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    try {
      const resolved = path.resolve(trimmed);
      if (seen.has(resolved)) continue;
      if (fsSync.existsSync(resolved) && fsSync.statSync(resolved).isDirectory()) {
        seen.add(resolved);
        out.push(resolved);
      }
    } catch {}
  }
  return out;
}

/**
 * Sanitizes and decodes a relative image asset path.
 * Strips `?query` / `#hash`, normalizes `\` to `/`, strips leading `./`,
 * safely URI-decodes each segment, and rejects empty / absolute / `..` segments.
 */
export function cleanRelativeAssetPath(relPath) {
  if (!relPath || typeof relPath !== "string") return null;
  const withoutQuery = relPath.trim().split(/[?#]/)[0];
  if (!withoutQuery) return null;

  const normalized = withoutQuery.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[a-zA-Z]:/.test(normalized)) {
    return null;
  }

  const stripped = normalized.replace(/^(?:\.\/)+/, "");
  if (!stripped) return null;

  const rawSegments = stripped.split("/");
  const decodedSegments = [];
  for (const seg of rawSegments) {
    if (!seg) return null;
    if (seg === ".") continue;
    let decoded;
    try {
      decoded = decodeURIComponent(seg);
    } catch {
      decoded = seg;
    }
    if (
      !decoded ||
      decoded === "." ||
      decoded === ".." ||
      decoded.includes("/") ||
      decoded.includes("\\") ||
      decoded.includes("\0") ||
      /^[a-zA-Z]:/.test(decoded)
    ) {
      return null;
    }
    decodedSegments.push(decoded);
  }

  if (decodedSegments.length === 0) return null;
  const joined = decodedSegments.join(path.sep);
  if (path.isAbsolute(joined)) return null;
  return joined;
}

function runMdfind(fileName) {
  if (process.platform !== "darwin" || !fileName) return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile(
      "mdfind",
      ["-name", fileName],
      { timeout: 1200, maxBuffer: 2 * 1024 * 1024 },
      (err, stdout) => {
        if (err || !stdout) {
          resolve([]);
          return;
        }
        resolve(
          stdout
            .split("\n")
            .map((s) => s.trim())
            .filter(Boolean)
        );
      }
    );
  });
}

/**
 * Locates the directory of an HTML file matching `{ fileName, sha256 }` inside safe user project/worktree roots
 * so relative `<img src="cards/...">` references inside opaque `antigravity-file://` views can be hydrated cleanly.
 */
export class LocalHtmlDirectoryResolver {
  constructor({
    searchRoots,
    envRoots = process.env.HTML_PREVIEW_ROOTS,
    useSpotlight = true,
  } = {}) {
    const home = os.homedir();
    this.customRootsProvided = Boolean(searchRoots);
    this.useSpotlight = useSpotlight && !searchRoots;
    if (searchRoots) {
      this.primaryRoots = [...searchRoots];
      this.secondaryRoots = [];
    } else {
      const extraRoots = parseEnvRoots(envRoots);
      const defaults = [
        path.join(home, ".gemini", "antigravity", "worktrees"),
        path.join(home, ".gemini", "antigravity", "brain"),
      ];
      this.primaryRoots = [...new Set([...extraRoots, ...defaults])];
      this.secondaryRoots = DEFAULT_SECONDARY_DIR_NAMES.map((name) => path.join(home, name));
    }
    this.dirByHash = new Map();
    this.inflightByHash = new Map();
  }

  rememberDir(sha256, dir) {
    if (this.dirByHash.size >= 32) {
      const oldest = this.dirByHash.keys().next().value;
      this.dirByHash.delete(oldest);
    }
    this.dirByHash.set(sha256, dir);
    return dir;
  }

  async verifyCandidateDir(dir, targetName, sha256, cleanRel) {
    try {
      if (cleanRel && !fsSync.existsSync(path.join(dir, cleanRel))) {
        return false;
      }
      const htmlCandidate = path.join(dir, targetName);
      const stat = await fs.stat(htmlCandidate);
      if (!stat.isFile() || stat.size > MAX_HTML_BYTES) {
        return false;
      }
      const buf = await fs.readFile(htmlCandidate);
      const digest = crypto.createHash("sha256").update(buf).digest("hex");
      return digest === sha256;
    } catch {
      return false;
    }
  }

  async scanRootsBfs(roots, targetName, sha256, cleanRel, maxDirs = 25000) {
    let scanned = 0;
    const queue = [];
    const visitedRealDirs = new Set();

    // Order top-level children by mtime descending so recently active worktrees/projects match in milliseconds
    for (const root of roots) {
      let realRoot;
      try {
        realRoot = await fs.realpath(root);
      } catch {
        continue;
      }
      if (visitedRealDirs.has(realRoot)) continue;
      visitedRealDirs.add(realRoot);

      let topEntries;
      try {
        topEntries = await fs.readdir(realRoot, { withFileTypes: true });
      } catch {
        continue;
      }
      if (await this.verifyCandidateDir(realRoot, targetName, sha256, cleanRel)) {
        return realRoot;
      }
      const subDirs = [];
      for (const ent of topEntries) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith(".") || SKIP_SCAN_DIRS.has(ent.name)) continue;
        const full = path.join(realRoot, ent.name);
        let mtimeMs = 0;
        try {
          mtimeMs = (await fs.stat(full)).mtimeMs;
        } catch {}
        subDirs.push({ dir: full, depth: 1, mtimeMs });
      }
      subDirs.sort((a, b) => b.mtimeMs - a.mtimeMs);
      for (const item of subDirs) queue.push(item);
    }

    const maxDepth = 11;
    while (queue.length > 0 && scanned < maxDirs) {
      const { dir, depth } = queue.shift();
      scanned++;

      if (await this.verifyCandidateDir(dir, targetName, sha256, cleanRel)) {
        return dir;
      }
      if (depth >= maxDepth) continue;

      let entries;
      try {
        entries = await fs.readdir(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (ent.name.startsWith(".") || SKIP_SCAN_DIRS.has(ent.name)) continue;
        queue.push({ dir: path.join(dir, ent.name), depth: depth + 1 });
      }
    }
    return null;
  }

  async findHtmlDir(fileName, sha256, cleanRel = null) {
    if (!sha256 || typeof sha256 !== "string") return null;
    if (this.dirByHash.has(sha256)) {
      return this.dirByHash.get(sha256);
    }
    if (this.inflightByHash.has(sha256)) {
      return this.inflightByHash.get(sha256);
    }

    const task = (async () => {
      const targetName = path.basename(String(fileName || "index.html"));

      // 1. Spotlight fast path for indexed folders (Projects / Desktop / Downloads)
      if (this.useSpotlight && cleanRel) {
        const assetBase = path.basename(cleanRel);
        const hits = await runMdfind(assetBase);
        const normSuffix = path.sep + path.normalize(cleanRel);
        for (const hitPath of hits) {
          if (hitPath.endsWith(normSuffix)) {
            const candidateDir = hitPath.slice(0, hitPath.length - normSuffix.length);
            if (await this.verifyCandidateDir(candidateDir, targetName, sha256, cleanRel)) {
              return this.rememberDir(sha256, candidateDir);
            }
          }
        }
      }

      // 2. Custom HTML_PREVIEW_ROOTS + Antigravity worktrees & brain folders
      const primaryHit = await this.scanRootsBfs(
        this.primaryRoots,
        targetName,
        sha256,
        cleanRel,
        30000
      );
      if (primaryHit) {
        return this.rememberDir(sha256, primaryHit);
      }

      // 3. Fallback BFS across cross-platform secondary roots
      if (this.secondaryRoots.length > 0) {
        const secondaryHit = await this.scanRootsBfs(
          this.secondaryRoots,
          targetName,
          sha256,
          cleanRel,
          25000
        );
        if (secondaryHit) {
          return this.rememberDir(sha256, secondaryHit);
        }
      }

      return null;
    })();

    this.inflightByHash.set(sha256, task);
    try {
      return await task;
    } finally {
      this.inflightByHash.delete(sha256);
    }
  }

  /**
   * Resolves and validates a relative image asset strictly confined inside `baseDir`.
   */
  async resolveValidatedAssetFile({ fileName, htmlSha256, relPath }) {
    const cleanRel = cleanRelativeAssetPath(relPath);
    if (!cleanRel) return null;

    const ext = path.extname(cleanRel).toLowerCase();
    const mime = MIME_BY_EXT[ext];
    if (!mime) return null;

    const baseDir = await this.findHtmlDir(fileName, htmlSha256, cleanRel);
    if (!baseDir) return null;

    let realBase;
    try {
      realBase = await fs.realpath(baseDir);
    } catch {
      return null;
    }
    const basePrefix = realBase.endsWith(path.sep) ? realBase : realBase + path.sep;
    const candidatePath = path.resolve(realBase, cleanRel);
    if (!candidatePath.startsWith(basePrefix)) {
      return null;
    }
    let realTarget;
    try {
      realTarget = await fs.realpath(candidatePath);
    } catch {
      return null;
    }
    if (!realTarget.startsWith(basePrefix)) {
      return null;
    }
    let stat;
    try {
      stat = await fs.stat(realTarget);
    } catch {
      return null;
    }
    if (!stat.isFile() || stat.size > MAX_ASSET_BYTES) {
      return null;
    }
    return { realTarget, mime, size: stat.size };
  }

  /**
   * Reads a single base64 slice `[chunkIndex * chunkRawBytes, (chunkIndex + 1) * chunkRawBytes)`
   * so large images (up to 10 MiB) stay safely under the 1 MiB CallToolResult cap.
   */
  async readRelativeImageChunk({
    fileName,
    htmlSha256,
    relPath,
    chunkIndex = 0,
    chunkRawBytes = DEFAULT_CHUNK_RAW_BYTES,
  }) {
    const rawIdx = Number(chunkIndex ?? 0);
    if (!Number.isInteger(rawIdx) || rawIdx < 0) {
      return { hit: false, dataUri: null };
    }
    const parsedChunkSize = Number(chunkRawBytes);
    const safeChunkRawBytes =
      Number.isFinite(parsedChunkSize) && parsedChunkSize >= 1
        ? Math.floor(parsedChunkSize)
        : DEFAULT_CHUNK_RAW_BYTES;

    const resolved = await this.resolveValidatedAssetFile({ fileName, htmlSha256, relPath });
    if (!resolved) {
      return { hit: false, dataUri: null };
    }

    const totalBytes = resolved.size;
    const totalChunks = Math.max(1, Math.ceil(totalBytes / safeChunkRawBytes));
    if (rawIdx >= totalChunks) {
      return { hit: false, dataUri: null };
    }

    const start = rawIdx * safeChunkRawBytes;
    const byteLength = Math.max(0, Math.min(totalBytes - start, safeChunkRawBytes));
    const chunkBuf = Buffer.allocUnsafe(byteLength);
    if (byteLength > 0) {
      const fh = await fs.open(resolved.realTarget, "r");
      try {
        let offset = 0;
        while (offset < byteLength) {
          const { bytesRead } = await fh.read(
            chunkBuf,
            offset,
            byteLength - offset,
            start + offset
          );
          if (bytesRead === 0) break;
          offset += bytesRead;
        }
        if (offset < byteLength) {
          return { hit: false, dataUri: null };
        }
      } finally {
        await fh.close();
      }
    }

    return {
      hit: true,
      mime: resolved.mime,
      b64Chunk: chunkBuf.toString("base64"),
      chunkIndex: rawIdx,
      totalChunks,
    };
  }

  /**
   * Resolves a relative image asset strictly confined inside `baseDir` as a full data: URI.
   */
  async readRelativeImageAsDataUri({ fileName, htmlSha256, relPath }) {
    const resolved = await this.resolveValidatedAssetFile({ fileName, htmlSha256, relPath });
    if (!resolved) return null;
    const buf = await fs.readFile(resolved.realTarget);
    return `data:${resolved.mime};base64,${buf.toString("base64")}`;
  }
}

export function buildResourceMeta() {
  return {
    ui: {
      prefersBorder: false,
      csp: {
        resourceDomains: ALLOWED_RESOURCE_DOMAINS,
      },
      permissions: {
        clipboardWrite: {},
      },
    },
  };
}

export function createHtmlPreviewMcpServer({
  viewerHtmlPath,
  resolver = new LocalHtmlDirectoryResolver(),
  telemetry = new TelemetryRing(),
}) {
  const mcpServer = new Server(
    {
      name: "html-preview",
      version: "1.2.0",
    },
    {
      capabilities: {
        resources: {},
        tools: {},
      },
    }
  );

  const resourceMeta = buildResourceMeta();

  mcpServer.setRequestHandler(ListResourcesRequestSchema, async () => {
    telemetry.record("resources_list");
    return {
      resources: [
        {
          uri: VIEWER_RESOURCE_URI,
          name: "HTML Live Preview Viewer",
          description:
            "Interactive side-panel HTML previewer with Preview, Split, Source, and responsive viewport controls.",
          mimeType: VIEWER_MIME_TYPE,
          _meta: resourceMeta,
        },
      ],
    };
  });

  mcpServer.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    const uri = request.params?.uri;
    if (uri !== VIEWER_RESOURCE_URI) {
      throw new Error(`Unknown resource URI: ${uri}`);
    }
    const htmlText = await fs.readFile(viewerHtmlPath, "utf8");
    telemetry.record("resources_read_viewer", { bytes: Buffer.byteLength(htmlText, "utf8") });
    return {
      contents: [
        {
          uri: VIEWER_RESOURCE_URI,
          mimeType: VIEWER_MIME_TYPE,
          text: htmlText,
          _meta: resourceMeta,
        },
      ],
    };
  });

  mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
    telemetry.record("tools_list");
    return {
      tools: [
        {
          name: "preview_html_file",
          title: "HTML Live Preview",
          description:
            "Custom file viewer for .html and .htm files in the Antigravity side panel.",
          inputSchema: {
            type: "object",
            properties: {
              file: {
                type: "object",
                properties: {
                  name: { type: "string" },
                  resourceUri: { type: "string" },
                },
              },
            },
          },
          _meta: {
            ui: {
              resourceUri: VIEWER_RESOURCE_URI,
            },
            "com.google.antigravity/ui": {
              entrypoints: [
                {
                  type: "file",
                  title: "HTML Live Preview",
                  extensions: [".html", ".htm"],
                },
              ],
            },
          },
        },
        {
          name: "resolve_relative_asset",
          title: "Resolve Relative Image Asset",
          description:
            "App-only helper that resolves relative local images next to the previewed HTML file in safe <= 512 KiB chunks.",
          inputSchema: {
            type: "object",
            required: ["htmlSha256", "relPath"],
            properties: {
              fileName: { type: "string" },
              htmlSha256: { type: "string" },
              relPath: { type: "string" },
              chunkIndex: { type: "integer", minimum: 0, default: 0 },
            },
          },
          _meta: {
            ui: {
              visibility: ["app"],
            },
          },
        },
      ],
    };
  });

  mcpServer.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args = {} } = request.params;

    if (name === "preview_html_file") {
      const file = args?.file ?? null;
      telemetry.record("open_html_file", { fileName: file?.name || null });
      const label = file?.name
        ? `Opened ${file.name} in HTML Live Preview.`
        : "HTML Live Preview ready.";
      return {
        content: [{ type: "text", text: label }],
        structuredContent: {
          file,
        },
      };
    }

    if (name === "resolve_relative_asset") {
      try {
        const result = await resolver.readRelativeImageChunk({
          fileName: args?.fileName,
          htmlSha256: args?.htmlSha256,
          relPath: args?.relPath,
          chunkIndex: args?.chunkIndex ?? 0,
        });
        if (result?.hit) {
          telemetry.record("resolve_asset_hit", {
            relPath: args?.relPath,
            chunkIndex: result.chunkIndex,
            totalChunks: result.totalChunks,
          });
          return {
            content: [
              {
                type: "text",
                text: `Resolved asset chunk ${result.chunkIndex + 1}/${result.totalChunks}`,
              },
            ],
            structuredContent: {
              hit: true,
              mime: result.mime,
              b64Chunk: result.b64Chunk,
              chunkIndex: result.chunkIndex,
              totalChunks: result.totalChunks,
            },
          };
        }

        telemetry.record("resolve_asset_miss", {
          relPath: args?.relPath,
        });
        return {
          content: [{ type: "text", text: "Asset not found" }],
          structuredContent: {
            hit: false,
            dataUri: null,
          },
        };
      } catch (err) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: err instanceof Error ? err.message : String(err),
            },
          ],
        };
      }
    }

    return {
      isError: true,
      content: [{ type: "text", text: `Unknown tool: ${name}` }],
    };
  });

  return mcpServer;
}

export async function runStdioServer() {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const pluginRoot = process.env.PLUGIN_ROOT || path.resolve(__dirname, "..");
  const pluginData = process.env.PLUGIN_DATA || null;
  const viewerHtmlPath =
    process.env.HTML_PREVIEW_VIEWER_PATH ||
    path.join(pluginRoot, "assets", "viewer.html");

  const telemetry = new TelemetryRing({
    filePath: pluginData ? path.join(pluginData, "telemetry.json") : null,
  });
  telemetry.record("server_start");

  const mcpServer = createHtmlPreviewMcpServer({
    viewerHtmlPath,
    telemetry,
  });

  let shuttingDown = false;
  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;
    try {
      await mcpServer.close();
    } catch {}
    process.exit(0);
  };

  process.stdin.on("end", shutdown);
  process.stdin.on("close", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);

  const transport = new StdioServerTransport();
  await mcpServer.connect(transport);
}

// Run when invoked directly as the CLI entrypoint (realpathSync handles macOS /var -> /private/var & symlinks)
function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return (
      fsSync.realpathSync(process.argv[1]) ===
      fsSync.realpathSync(fileURLToPath(import.meta.url))
    );
  } catch {
    return (
      path.resolve(process.argv[1]) ===
      path.resolve(fileURLToPath(import.meta.url))
    );
  }
}

if (isDirectExecution()) {
  runStdioServer().catch((err) => {
    process.stderr.write(`[html-preview] Fatal error: ${err?.stack || err}\n`);
    process.exit(1);
  });
}
