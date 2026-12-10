import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

async function main() {
  const pluginDir = path.join(__dirname, "plugin");
  const scriptsDir = path.join(pluginDir, "scripts");
  const assetsDir = path.join(pluginDir, "assets");

  await fs.mkdir(scriptsDir, { recursive: true });
  await fs.mkdir(assetsDir, { recursive: true });

  // 1. Bundle standalone Node.js MCP server (zero node_modules required at runtime)
  await esbuild.build({
    entryPoints: [path.join(__dirname, "src", "server.mjs")],
    outfile: path.join(scriptsDir, "mcp-server.mjs"),
    bundle: true,
    platform: "node",
    target: "node20",
    format: "esm",
    banner: {
      js: [
        "#!/usr/bin/env node",
        'import { createRequire as __agCreateRequire } from "node:module";',
        "const require = __agCreateRequire(import.meta.url);",
      ].join("\n"),
    },
    legalComments: "none",
  });
  await fs.chmod(path.join(scriptsDir, "mcp-server.mjs"), 0o755);

  // 2. Bundle single-file browser MCP App viewer HTML
  const viewerBundle = await esbuild.build({
    entryPoints: [path.join(__dirname, "src", "viewer.mjs")],
    bundle: true,
    write: false,
    platform: "browser",
    target: ["es2022"],
    format: "iife",
    minify: true,
    legalComments: "none",
  });

  const jsCode = viewerBundle.outputFiles[0].text;
  // Escape closing script tags inside string literals so inline <script> never terminates early
  const safeJsCode = jsCode.replace(/<\/script/gi, "<\\/script");

  const template = await fs.readFile(
    path.join(__dirname, "src", "viewer.template.html"),
    "utf8"
  );
  // IMPORTANT: Use a replacement function () => ... so minified `$&`, `$'`, and `` $` ``
  // tokens inside esbuild output are NEVER interpreted by String.prototype.replace!
  const finalHtml = template.replace(
    "<!-- __INLINE_VIEWER_BUNDLE__ -->",
    () => `<script>${safeJsCode}</script>`
  );

  const outViewerPath = path.join(assetsDir, "viewer.html");
  await fs.writeFile(outViewerPath, finalHtml, "utf8");

  const serverStat = await fs.stat(path.join(scriptsDir, "mcp-server.mjs"));
  const viewerStat = await fs.stat(outViewerPath);
  console.log(
    `[build] Built plugin/scripts/mcp-server.mjs (${(serverStat.size / 1024).toFixed(1)} KB) and plugin/assets/viewer.html (${(viewerStat.size / 1024).toFixed(1)} KB)`
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
