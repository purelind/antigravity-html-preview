#!/usr/bin/env node
import { performance } from "node:perf_hooks";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { decodeResourceContent, injectSandboxShim } from "../src/viewer-logic.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_DIR = path.resolve(__dirname, "..", "plugin");

const ITERATIONS = 300;
const SLO_PREPARE_P95_MS = 10;
const SLO_BUNDLE_MAX_BYTES = 10 * 1024 * 1024; // 10 MiB

function percentile(sortedValues, p) {
  const idx = Math.min(
    sortedValues.length - 1,
    Math.max(0, Math.ceil((p / 100) * sortedValues.length) - 1)
  );
  return sortedValues[idx];
}

async function main() {
  const viewerStat = await fs.stat(path.join(PLUGIN_DIR, "assets", "viewer.html"));
  const serverStat = await fs.stat(path.join(PLUGIN_DIR, "scripts", "mcp-server.mjs"));

  if (viewerStat.size <= 0 || viewerStat.size > SLO_BUNDLE_MAX_BYTES) {
    throw new Error(`viewer.html size ${viewerStat.size} violates (0, 10 MiB] SLO`);
  }

  const sampleHtml =
    "<!DOCTYPE html><html><head><style>body{font-family:sans-serif}</style></head><body>" +
    "<div class='card'>交互原型卡片预览</div>".repeat(300) +
    "</body></html>";
  const sampleBlob = Buffer.from(sampleHtml, "utf8").toString("base64");

  const latencies = [];
  for (let i = 0; i < 20; i++) {
    injectSandboxShim(decodeResourceContent({ blob: sampleBlob }));
  }
  for (let i = 0; i < ITERATIONS; i++) {
    const t0 = performance.now();
    const decoded = decodeResourceContent({ blob: sampleBlob });
    const prepared = injectSandboxShim(decoded);
    if (!prepared.includes("data-ag-preview-shim")) {
      throw new Error("Sandbox shim missing");
    }
    latencies.push(performance.now() - t0);
  }

  latencies.sort((a, b) => a - b);
  const p50 = percentile(latencies, 50);
  const p95 = percentile(latencies, 95);
  const p99 = percentile(latencies, 99);

  // Include live bounded telemetry summary if present
  let liveTelemetryCount = 0;
  try {
    const telePath = path.join(
      os.homedir(),
      ".gemini",
      "antigravity",
      "plugin_data",
      "html-preview",
      "telemetry.json"
    );
    const tele = JSON.parse(await fs.readFile(telePath, "utf8"));
    liveTelemetryCount = Array.isArray(tele.events) ? tele.events.length : 0;
  } catch {}

  const report = {
    status: p95 <= SLO_PREPARE_P95_MS ? "PASS" : "FAIL",
    externalApiCalls: 0,
    iterations: ITERATIONS,
    bundles: {
      viewerHtmlKB: Number((viewerStat.size / 1024).toFixed(1)),
      mcpServerKB: Number((serverStat.size / 1024).toFixed(1)),
    },
    latencyMs: {
      p50: Number(p50.toFixed(3)),
      p95: Number(p95.toFixed(3)),
      p99: Number(p99.toFixed(3)),
      sloP95Max: SLO_PREPARE_P95_MS,
    },
    liveTelemetryEvents: liveTelemetryCount,
  };

  console.log(JSON.stringify(report, null, 2));

  if (report.status !== "PASS") {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
