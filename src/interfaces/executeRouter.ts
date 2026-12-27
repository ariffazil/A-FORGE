/**
 * Execute Router — separates native A-FORGE tools (:7072) from kernel/organ MCP tools.
 *
 * Root cause of ZEN-001 T1 ABI_DRIFT (2026-12-27):
 *   POST /execute forwarded bare native tool names (e.g. "forge_probe") directly
 *   to callMCP(), which defaults bare names to namespace "arifos" (:8088/mcp).
 *   arifOS exposes only its canonical kernel verbs (arif_init, arif_observe, ...),
 *   so "arifos.forge_probe" failed with HTTP 500 ABI_DRIFT even though live
 *   a-forge-mcp (:7072/mcp) natively implements forge_probe.
 *
 * This router runs ONLY AFTER all ADAT governance gates in POST /execute pass.
 * It NEVER bypasses classification, session, lease, 888_HOLD, or pre-forge checks.
 */

import { callMCP } from "./mcp/client.js";

const DEFAULT_AFORGE_MCP_URL = "http://127.0.0.1:7072";

/** Known cross-organ namespace prefixes handled by callMCP(). */
const KNOWN_ORGAN_PREFIXES = ["arifos", "wealth", "geox", "well"];

/**
 * Returns true when `tool` is a bare native A-FORGE tool (no organ namespace dot)
 * that belongs to A-FORGE's own MCP gateway (:7072), not arifOS (:8088).
 */
export function isNativeAForgeTool(tool: string): boolean {
  if (!tool || tool.includes(".")) return false;
  return tool.startsWith("forge_");
}

/**
 * Returns true when `tool` targets a non-A-FORGE organ namespace explicitly.
 */
export function isExplicitOrganTool(tool: string): boolean {
  const dot = tool.indexOf(".");
  if (dot <= 0) return false;
  const ns = tool.slice(0, dot).replace(/_mcp$/, "");
  return KNOWN_ORGAN_PREFIXES.includes(ns);
}

export interface ExecuteRouterDeps {
  callOrganMcp?: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  callNativeAForgeMcp?: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Call the local A-FORGE MCP gateway (:7072/mcp) over Streamable HTTP JSON-RPC.
 * Parses both plain JSON and SSE-framed JSON-RPC responses.
 */
export async function callNativeAForgeTool(
  tool: string,
  args: Record<string, unknown>,
  baseUrl: string = process.env.AFORGE_MCP_URL || DEFAULT_AFORGE_MCP_URL,
): Promise<unknown> {
  const endpoint = `${baseUrl.replace(/\/$/, "")}/mcp`;
  const resp = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: Date.now(),
      method: "tools/call",
      params: { name: tool, arguments: args },
    }),
    signal: AbortSignal.timeout(30_000),
  });

  const raw = await resp.text();
  if (!resp.ok) {
    throw new Error(`A-FORGE native MCP HTTP ${resp.status} for "${tool}": ${raw.slice(0, 240)}`);
  }

  // Handle plain JSON or text/event-stream `data: {...}`
  let rpc: any;
  const trimmed = raw.trim();
  if (trimmed.startsWith("{")) {
    rpc = JSON.parse(trimmed);
  } else {
    const dataLine = trimmed
      .split(/\r?\n/)
      .reverse()
      .find((line) => line.startsWith("data:"));
    if (!dataLine) {
      throw new Error(`A-FORGE native MCP returned unparseable body for "${tool}": ${raw.slice(0, 200)}`);
    }
    rpc = JSON.parse(dataLine.slice(5).trim());
  }

  if (rpc.error) {
    const msg = rpc.error.message || JSON.stringify(rpc.error);
    throw new Error(`A-FORGE native MCP error for "${tool}": ${msg}`);
  }

  const content = rpc.result?.content;
  if (Array.isArray(content) && content[0]?.type === "text" && typeof content[0].text === "string") {
    try {
      return JSON.parse(content[0].text);
    } catch {
      return { text: content[0].text };
    }
  }
  return rpc.result;
}

/**
 * Route an already-authorized tool invocation to its real owning runtime.
 */
export async function routeExecuteTool(
  tool: string,
  args: Record<string, unknown>,
  deps: ExecuteRouterDeps = {},
): Promise<{ route: "aforge_native" | "organ_mcp"; result: unknown }> {
  const callOrgan = deps.callOrganMcp ?? ((t, a) => callMCP(t, a));
  const callNative = deps.callNativeAForgeMcp ?? ((t, a) => callNativeAForgeTool(t, a));

  if (isNativeAForgeTool(tool)) {
    const result = await callNative(tool, args);
    return { route: "aforge_native", result };
  }
  const result = await callOrgan(tool, args);
  return { route: "organ_mcp", result };
}
