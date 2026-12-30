/**
 * Contract regression test for ZEN-001 T1 ABI parity (2026-12-27).
 *
 * Ensures bare native A-FORGE tools (e.g. forge_probe) route to A-FORGE's own
 * MCP gateway (:7072) instead of misrouting to arifos.forge_probe (:8088 ABI_DRIFT),
 * while kernel/organ-namespaced tools still route through callMCP(), and
 * unclassified/unauthorized HTTP /execute calls remain fail-closed (423).
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  isNativeAForgeTool,
  isExplicitOrganTool,
  routeExecuteTool,
} from "../src/interfaces/executeRouter.js";

describe("executeRouter — T1 native A-FORGE vs organ MCP routing", () => {
  it("classifies bare forge_* tools as native A-FORGE and namespaced tools as organ MCP", () => {
    assert.equal(isNativeAForgeTool("forge_probe"), true);
    assert.equal(isNativeAForgeTool("forge_status"), true);
    assert.equal(isNativeAForgeTool("arifos.arif_observe"), false);
    assert.equal(isNativeAForgeTool("arif_judge"), false);
    assert.equal(isNativeAForgeTool("well_mcp.well_assess_homeostasis"), false);

    assert.equal(isExplicitOrganTool("arifos.arif_observe"), true);
    assert.equal(isExplicitOrganTool("well_mcp.well_assess_homeostasis"), true);
    assert.equal(isExplicitOrganTool("forge_probe"), false);
  });

  it("routes forge_probe to native A-FORGE handler, never arifos.forge_probe", async () => {
    const calls: string[] = [];
    const out = await routeExecuteTool(
      "forge_probe",
      { organs: ["arifos", "aaa"] },
      {
        callNativeAForgeMcp: async (tool, args) => {
          calls.push(`native:${tool}`);
          return { status: "OK", organs: args.organs };
        },
        callOrganMcp: async (tool) => {
          calls.push(`organ:${tool}`);
          throw new Error("must not route forge_probe to arifOS");
        },
      },
    );
    assert.equal(out.route, "aforge_native");
    assert.deepEqual(calls, ["native:forge_probe"]);
  });

  it("routes arifos.arif_observe and bare arif_judge to organ MCP", async () => {
    const calls: string[] = [];
    const deps = {
      callNativeAForgeMcp: async (tool: string) => {
        calls.push(`native:${tool}`);
        throw new Error("must not route kernel tool to native handler");
      },
      callOrganMcp: async (tool: string) => {
        calls.push(`organ:${tool}`);
        return { verdict: "OK" };
      },
    };
    const r1 = await routeExecuteTool("arifos.arif_observe", {}, deps);
    const r2 = await routeExecuteTool("arif_judge", {}, deps);
    assert.equal(r1.route, "organ_mcp");
    assert.equal(r2.route, "organ_mcp");
    assert.deepEqual(calls, ["organ:arifos.arif_observe", "organ:arif_judge"]);
  });

  it("keeps POST /execute fail-closed for unclassified and missing-session MUTATE calls", async () => {
    const { app } = await import("../src/interfaces/server.js");
    const http = await import("node:http");
    const server = http.createServer(app as any);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    const port = (server.address() as any).port;
    try {
      const u = await fetch(`http://127.0.0.1:${port}/execute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "zen001_unknown_tool", args: {} }),
      });
      assert.equal(u.status, 423);
      const ub = (await u.json()) as any;
      assert.equal(ub.adat_gate, "UNCLASSIFIED_HOLD");

      const m = await fetch(`http://127.0.0.1:${port}/execute`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ tool: "forge_shell", args: { command: "echo hi" } }),
      });
      assert.equal(m.status, 423);
      const mb = (await m.json()) as any;
      assert.ok(mb.adat_gate === "SESSION_REQUIRED" || mb.adat_gate === "FQ_HOLD" || mb.adat_gate === "CLAIM_HOLD");
    } finally {
      server.close();
    }
  });
});
