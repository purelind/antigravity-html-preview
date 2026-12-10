#!/usr/bin/env node
import fsSync from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_SOURCE_DIR = path.resolve(__dirname, "..", "plugin");

export function getDefaultInstallDir() {
  return path.join(os.homedir(), ".gemini", "config", "plugins", "html-preview");
}

export async function installLocalPlugin({
  sourceDir = DEFAULT_SOURCE_DIR,
  targetDir = getDefaultInstallDir(),
  dryRun = false,
} = {}) {
  const requiredBundles = [
    path.join(sourceDir, "plugin.json"),
    path.join(sourceDir, "scripts", "mcp-server.mjs"),
    path.join(sourceDir, "assets", "viewer.html"),
  ];
  for (const filePath of requiredBundles) {
    if (!fsSync.existsSync(filePath)) {
      throw new Error(
        `Missing build artifact: ${filePath}. Run "npm run build" before installing.`
      );
    }
  }

  if (dryRun) {
    return { sourceDir, targetDir, dryRun: true };
  }

  await fs.mkdir(path.dirname(targetDir), { recursive: true });
  await fs.rm(targetDir, { recursive: true, force: true });
  await fs.cp(sourceDir, targetDir, { recursive: true });

  if (process.platform !== "win32") {
    try {
      await fs.chmod(path.join(targetDir, "scripts", "mcp-server.mjs"), 0o755);
    } catch {}
  }

  return { sourceDir, targetDir, dryRun: false };
}

function parseArgs(argv) {
  let targetDir = getDefaultInstallDir();
  let dryRun = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--dry-run") {
      dryRun = true;
    } else if (arg === "--target" && argv[i + 1]) {
      targetDir = path.resolve(argv[++i]);
    } else if (arg.startsWith("--target=")) {
      targetDir = path.resolve(arg.slice("--target=".length));
    }
  }
  return { targetDir, dryRun };
}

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
  const { targetDir, dryRun } = parseArgs(process.argv.slice(2));
  installLocalPlugin({ targetDir, dryRun })
    .then((res) => {
      if (res.dryRun) {
        console.log(`[install:local] Dry run OK: ${res.sourceDir} -> ${res.targetDir}`);
      } else {
        console.log(`[install:local] Installed html-preview plugin to ${res.targetDir}`);
      }
    })
    .catch((err) => {
      console.error(`[install:local] ${err instanceof Error ? err.message : String(err)}`);
      process.exit(1);
    });
}
